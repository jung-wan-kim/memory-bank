# Database Schema

## Facts and session processing

The conversation tables below can be rebuilt from the local archive. Preserve the fact layer and its processing state when rebuilding. The following fields are added on demand, so a database that has never used a feature can lack its column.

| Location | Meaning and upgrade behavior |
| --- | --- |
| `extraction_log.extracted` | A nonnegative number counts extracted facts. Negative values identify a seeded session (`-1`), a permanent failure (`-2`), a live claim (`-3`), a retryable internal failure (`-4`) or an explicit exclusion (`-5`). An exclusion revokes a pending claim and survives a restart. It does not erase previously stored conversations or decisions. |
| `extraction_log.seen_versions` | JSON groups the SHA-256 digests of the exchange ID, question and answer into `done` and `deferred`. An older completion with a matching row count establishes its first baseline without calling a model again. Earlier text changes cannot be inferred from that count. |
| `facts.source_exchange_ids` | Newly extracted facts refer to the exchanges in the batch presented to the model. The batch identifies possible evidence. It does not prove that every exchange supports that statement. Older facts can refer to an entire session. |
| `facts.created_at`, `facts.content_at` and `facts.statement_window` | Creation time keeps the ingestion cursor stable. The statement window records the surviving version's source interval at merge time. It can predate insertion. Legacy content times are a fallback when no source time can be resolved. Overlapping or partially resolved source evidence defers automatic replacement. |
| `facts.consolidated_count` | A cumulative weight used for ranking. It can increase on duplicate merges and revisions. Only the user can give a sentence the `verified` label. |
| `facts.tags` and `facts.review_history` | A rewrite moves the previous `verified` label to an array of records containing `tag`, `content_sha256` and `archived_at`. Other labels remain active. The archive time describes when the review was retired. |
| Exact-deduplication backups, `restore_done` | Restoration and the receipt for the surviving fact share a transaction. A repeated restore cannot subtract the same count twice. For a legacy backup the first restore checks whether a removed row still has the cleanup timestamp. |

Before opening the index for an excluded session, the end-of-session worker stages an empty private file next to the database. Its suffix is `.excluded-` followed by the session ID's SHA-256 digest. If the database was busy, the next extraction checks the file and records the exclusion before attempting a claim. Keep a pending file with its database until the exclusion is committed. If the filesystem and the database both reject writes, the worker stops that attempt but cannot make the exclusion durable.

Use the fact-layer backup when preserving local review and extraction state. A file exchange between devices transfers only the fields selected by the exporter.

## Tables

### `exchanges`

Core conversation exchanges (user-agent pairs).

```sql
CREATE TABLE exchanges (
  id TEXT PRIMARY KEY,

  -- Content
  user_message TEXT NOT NULL,
  assistant_message TEXT NOT NULL,

  -- Location
  project TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,

  -- Timing
  timestamp TEXT NOT NULL,
  last_indexed INTEGER,

  -- Conversation structure
  parent_uuid TEXT,           -- Links to parent exchange
  is_sidechain BOOLEAN,       -- True if subagent conversation

  -- Session context
  session_id TEXT,
  cwd TEXT,                   -- Working directory
  git_branch TEXT,
  claude_version TEXT,

  -- Thinking metadata
  thinking_level TEXT,        -- "none", "high", etc.
  thinking_disabled BOOLEAN,
  thinking_triggers TEXT      -- JSON array of trigger info
);
```

### `tool_calls`

Tool usage tracking for searchable tool patterns.

```sql
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  exchange_id TEXT NOT NULL,  -- Foreign key to exchanges.id
  tool_name TEXT NOT NULL,
  tool_input TEXT,            -- JSON of tool parameters
  tool_result TEXT,           -- Result content
  is_error BOOLEAN,
  timestamp TEXT NOT NULL,

  FOREIGN KEY (exchange_id) REFERENCES exchanges(id)
);

CREATE INDEX idx_tool_name ON tool_calls(tool_name);
CREATE INDEX idx_exchange_id ON tool_calls(exchange_id);
```

### `vec_exchanges`

Vector embeddings for semantic search (sqlite-vec).

```sql
CREATE VIRTUAL TABLE vec_exchanges USING vec0(
  id TEXT PRIMARY KEY,
  embedding FLOAT[384]
);
```

### Passage index

The keyword side of the default search. Every turn is cut into passages of about 200 characters, at most 280 (`src/passages.ts`). No message text is copied: a passage is a character range of the stored messages.

```sql
CREATE TABLE passage_owners (      -- one row per indexed turn
  n INTEGER PRIMARY KEY,
  exchange_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,        -- of the splitter; an older one means the turn is cut again
  lines INTEGER NOT NULL           -- transcript lines: 0 not looked up yet, 1 recorded, 2 not to be had
);
CREATE TABLE passages (
  owner INTEGER NOT NULL,          -- passage_owners.n
  seq INTEGER NOT NULL,
  role INTEGER NOT NULL,           -- 0 user message, 1 answer
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  line INTEGER,                    -- line of the transcript the message is on
  text_id INTEGER NOT NULL,        -- passage_texts.id
  PRIMARY KEY (owner, seq)
) WITHOUT ROWID;
CREATE TABLE passage_texts (       -- one row per distinct text, however many turns hold it
  id INTEGER PRIMARY KEY,
  hash BLOB NOT NULL UNIQUE
);
CREATE VIRTUAL TABLE passages_fts USING fts5(  -- rowid = passage_texts.id
  terms, content='', contentless_delete=1, tokenize='unicode61'
);
```

`terms` holds what `passageTerms()` makes of the text: Latin words and numbers whole, Hangul, Han and kana as overlapping pairs of characters. The trigger `exchanges_passages_ad` removes the passages of a deleted or replaced turn, also when a version without these tables deletes it. A turn such a version adds has no row in `passage_owners`; the search then asks the whole-turn keyword index as well, and `scripts/passage-backfill-worker.js` cuts the turn at the next session start. The worker also drops the texts no turn holds any more.

The tables can be dropped or emptied at any time: they are filled again from `exchanges`.

### `archive_progress`

Where the next indexing run of a grown conversation begins (`src/archive-progress.ts`).

```sql
CREATE TABLE archive_progress (
  archive_path TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  line INTEGER NOT NULL,           -- the last turn the previous run saw begins here
  offset INTEGER NOT NULL,         -- bytes before that line
  anchor BLOB NOT NULL,            -- digest of the first 4 KB and of the 64 KB before the place
  turns INTEGER NOT NULL           -- turns indexed before the place
) WITHOUT ROWID;
```

The place is used only while the anchor and the number of indexed turns still hold; otherwise the file is read from its first line. A missing row means the same.

## Indexes

```sql
-- Time-based sorting
CREATE INDEX idx_timestamp ON exchanges(timestamp DESC);

-- Session lookups
CREATE INDEX idx_session_id ON exchanges(session_id);

-- Project filtering
CREATE INDEX idx_project ON exchanges(project);

-- Sidechain filtering
CREATE INDEX idx_sidechain ON exchanges(is_sidechain);

-- Branch filtering
CREATE INDEX idx_git_branch ON exchanges(git_branch);
```

## Schema Evolution

Schema changes are applied via migrations in `src/db.ts`:

1. Check for missing columns using `pragma_table_info()`
2. Add new columns with `ALTER TABLE`
3. Populate with data from re-indexing if needed

Migrations are idempotent - safe to run multiple times.
