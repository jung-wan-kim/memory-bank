import fs from 'fs';
import path from 'path';
import { initDatabase } from './db.js';
import { isSessionExcluded, parseForIndex } from './session-exclusion.js';
import { recordProgress } from './archive-progress.js';
import { cloneFile } from './file-clone.js';
import { indexExchanges } from './index-exchanges.js';
import { initEmbeddings } from './embeddings.js';
import { summarizeConversation } from './summarizer.js';
import { getAgentSources, getArchiveDir, getExcludedProjects, isExcludedProject, getProjectsDir } from './paths.js';
import { archiveFileExists, archiveIndexPending, prepareArchiveIndex, finishArchiveIndex, summaryPathFor, writeSummary } from './archive-io.js';
// Set max output tokens for Claude SDK (used by summarizer)
process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '20000';
// Increase max listeners for concurrent API calls
import { EventEmitter } from 'events';
EventEmitter.defaultMaxListeners = 20;
// Projects dir (with TEST_PROJECTS_DIR override) now lives in paths.ts.
// Process items in batches with limited concurrency
export async function processBatch(items, processor, concurrency) {
    const results = [];
    for (let i = 0; i < items.length; i += concurrency) {
        const batch = items.slice(i, i + concurrency);
        const batchResults = await Promise.all(batch.map(processor));
        results.push(...batchResults);
    }
    return results;
}
export async function indexConversations(limitToProject, maxConversations, concurrency = 1, noSummaries = false) {
    console.log('Initializing database...');
    const db = initDatabase();
    try {
        console.log('Loading embedding model...');
        await initEmbeddings();
        if (noSummaries) {
            console.log('⚠️  Running in no-summaries mode (skipping AI summaries)');
        }
        console.log('Scanning for conversation files...');
        const PROJECTS_DIR = getProjectsDir();
        const ARCHIVE_DIR = getArchiveDir(); // Now uses paths.ts
        const projects = fs.readdirSync(PROJECTS_DIR);
        let totalExchanges = 0;
        let conversationsProcessed = 0;
        const excludedProjects = getExcludedProjects();
        for (const project of projects) {
            // Skip excluded projects (user list + built-in LLM worker sessions)
            if (isExcludedProject(project, excludedProjects)) {
                console.log(`\nSkipping excluded project: ${project}`);
                continue;
            }
            // Skip if limiting to specific project
            if (limitToProject && project !== limitToProject)
                continue;
            const projectPath = path.join(PROJECTS_DIR, project);
            const stat = fs.statSync(projectPath);
            if (!stat.isDirectory())
                continue;
            const files = fs.readdirSync(projectPath).filter(f => f.endsWith('.jsonl'));
            if (files.length === 0)
                continue;
            console.log(`\nProcessing project: ${project} (${files.length} conversations)`);
            if (concurrency > 1)
                console.log(`  Concurrency: ${concurrency}`);
            // Create archive directory for this project
            const projectArchive = path.join(ARCHIVE_DIR, project);
            const toProcess = [];
            for (const file of files) {
                const sourcePath = path.join(projectPath, file);
                const archivePath = path.join(projectArchive, file);
                // Copy to archive (skip when a current plain or compressed copy exists)
                const work = prepareArchiveIndex(sourcePath, archivePath, undefined, cloneFile);
                if (work.copied) {
                    console.log(`  Archived: ${file}`);
                }
                // Parse conversation (and judge its exclusion markers in the same pass)
                const { exchanges, excluded, sessionId } = await parseForIndex(db, archivePath, project);
                if (excluded || !exchanges.length)
                    finishArchiveIndex(work);
                if (excluded) {
                    console.log(`  Skipped ${file} (exclusion marker)`);
                    continue;
                }
                if (exchanges.length === 0) {
                    console.log(`  Skipped ${file} (no exchanges)`);
                    continue;
                }
                toProcess.push({
                    file,
                    sessionId,
                    work,
                    summaryPath: summaryPathFor(archivePath),
                    exchanges
                });
            }
            // Batch summarize conversations in parallel (unless --no-summaries)
            if (!noSummaries) {
                const needsSummary = toProcess.filter(c => !archiveFileExists(c.summaryPath));
                if (needsSummary.length > 0) {
                    console.log(`  Generating ${needsSummary.length} summaries (concurrency: ${concurrency})...`);
                    await processBatch(needsSummary, async (conv) => {
                        try {
                            if (isSessionExcluded(db, conv.sessionId))
                                return null;
                            const summary = await summarizeConversation(conv.exchanges);
                            if (isSessionExcluded(db, conv.sessionId))
                                return null;
                            writeSummary(conv.summaryPath, summary);
                            const wordCount = summary.split(/\s+/).length;
                            console.log(`  ✓ ${conv.file}: ${wordCount} words`);
                            return summary;
                        }
                        catch (error) {
                            console.log(`  ✗ ${conv.file}: ${error}`);
                            return null;
                        }
                    }, concurrency);
                }
            }
            else {
                console.log(`  Skipping ${toProcess.length} summaries (--no-summaries mode)`);
            }
            // Now process embeddings and DB inserts (fast, sequential is fine)
            for (const conv of toProcess) {
                if (isSessionExcluded(db, conv.sessionId)) {
                    finishArchiveIndex(conv.work);
                    continue;
                }
                // The plugin's own worker-prompt sessions are ephemeral state, not
                // knowledge — never indexed (legacy transcripts sit under REAL project
                // slugs, so the slug exclusion can't catch them). That guard, the
                // machine-noise guard and the already-indexed check are in indexExchanges.
                await indexExchanges(db, conv.exchanges);
                finishArchiveIndex(conv.work);
                totalExchanges += conv.exchanges.length;
                conversationsProcessed++;
                // Check if we hit the limit
                if (maxConversations && conversationsProcessed >= maxConversations) {
                    console.log(`\nReached limit of ${maxConversations} conversations`);
                    console.log(`✅ Indexing complete! Conversations: ${conversationsProcessed}, Exchanges: ${totalExchanges}`);
                    return;
                }
            }
        }
        console.log(`\n✅ Indexing complete! Conversations: ${conversationsProcessed}, Exchanges: ${totalExchanges}`);
    }
    finally {
        db.close();
    }
}
export async function indexSession(sessionId, concurrency = 1, noSummaries = false) {
    console.log(`Indexing session: ${sessionId}`);
    // Find the conversation file for this session across configured coding agent roots
    const sources = process.env.TEST_PROJECTS_DIR
        ? [{ name: 'claude-code', sourceDir: getProjectsDir() }]
        : getAgentSources();
    const ARCHIVE_DIR = getArchiveDir(); // Now uses paths.ts
    const excludedProjects = getExcludedProjects();
    let found = false;
    for (const agentSource of sources) {
        if (found)
            break;
        if (!fs.existsSync(agentSource.sourceDir))
            continue;
        const projects = fs.readdirSync(agentSource.sourceDir);
        for (const project of projects) {
            if (isExcludedProject(project, excludedProjects))
                continue;
            const projectPath = path.join(agentSource.sourceDir, project);
            if (!fs.statSync(projectPath).isDirectory())
                continue;
            const files = fs.readdirSync(projectPath).filter(f => f.includes(sessionId) && f.endsWith('.jsonl'));
            if (files.length > 0) {
                found = true;
                const file = files[0];
                const sourcePath = path.join(projectPath, file);
                const db = initDatabase();
                try {
                    await initEmbeddings();
                    const projectArchive = path.join(ARCHIVE_DIR, project);
                    const archivePath = path.join(projectArchive, file);
                    // Archive
                    const work = prepareArchiveIndex(sourcePath, archivePath, undefined, cloneFile);
                    // Parse: a summary needs the whole conversation, the index only what is new since it was last indexed.
                    const summaryPath = summaryPathFor(archivePath);
                    const wantsSummary = !noSummaries && !archiveFileExists(summaryPath);
                    const parsed = await parseForIndex(db, archivePath, project, { resume: !wantsSummary });
                    const { exchanges, excluded, sessionId: parsedId } = parsed;
                    if (excluded) {
                        console.log(`Session ${sessionId} carries an exclusion marker — not indexed`);
                    }
                    else if (exchanges.length > 0) {
                        // Generate summary (unless --no-summaries)
                        if (wantsSummary && !isSessionExcluded(db, parsedId)) {
                            // A failed summary must not cost the exchange index. No summary file
                            // is written, so the next sync summarizes this conversation again.
                            try {
                                const summary = await summarizeConversation(exchanges);
                                if (!isSessionExcluded(db, parsedId)) {
                                    writeSummary(summaryPath, summary);
                                    console.log(`Summary: ${summary.split(/\s+/).length} words`);
                                }
                            }
                            catch (error) {
                                console.error(`Summary failed (indexing continues; next sync retries it): ${error instanceof Error ? error.message : String(error)}`);
                            }
                        }
                        // Index (guards + already-indexed check: indexExchanges)
                        if (!isSessionExcluded(db, parsedId)) {
                            await indexExchanges(db, exchanges, { codingAgent: agentSource.name });
                            recordProgress(db, archivePath, parsed);
                            console.log(`✅ Indexed session ${sessionId} (${agentSource.name}): ${exchanges.length} exchanges`);
                        }
                    }
                    finishArchiveIndex(work);
                }
                finally {
                    db.close();
                }
                break;
            }
        }
    }
    if (!found) {
        console.log(`Session ${sessionId} not found`);
    }
}
export async function indexUnprocessed(concurrency = 1, noSummaries = false) {
    console.log('Finding unprocessed conversations...');
    if (concurrency > 1)
        console.log(`Concurrency: ${concurrency}`);
    if (noSummaries)
        console.log('⚠️  Running in no-summaries mode (skipping AI summaries)');
    const db = initDatabase();
    try {
        await initEmbeddings();
        const PROJECTS_DIR = getProjectsDir();
        const ARCHIVE_DIR = getArchiveDir(); // Now uses paths.ts
        const projects = fs.readdirSync(PROJECTS_DIR);
        const excludedProjects = getExcludedProjects();
        const unprocessed = [];
        // Collect all unprocessed conversations
        for (const project of projects) {
            if (isExcludedProject(project, excludedProjects))
                continue;
            const projectPath = path.join(PROJECTS_DIR, project);
            if (!fs.statSync(projectPath).isDirectory())
                continue;
            const files = fs.readdirSync(projectPath).filter(f => f.endsWith('.jsonl'));
            for (const file of files) {
                const sourcePath = path.join(projectPath, file);
                const projectArchive = path.join(ARCHIVE_DIR, project);
                const archivePath = path.join(projectArchive, file);
                const summaryPath = summaryPathFor(archivePath);
                // Check if already indexed in database
                const alreadyIndexed = db.prepare('SELECT COUNT(*) as count FROM exchanges WHERE archive_path = ?')
                    .get(archivePath);
                if (alreadyIndexed.count > 0 && !archiveIndexPending(archivePath))
                    continue;
                // Archive if needed (a current plain or compressed copy counts)
                const work = prepareArchiveIndex(sourcePath, archivePath, undefined, cloneFile);
                // Parse and check
                const { exchanges, excluded, sessionId } = await parseForIndex(db, archivePath, project);
                if (excluded || exchanges.length === 0) {
                    finishArchiveIndex(work);
                    continue;
                }
                unprocessed.push({ project, file, work, summaryPath, exchanges, sessionId });
            }
        }
        if (unprocessed.length === 0) {
            console.log('✅ All conversations are already processed!');
            return;
        }
        console.log(`Found ${unprocessed.length} unprocessed conversations`);
        // Batch process summaries (unless --no-summaries)
        if (!noSummaries) {
            const needsSummary = unprocessed.filter(c => !archiveFileExists(c.summaryPath));
            if (needsSummary.length > 0) {
                console.log(`Generating ${needsSummary.length} summaries (concurrency: ${concurrency})...\n`);
                await processBatch(needsSummary, async (conv) => {
                    try {
                        if (isSessionExcluded(db, conv.sessionId))
                            return null;
                        const summary = await summarizeConversation(conv.exchanges);
                        if (isSessionExcluded(db, conv.sessionId))
                            return null;
                        writeSummary(conv.summaryPath, summary);
                        const wordCount = summary.split(/\s+/).length;
                        console.log(`  ✓ ${conv.project}/${conv.file}: ${wordCount} words`);
                        return summary;
                    }
                    catch (error) {
                        console.log(`  ✗ ${conv.project}/${conv.file}: ${error}`);
                        return null;
                    }
                }, concurrency);
            }
        }
        else {
            console.log(`Skipping summaries for ${unprocessed.length} conversations (--no-summaries mode)\n`);
        }
        // Now index embeddings
        console.log(`\nIndexing embeddings...`);
        for (const conv of unprocessed) {
            if (!isSessionExcluded(db, conv.sessionId))
                await indexExchanges(db, conv.exchanges);
            finishArchiveIndex(conv.work);
        }
        console.log(`\n✅ Processed ${unprocessed.length} conversations`);
    }
    finally {
        db.close();
    }
}
