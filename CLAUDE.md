# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Memory Bank is a Claude Code plugin that provides semantic search and fact extraction across past conversations. It runs as an MCP server exposing 11 tools — `search`, `read`, `search_facts`, `search_ontology`, `ask_avatar`, `trace_fact`, `explore_graph`, `cross_project_insights`, `graph_stats`, `tag_fact`, `list_tags` (reference: `skills/remembering-conversations/MCP-TOOLS.md`).

## Build & Test Commands

```bash
npm install                         # Install dependencies (postinstall: rebuild better-sqlite3 when it does not fit this node)
npm run build                       # tsc (src/ -> dist/), then esbuild bundles src/mcp-server.ts -> dist/mcp-server.js
npm test                            # Checks that dist/ is a build of the sources, then runs all tests (vitest)
npx vitest run test/search.test.ts  # One test file (no check of dist/)
node scripts/mutants.mjs [<file>] [--only <id>] [--jobs <n>]   # Puts known mistakes back, one at a time: each has to make its test fail
```

- `dist/` is committed, because an installed plugin is nothing else: build and commit it with the sources. `pretest` runs `scripts/check-dist-fresh.mjs`, which builds into a temp folder and compares every file byte for byte (1: `dist/` is stale, 2: the sources do not build). It writes nothing.
- `dist/mcp-server.js` is the only bundle. A session starts it, and it has modules of this repository and of Node in it and nothing else: no database, no model, no MCP SDK. The servers that have them (`dist/shared-server.js`, `dist/stdio-server.js`) are reached by a path worked out at run time. `test/source-rules.test.ts` and the check above keep it so.

## Architecture

### Data Flow

1. **Sync** (`src/sync.ts`): copies the transcripts from `~/.claude/projects/` (and of other agents) to `~/.config/superpowers/conversation-archive/`, then indexes what is new: first the text, which is found by its words from then on, then the vectors, then the summaries
2. **Live index** (`src/live-index.ts`): the server follows the transcripts of the sessions whose prompts it hears, so what is said in one is found in the others within seconds. It looks every 2 s, in a long silence every 20 s at most. A question and a finished answer are read at the next look, a turn that goes on when it has taken twice as long as at the last reading. Vectors, sub-agents and what is over 8 MB are left to a sync, started after 15 quiet minutes or two hours
3. **Search** (`src/search.ts`, `src/passage-search.ts`): vector search, text search (whole turns), or — the default, `both` — one score over the passage index and the turn vectors
4. **Fact extraction** (`src/fact-extractor.ts`): an LLM (Haiku) takes decisions, preferences and patterns from the turns when a session ends
5. **Consolidation** (`src/consolidator.ts`): each new fact is compared with its nearest one; the model says whether they are the same, contradict each other, or one is the other grown
6. **Injection** (`src/inject-core.ts`): each prompt gets the related facts, from a daemon in the server

### Modules

Every module says at its top what it is for and what must stay true; read that first. By area:

| Area | Modules |
|------|---------|
| Conversations on disk | `sync.ts` (`sync-cli.ts`, `sync-lock.ts`, `due.ts`: why one need not run now) · `archive-copy.ts` (what was archived once is never lost) · `archive-io.ts` (`x.jsonl` or `x.jsonl.zst`, whichever is there) · `archive-lines.ts` (a line ends at LF only) · `conversations.ts` (which files are conversations) · `parser.ts` · `conversation-guard.ts`, `session-exclusion.ts` (exclusion markers) · `noise.ts`, `pollution-predicate.ts` (what is not indexed, in TypeScript and in SQL) |
| The index | `index-exchanges.ts` (the one way a turn gets in) · `db.ts` (`initDatabase`, `insertExchange`, `deleteExchanges`) · `schema.ts` (tables, indexes, triggers; `docs/SCHEMA.md`) · `sql.ts` (`inBatches`, `putRows`, `containing`) · `vectors.ts` (formats of the vector tables, `onVecTable`) · `archive-progress.ts` (where the next run of a grown conversation begins) · `passages.ts`, `passage-backfill.ts` · `embeddings.ts`, `tokenizer.ts`, `embedding-version.ts` |
| Search and read | `search.ts`, `passage-search.ts`, `text-match.ts`, `search-format.ts` · `show.ts` and `read-guard.ts` (`read`) · `search-cli.ts`, `show-cli.ts`, `stats.ts`, `analyze.ts` |
| Facts | `fact-db.ts` (rows) · `fact-search.ts` (`searchFactsForQuery`: words and vectors) · `facts-tool.ts` (what the fact tools answer) · `fact-extractor.ts`, `extraction-claim.ts`, `pending-extraction.ts`, `extract-workers.ts` · `consolidator.ts`, `consolidate-worker.ts`, `consolidate-health.ts`, `fact-chronology.ts` (which was said later) · `fact-validity.ts`, `secret-scan.ts` (what is not stored) · `fact-tags.ts` · `project-family.ts`, `project-canon.ts` (which folders belong together) |
| Ontology | `ontology-db.ts`, `ontology-classifier.ts`, `ontology-reply.ts`, `ontology-relations.ts`, `ontology-backfill.ts`, `ontology-browse.ts` · `avatar-responder.ts` |
| Between devices | `sync-export.ts`, `sync-import.ts`, `sync-files.ts` (the folder `sync/`) · `import-guard.ts` (a text that is an order to its reader is refused) |
| Prompt injection | `inject-protocol.ts` (what the clients and the daemon agree on) · `inject-daemon.ts`, `socket-name.ts` · `inject-core.ts`, `inject-select.ts` (which facts; shared with the bench) · `prompt-gate.ts`, `inject-host-skip.ts` · `inject-ledger.ts`, `inject-log.ts` · `inject-fallback.ts` (no daemon answers) · `native/inject-client/` (Rust, optional) |
| MCP servers | `mcp-server.ts` (what a session starts), `relay.ts`, `shared-mode.ts`, `own-cwd.ts` · `shared-server.ts`, `shared-server-core.ts`, `shared-identity.ts`, `shared-protocol.ts`, `socket-transport.ts`, `unix-socket.ts` · `stdio-server.ts` (a session that shares no server) · `server-core.ts` (the 11 tools), `session-context.ts` · `wrapper-core.ts`, `supervisor.ts` (`cli/mcp-server-wrapper.js`) |
| Upkeep | `maintenance.ts`, `db-maintenance.ts`, `vec-compact.ts` (session start) · `verify.ts`, `rebuild.ts`, `row-backup.ts`, `index-cli.ts` (`memory-bank index …`) · `cleanup-backup.ts`, `undo-file.ts` and the clean-ups in `scripts/` · `vec-migrate-guard.ts` |
| Processes and files | `pid-lock.ts` (the one lock), `proc.ts`, `worker.ts` (detached programs) · `files.ts` (`replaceFile`: whole or not at all), `file-perms.ts` · `node-abi.ts`, `npm.ts`, `deps-heal.ts` · `llm.ts`, `llm-error-class.ts` · `paths.ts`, `cli-args.ts`, `text.ts` |

What is easy to get wrong:

- **A shared server belongs to no session.** `SessionContext` says whose call it is: the working directory, the LLM settings of the child that call starts, the locale. Server code never asks its own process for them. A tool's default project comes from `sessionProject(ctx, params.project)` and nowhere else, and a session that cannot say where it runs gets an error for that one call, never "every project".
- **A server is named by its settings.** `serverEnvKind` in `shared-identity.ts` says of every variable whether it is part of the name (`identity`), only passed on (`passthrough`), or declared by each connection for its LLM child (`child`). A new variable that server code reads has to be put there.
- **Who has a name or a lock** is decided by `takeLock` (`pid-lock.ts`) alone. A lock of a process that is gone is taken over; no step takes away what another process has just put there.
- **Facts keep to their scope.** `scopeMatcher` (`project-family.ts`) is the one predicate: a project's own facts, those of its repository, and the global ones.
- **What other programs use by name** (hooks of older versions, a sync script, a dashboard) is listed in `USED_BY_NAME` in `test/source-rules.test.ts`.

### Injection replay bench

`bench/inject-replay.mjs` (sample from the inject log ∩ indexed prompts, read-only snapshot, replay of selection variants) and `bench/inject-judge.mjs` (isolated `callHaiku` judge, random-fact controls, bootstrap CIs, pre-registered decisions); what decides a number is in `bench/inject-bench-lib.mjs`. Private text stays in `.bench-out/` (gitignored); `docs/bench/` holds aggregates only and its decisions block pins `PRODUCTION_SELECT_OPTIONS` (`test/inject-core.test.ts`). Plan: `docs/plans/2026-10-19-memorilla-applicability.md`.

### Plugin Structure

```
.claude-plugin/plugin.json  # Plugin manifest (MCP server, agents)
hooks/hooks.json            # SessionStart (startup|resume: session-start.js in the background, fact-consolidate-hook.js for the key facts; compact: ledger reset), SessionEnd, UserPromptSubmit
agents/  commands/  skills/ # What Claude Code offers
scripts/                    # Hooks, detached workers, maintenance commands
cli/                        # memory-bank, memory-bank-index, memory-bank-search, memory-bank-mcp-server
ui/                         # Dashboard (ui/server.cjs), Hue OS chat, relation galaxy (ui/relations/)
native/inject-client/       # Optional client of the prompt hook
test/kit/                   # What the tests share; test/mutants/ the mistakes they are there for
```

### Database

Single SQLite database at `~/.config/superpowers/conversation-index/db.sqlite` with `sqlite-vec` extension; every table and column is in `docs/SCHEMA.md`:

- `exchanges`, `tool_calls` — turns and the tools they used; `exchanges_fts` — their words; `vec_exchanges` — their vectors
- `passage_owners`, `passages`, `passage_texts`, `passages_fts` — the passage index, derived from `exchanges`: filled by `insertExchange(…, passages)` and the backfill, emptied by a trigger
- `facts`, `fact_revisions`, `fact_origins`, `vec_facts`, `vec_facts_kr` — extracted facts with scope (project/global) and category, and their history
- `ontology_domains`, `ontology_categories`, `ontology_relations`, `vec_categories`
- `extraction_log` — per session: what was extracted, who is at it; `archive_progress` — per conversation: what the index holds of it; `exchange_repoints` — replaced turns whose facts still name the old id

`schema.ts` brings a database up to date in one transaction when it is opened; one that is up to date is only read. Raise `SCHEMA_VERSION` with every change there.

What each maintenance command (`--verify`, `--repair`, `--rebuild`, the clean-up scripts, session-start maintenance) reads, changes and refuses to do: `docs/index-maintenance.md`. Rule: nothing is deleted without its own flag, and a backup is written and counted before any delete.

### Fact System

Facts have 5 categories: `decision`, `preference`, `pattern`, `knowledge`, `constraint`.
Scope isolation: a project sees its own facts, those of its repository family and the global ones.
Consolidation relations: `DUPLICATE` (merge), `CONTRADICTION` (replace), `EVOLUTION` (update), `INDEPENDENT` (keep both). Which of two facts is the older one is told by when they were said (`fact-chronology.ts`).

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `ANTHROPIC_API_KEY` / `MEMORY_BANK_API_TOKEN` | API key for LLM calls when the Agent SDK cannot be used / for the summarizer |
| `MEMORY_BANK_FACT_MODEL` | Override fact extraction model (default: `claude-haiku-5-5`) |
| `MEMORY_BANK_API_MODEL` / `MEMORY_BANK_API_MODEL_FALLBACK` / `MEMORY_BANK_API_BASE_URL` / `MEMORY_BANK_API_TIMEOUT_MS` | Summaries: model, model after a refusal, endpoint, timeout |
| `MEMORY_BANK_LLM_RETRIES` / `MEMORY_BANK_LLM_RETRY_BASE_MS` / `MEMORY_BANK_LLM_TRANSCRIPT_TTL_HOURS` | Tries after a failed call (2), wait before the first (500, then three times as long each), how long the transcripts of the calls are kept (24) |
| `MEMORY_BANK_CONFIG_DIR` | The folder of everything (else `PERSONAL_SUPERPOWERS_DIR`, `XDG_CONFIG_HOME/superpowers`, `~/.config/superpowers`) |
| `MEMORY_BANK_DB_PATH` / `TEST_DB_PATH` | Override database path. The locks, logs and `sync/` stay in the index dir |
| `MEMORY_BANK_MODEL_DIR` / `MEMORY_BANK_EMBEDDING_MODEL` | Folder of the model files (default `<indexDir>/models`) / another model for transformers.js: its vectors get a version of their own and everything is embedded again |
| `MEMORY_BANK_AGENT_SOURCES` | Other agents whose conversations are indexed: `[{"name","sourceDir"}]` with absolute paths (or `agent-sources.json` in the index dir) |
| `CONVERSATION_SEARCH_EXCLUDE_PROJECTS` | Projects that are not indexed, separated by commas (or `exclude.txt` in the index dir) |
| `MEMORY_BANK_LIVE_INDEX` | `0` = the server does not follow the transcripts of its sessions; what they say is found after the next sync |
| `MEMORY_BANK_SYNC_MIN_INTERVAL_S` | A session start syncs only when the last sync ended at least this long ago (default 600; `0` = at every start) |
| `TEST_ARCHIVE_DIR` / `TEST_PROJECTS_DIR` | Override archive directory / the folder of Claude Code's transcripts |
| `MEMORY_BANK_TEST_GUARD` | `1` (set by `test/setup.ts`) = `initDatabase()` throws on a database under the real `~/.config/superpowers` (`src/test-guard.ts`) |
| `MEMORY_BANK_TEST_LLM_BASE_URL` | Test runs only: the `ANTHROPIC_BASE_URL` tests get instead of the closed local port |
| `MEMORY_BANK_MAX_EXTRACT_CALLS` | Extraction batches per session (default 12, at most 60 — a larger value is read as 60, a non-positive-integer as 12). Batches, not LLM calls: per-batch retries (3 attempts by default) and the classification and relation calls for the stored facts are separate |
| `BACKFILL_QUIET_MINUTES` / `BACKFILL_MIN_EXCHANGES` / `BACKFILL_EXCLUDE_PROJECTS` | Which sessions the backfill extracts: quiet for this many minutes (default 60; `0` = no wait; above 10080 = 7 days, or not a number, means the default), with this many turns (default 2), not in or below these folders (separated by commas; default: the checkouts of this plugin) |
| `BACKFILL_EXTRACT_MAX` / `BACKFILL_ONTOLOGY_MAX` / `BACKFILL_BATCH_SIZE` / `BACKFILL_CONCURRENCY` / `BACKFILL_RELATIONS` | Sessions and facts per run, facts per call, calls at a time, relations too (README) |
| `MEMORY_BANK_UI_HOST` / `MEMORY_BANK_UI_TOKEN` | Web UI (`ui/server.cjs`) listen address (default `127.0.0.1`) and access token; a non-loopback address without a 16+ character token refuses to start (`ui/access.mjs`) |
| `MEMORY_BANK_UI_TRUST_PROXY` | `1` = the dashboard port counts the Hue OS login limit and daily quota per `X-Forwarded-For` address instead of the connection's own (set only behind a proxy you run — otherwise the caller types the header); the Hue OS public listener always reads it |
| `HUE_OS_PUBLIC_PORT` / `REPLACEMENT_OS_ACCESS_PASSWORD` | Second loopback listener with the Hue OS chat routes only (the one port a tunnel may point at), and the Hue OS login password — no default; unset = login off |
| `MEMORY_BANK_MAINTENANCE_INTERVAL_MIN` | Session-start maintenance interval in minutes (default 360, 0 = every start; a partial run retries after 60) |
| `MEMORY_BANK_NODE` | Node binary for hooks when the default node's ABI does not match better-sqlite3 |
| `MEMORY_BANK_SHARED_SERVER` | `0`/`false`/`off`/`no` = this session runs its own MCP server instead of using the shared one (same effect: a file `shared-server.off` in the index dir). `test/setup.ts` sets `0` unless a test sets it — a test that wants the shared server builds its environment with `sessionEnv()` (`test/kit/sessions.ts`) |
| `MEMORY_BANK_SHARED_IDLE_MS` / `MEMORY_BANK_SHARED_TICK_MS` / `MEMORY_BANK_SHARED_RETIRE_GRACE_MS` | Shared server: time with no session before it ends (default 600000), self-check interval (45000), wait after the last session of a retiring server (5000). Read by the server, so part of its identity |
| `MEMORY_BANK_RELAY_YOUNG_MS` / `MEMORY_BANK_RELAY_START_WAIT_MS` / `MEMORY_BANK_RELAY_HELLO_MS` / `MEMORY_BANK_RELAY_PING_AFTER_MS` / `MEMORY_BANK_RELAY_DEBUG` | Relay only (never passed to a server): how long a relay counts as "just begun" (8000 — a start failure then exits 1 for the wrapper's rescue), wait for a started server (30000), hello deadline (10000), silence before a ping (30000), `1` = connection events on stderr. `MEMORY_BANK_RELAY_STABLE_MS` (10000): a connection that ends sooner counts as a server that ended right after it started |
| `MEMORY_BANK_INJECT_HOOK_BUDGET_MS` | Injection hook time budget that bounds its cold fallback and native-ABI re-run (default 30000 = the hook's `timeout` in hooks.json) |
| `MEMORY_BANK_INJECT_HEADLESS` / `MEMORY_BANK_INJECT_CODEX` | `0` = no injection for `claude -p`/Agent SDK sessions (entry point `sdk-*`) / for Codex prompts; unset = inject as before. Judged twice and either says no (`inject-host-skip.ts`): by the hook client on its own environment before it asks the daemon, and where the block is computed. The hook's environment alone is enough — settings.json `env`, or one run (`MEMORY_BANK_INJECT_HEADLESS=0 claude -p …`) |
| `MEMORY_BANK_INJECT_COLD_ON_TIMEOUT` | `0` = when the warm daemon did not answer in time, skip the cold recomputation (default: run it) |
| `MEMORY_BANK_REPEAT_DETECT` | `1` = also say when a prompt like this one was asked before (off by default: it reads every turn vector) |
| `MEMORY_BANK_KEY_FACTS_GLOBAL_MAX` | Global facts in the session-start key-facts block, after the project's (default 3; a non-negative integer) |
| `MEMORY_BANK_DRIFT_REMOTE` | Session-start version check: `off` = never ask the upstream repository for tags; another value = the repository to ask instead of package.json's |
| `MEMORY_BANK_INJECT_RECLAIM_MS` / `MEMORY_BANK_INJECT_IDLE_MS` / `MEMORY_BANK_DRIFT_SWEEP` | Test-only: how often an MCP server looks at the inject-daemon socket again (default 45000) / how long the daemon waits for a client that stops talking (10000) / `0` = the drift check skips its process sweep |
| `MEMORY_BANK_NATIVE_CLIENT` | Path of the native inject client the hook wrapper runs (default `<indexDir>/bin/memory-bank-inject-client-<SRC_HASH>`; used only when the `.srchash` beside it matches `native/inject-client/SRC_HASH`) |
| `MEMORY_BANK_SQLITE_MMAP_BYTES` | `PRAGMA mmap_size` of the search connection (writable, used only for reads) (default 268435456; `0` turns mmap off; a non-integer falls back to the default with one stderr line) |
| `MEMORY_BANK_CARGO` | `build-native-client.sh`: explicit cargo path, or `none` to behave as if cargo were absent (tests) |
| `MEMORY_BANK_SESSION_START_SPAWN` | `0` = detached programs are only named, not started (tests) |
| `MEMORY_BANK_WRAPPER_POLL_MS` / `MEMORY_BANK_WRAPPER_NO_NPM` | Test-only: how often the wrapper looks for an update (45000) / `1` = it never runs npm |
| `MEMORY_BANK_PLUGIN_CACHE_DIR` / `MEMORY_BANK_PROCESS_SCAN_ROOT` | Test-only: narrow the int8 migration guard's install-dir / process scan (the migration prints them when set) |

### Ontology System

Automatic classification of facts into domain/category hierarchy:
- `ontology_domains` — Top-level groupings (e.g., "Infrastructure", "Frontend")
- `ontology_categories` — Sub-groupings within domains
- `ontology_relations` — Typed relations between facts: `INFLUENCES`, `SUPERSEDES`, `SUPPORTS`, `CONTRADICTS`
- Classification runs after the facts of a save are committed, via `classifyAndLinkFacts()` — one LLM call for the whole save (20 facts per call), then one relation call per fact. A fact the reply left out takes an attempt and waits for the backfill worker; a failed call burns no attempt
- A category is identified by its name key (`ontologyNameKey()`: case, spacing and punctuation folded; the column `name_key`). Rows without a key (written by older code or the sync import) are filled when they are looked up. A name the model returns is matched to an existing category (named domain → candidates shown → any domain) before anything is created; `createCategory()` is idempotent on (domain, key). There is no UNIQUE index: same-name rows that predate the key are not merged
- `createRelation()` refuses a `SUPERSEDES` whose mirror exists and a relation of a fact to itself (`RelationRefusedError`). The judge writes no `SUPERSEDES` between siblings — facts of one extraction (same source exchanges) or lines of one memory document — because no order in time exists between them
- A relation is about two sentences. When one of them changes, the fact is judged again (`judgeAgain`), and a relation from another device is taken only for the sentences it was judged by

### Avatar Responder

`ask_avatar` tool — answers questions grounded in the user's past decisions and facts with confidence scoring and cited sources.

## Tech Stack

- TypeScript 5.9 (ES2022, ESM modules — `"type": "module"` in package.json), Node >= 22.15
- SQLite via `better-sqlite3` 12.x + `sqlite-vec` 0.1.x for vector search
- `onnxruntime-node` for embeddings (multilingual-e5-small int8, 384-dim); `@xenova/transformers` only fetches the model and runs others
- `@anthropic-ai/claude-agent-sdk` and `@anthropic-ai/sdk` for LLM calls (Haiku)
- `@modelcontextprotocol/sdk` for MCP, `zod` 4.x for input validation
- `marked` 16.x for Markdown rendering
- Vitest 3.x, `fast-check` (properties) and `z3-solver` (proofs) for testing

## Coding Conventions

### ESM Module System
- All imports use `.js` extension: `import { foo } from './bar.js'`
- `require()` is forbidden — use `import` exclusively. One exception: `src/node-abi.ts` loads better-sqlite3 through `createRequire` to catch an ABI mismatch synchronously, before a hook reads stdin (an `import` of a mismatched addon fails at module load, where no hook code can catch it)
- CommonJS files use `.cjs` extension (`ui/server.cjs`)

### Database Patterns
- Always call `db.close()` in `finally` blocks to prevent connection leaks
- `initDatabase()` is the only way to a writable connection: it sets the busy timeout, WAL, `recursive_triggers` and the schema
- Read what a write depends on under its lock: `db.transaction(…).immediate()`
- Vector tables (sqlite-vec) have no REPLACE: `putVector` / `dropVector`. A KNN reads the format of its table in the same transaction as the vectors (`onVecTable`)
- A vec0 KNN's `LIMIT` must not exceed `VEC0_KNN_K_MAX` (`vectors.ts`) — a larger k throws. Page up to it and stop once the last row is past the threshold (rows come back nearest first). An `id IN (…)` list with one id that is not in the table makes the whole answer empty: join it with the table's `_rowids`
- Many rows are written or deleted with `inBatches()` (`sql.ts`): a transaction ends after 400 ms or 2,000 rows, with a pause before the next. Other processes wait 5 s for the lock at most
- Delete children first: `tool_calls` of a turn go before the turn (older databases differ in whether they cascade)
- One turn of one file is one row: `insertExchange` takes older snapshots of it away, refuses a shorter one, and queues the old ids in `exchange_repoints`; `repointQueuedExchangeSources` moves the facts afterwards, outside the write transaction
- A check added to `initDatabase()` runs on every open, next to processes of older versions that share the database: it must be a no-op once applied and must not fight what older code re-creates. Known exception: `idx_facts_active` — 1.7.x re-creates it on its next open, so it is dropped at most once per `FACTS_ACTIVE_INDEX_REDROP_MS`
- User text in LIKE goes through `containing()`, with `ESCAPE '\'`
- Use parameterized queries — never interpolate user input into SQL

### Error Handling
- A line of JSONL that does not parse is skipped, the rest is read
- `messageOf()` (`text.ts`) turns an unknown error into a string
- LLM failures are told and not fatal; whether one is tried again is decided by `classifyLlmError`
- Files are replaced whole: `replaceFile` (temp file and rename)
- What fails says so. No fallback hides it unless a comment says who asked for that

### Type Patterns
- Zod schemas for all MCP tool input validation
- Interface types in `src/types.ts` for shared data structures
- DB row types defined as local interfaces near usage
- `(row as Type)` casting for `better-sqlite3` query results

### Testing Patterns
- A test says what is always so, and tries to break it: `forAll` (random input), `everyOf` / `everyList` (every case of a small range), `explore` (every interleaving of a few processes, on files and a database in memory), `proves` (z3, every value). `it` is for what has one case. `PROPERTY_SEED` and `PROPERTY_RUNS` try other inputs and more of them
- Every bug that was fixed has an entry in `test/mutants/`: the change that brings it back and the test that notices. Fixing one means adding both. What is guarded by which test: `docs/verification/bugs.md`, `docs/verification/invariants.md`
- `test/kit/`: `world.ts` (`machine()`: a computer nobody has used; `emptyDb()`; `runNode()`: a program with stand-ins for the models), `rows.ts` (facts and turns), `llm.ts` and `embeddings.ts` (stand-ins), `transcript.ts`, `clock.ts`, `steps.ts` (a process that dies at any step, longest lock), `interleave.ts`, `daemon.ts`, `sessions.ts` (sessions and shared servers as processes), `browser.ts` (the pages of `ui/`)
- `test/setup.ts` gives every test file temp defaults for `MEMORY_BANK_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, `TEST_PROJECTS_DIR`, points `ANTHROPIC_BASE_URL` at a closed local port and turns the live-database guard on — a test never opens the real database or calls a real model. What a test fakes (spies, variables, globals, the clock) is undone after it
- `test/source-rules.test.ts` reads the sources: a server loads no module that asks its own process for a folder, a locale or an LLM setting; the entry of a session loads neither database nor model; detached programs are started in one place; nothing a program is given becomes part of a statement
- Tests of the shared server put their config dir under `/tmp` (`shortDir()`): a unix socket path is short, and with a longer one a session quietly runs its own server. Every test ends what it started (`endAll()`)
