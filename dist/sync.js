import fs from 'fs';
import path from 'path';
import { getExcludedProjects, isExcludedProject, detectCodingAgent } from './paths.js';
import { archiveFileExists, prepareArchiveIndex, finishArchiveIndex, summaryPathFor, writeSummary, loadComparisons, saveComparisons } from './archive-io.js';
import { createHash } from 'node:crypto';
import { isSessionExcluded, parseForIndex, SESSION_ID } from './session-exclusion.js';
import { recordProgress } from './archive-progress.js';
import { cloneFile } from './file-clone.js';
export async function syncConversations(sourceDir, destDir, options = {}) {
    const result = {
        copied: 0,
        skipped: 0,
        indexed: 0,
        summarized: 0,
        errors: []
    };
    // Detect coding agent from source directory or use override
    const codingAgent = options.codingAgent || detectCodingAgent(sourceDir);
    // Ensure source directory exists
    if (!fs.existsSync(sourceDir)) {
        return result;
    }
    // Collect files to index and summarize
    const filesToIndex = [];
    const summaryCandidates = [];
    // Walk source directory
    const projects = fs.readdirSync(sourceDir);
    const excludedProjects = getExcludedProjects();
    const namespace = createHash('sha256').update(path.resolve(sourceDir)).digest('hex');
    const hints = path.join(destDir, '.mb-compared-' + namespace);
    const comparisons = loadComparisons(hints);
    for (const project of projects) {
        if (isExcludedProject(project, excludedProjects)) {
            console.error("\nSkipping excluded project: " + project);
            continue;
        }
        const projectPath = path.join(sourceDir, project);
        const stat = fs.statSync(projectPath);
        if (!stat.isDirectory())
            continue;
        const files = [];
        for (const entry of fs.readdirSync(projectPath, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                files.push(entry.name);
            }
            else if (entry.isDirectory()) {
                const subagentsDir = path.join(projectPath, entry.name, 'subagents');
                if (fs.existsSync(subagentsDir) && fs.statSync(subagentsDir).isDirectory()) {
                    for (const sub of fs.readdirSync(subagentsDir)) {
                        if (sub.endsWith('.jsonl')) {
                            files.push(path.join(entry.name, 'subagents', sub));
                        }
                    }
                }
            }
        }
        for (const file of files) {
            const srcFile = path.join(projectPath, file);
            const destFile = path.join(destDir, project, file);
            try {
                const work = prepareArchiveIndex(srcFile, destFile, comparisons, cloneFile);
                if (work.copied) {
                    result.copied++;
                }
                else {
                    result.skipped++;
                }
                if (!options.skipIndex && work.generations.length)
                    filesToIndex.push(work);
                // A file without a summary is a CANDIDATE (whether newly copied or
                // existing). Whether it really gets one — exclusion marker, anything
                // to summarize at all — is judged when it is parsed below, not here:
                // judging here meant reading every summary-less file in full on every
                // sync just to build this list.
                if (!options.skipSummaries && SESSION_ID.test(path.basename(destFile, '.jsonl'))) {
                    if (!archiveFileExists(summaryPathFor(destFile))) {
                        summaryCandidates.push(destFile);
                    }
                }
            }
            catch (error) {
                result.errors.push({
                    file: srcFile,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
    }
    saveComparisons(hints, comparisons);
    // Both stages must honor a previously recorded opt-out. Copy-only runs
    // with no summary candidates still open neither the index nor the model.
    if (!filesToIndex.length && !summaryCandidates.length)
        return result;
    const { initDatabase } = await import('./db.js');
    const db = initDatabase();
    try {
        if (filesToIndex.length) {
            const { indexExchanges } = await import('./index-exchanges.js');
            for (const work of filesToIndex) {
                const { file } = work;
                try {
                    const project = path.relative(destDir, file).split(path.sep)[0] || path.basename(path.dirname(file));
                    // One pass: parse + exclusion markers. A file that cannot be read to
                    // the end throws here — it is reported below and NOT indexed this
                    // run (an unreadable file was once indexed as "no marker found").
                    // A file that has grown is read from its last indexed turn on.
                    const parsed = await parseForIndex(db, file, project, { resume: true });
                    // Guards, the already-indexed check and the write all live in
                    // indexExchanges; the coding agent is tagged on what it writes.
                    if (!parsed.excluded) {
                        await indexExchanges(db, parsed.exchanges, { codingAgent });
                        recordProgress(db, file, parsed);
                    }
                    finishArchiveIndex(work);
                    if (!parsed.excluded)
                        result.indexed++;
                }
                catch (error) {
                    result.errors.push({
                        file,
                        error: error instanceof Error ? error.message : String(error)
                    });
                }
            }
        }
        // Generate summaries for files that need them
        // Only what the index holds is summarized, so a file it holds no turn of has nothing to summarize: it is
        // not opened (a third of the conversations stay without a summary for good, and each run parsed them all).
        const hasTurns = db.prepare('SELECT 1 FROM exchanges WHERE archive_path = ? LIMIT 1');
        const toSummarizeFrom = options.skipIndex ? summaryCandidates : summaryCandidates.filter((file) => hasTurns.get(file));
        if (!toSummarizeFrom.length)
            return result;
        const { shouldIndexExchange } = await import('./noise.js');
        const { summarizeConversation } = await import('./summarizer.js');
        // The limit counts summary CALLS, not candidates. It used to be spent on
        // the first N candidates in directory order, and a file with nothing to
        // summarize (no exchange yet) never gets a summary file, so it stayed at
        // the head of the list forever: measured live, 9 of the 10 slots went to
        // such files on every sync and 23 real conversations waited 17-30 days.
        const summaryLimit = options.summaryLimit ?? 10;
        let calls = 0;
        let waiting = 0;
        for (const filePath of toSummarizeFrom) {
            if (calls >= summaryLimit) {
                waiting++;
                continue;
            }
            try {
                const project = path.basename(path.dirname(filePath));
                const { exchanges, excluded, sessionId } = await parseForIndex(db, filePath, project);
                if (excluded) {
                    continue; // exclusion marker: never summarized
                }
                // Summarize what the index holds: worker prompts and machine noise are not conversation.
                const toSummarize = exchanges.filter(shouldIndexExchange);
                if (toSummarize.length === 0 || isSessionExcluded(db, sessionId)) {
                    continue; // nothing to summarize yet — takes no slot
                }
                calls++;
                console.error(`  Summarizing ${path.basename(filePath)} (${toSummarize.length} exchanges)...`);
                const summary = await summarizeConversation(toSummarize);
                if (isSessionExcluded(db, sessionId))
                    continue;
                writeSummary(summaryPathFor(filePath), summary);
                result.summarized++;
            }
            catch (error) {
                result.errors.push({
                    file: filePath,
                    error: `Summary generation failed: ${error instanceof Error ? error.message : String(error)}`
                });
            }
        }
        if (waiting > 0) {
            console.error(`  (${waiting} more without a summary were not looked at — the limit of ${summaryLimit} summary calls per sync was reached)`);
        }
        return result;
    }
    finally {
        db.close();
    }
}
