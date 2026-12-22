# Database Schema

## Facts and session processing

The conversation tables below can be rebuilt from the local archive. Preserve the fact layer and its processing state when rebuilding. These fields need more than their name to be read right:

| Location | Meaning and upgrade behavior |
| --- | --- |
| `extraction_log.extracted` | A nonnegative number counts extracted facts. Negative values identify a seeded session (`-1`), a permanent failure (`-2`), a live claim (`-3`), a retryable internal failure (`-4`) or an explicit exclusion (`-5`). An exclusion revokes a pending claim and survives a restart. It does not erase previously stored conversations or decisions. |
| `extraction_log.seen_exchanges`, `seen_last`, `seen_versions` | Added by the first extraction, so a database that never had one lacks them. `seen_versions`: JSON groups the SHA-256 digests of the exchange ID, question and answer into `done` and `deferred`. An older completion with a matching row count establishes its first baseline without calling a model again. Earlier text changes cannot be inferred from that count. |
| `facts.source_exchange_ids` | Newly extracted facts refer to the exchanges in the batch presented to the model. The batch identifies possible evidence. It does not prove that every exchange supports that statement. Older facts can refer to an entire session. |
| `facts.created_at`, `facts.content_at` and `facts.statement_window` | Creation time keeps the ingestion cursor stable. The statement window records the surviving version's source interval at merge time. It can predate insertion. Legacy content times are a fallback when no source time can be resolved. Overlapping or partially resolved source evidence defers automatic replacement. |
| `facts.consolidated_count` | A cumulative weight used for ranking. It can increase on duplicate merges and revisions. Only the user can give a sentence the `verified` label. |
| `facts.tags` and `facts.review_history` | A rewrite moves the previous `verified` label to an array of records containing `tag`, `content_sha256` and `archived_at`. Other labels remain active. The archive time describes when the review was retired. |
| Exact-deduplication backups, `restore_done` | Restoration and the receipt for the surviving fact share a transaction. A repeated restore cannot subtract the same count twice. For a legacy backup the first restore checks whether a removed row still has the cleanup timestamp. |

Before opening the index for an excluded session, the end-of-session worker stages an empty private file next to the database. Its suffix is `.excluded-` followed by the session ID's SHA-256 digest. If the database was busy, the next extraction checks the file and records the exclusion before attempting a claim. Keep a pending file with its database until the exclusion is committed. If the filesystem and the database both reject writes, the worker stops that attempt but cannot make the exclusion durable.

Use the fact-layer backup when preserving local review and extraction state. A file exchange between devices transfers only the fields selected by the exporter.

## Tables

`src/schema.ts` is the definition of everything in the database: columns by table, virtual tables, indexes and triggers. This file says what they are for.

### `exchanges`

One row for each turn of a conversation: a question and the answer to it.

| Columns | Meaning |
| --- | --- |
| `id` | Made of the archive path and the lines of the turn, so the same file gives the same ids. A turn that grows gets a new one, and its row takes the place of the old one. |
| `project`, `timestamp`, `session_id`, `cwd`, `git_branch`, `claude_version`, `coding_agent` | From the transcript. `coding_agent` is what the indexing command was told, or what the other rows of the file say. |
| `user_message`, `assistant_message` | The text. |
| `archive_path`, `line_start`, `line_end` | Where the transcript has it. There is one row for a path and a first line. |
| `parent_uuid`, `is_sidechain`, `thinking_level`, `thinking_disabled`, `thinking_triggers` | Metadata of the transcript. |
| `embedding_version` | The model of the vector in `vec_exchanges`: `0` none yet, `1` to `3` the models of the releases, from `1000` on a number made of the name of a model that a user chose. |
| `last_indexed` | When the text was written, in milliseconds. Making a vector does not change it. |
| `embedding` | Not used. |

### `tool_calls`

The tools a turn used, in the order they were called. `tool_input` holds the first 1,000 characters of the JSON and how many are left out; the transcript has all of it. The foreign key to `exchanges` has no `ON DELETE CASCADE` (some databases of older versions have one), so the calls are deleted before the turn.

### Vectors

`vec_exchanges`, `vec_facts` (the sentence of a fact), `vec_facts_kr` (its Korean sentence) and `vec_categories` are `sqlite-vec` tables of `(id TEXT PRIMARY KEY, embedding int8[384])`. A byte is `round(x * scale)`. The scale of a table is in `vec_int8_scale`; a table that is not in there has 127, which is what older versions take for granted.

Databases that were made before 1.2 (turns) or 1.3.4 (facts) have `FLOAT[384]` tables. They work as they are. `scripts/migrate-vec-int8.mjs` and `scripts/migrate-vec-facts-int8.mjs` give them bytes; the tables of facts get the scale 430 (600 when 1.7.7 to 1.10.0 did it, which goes on being read). A byte in a table with the scale 430 is 90 at most, so the bytes of two vectors never differ by more than `sqlite-vec` can square.

A table keeps its vectors in chunks of 1,024 slots, and a search reads every slot. `scripts/compact-vec-tables.mjs` and the maintenance at a session start move the vectors of the emptiest chunks to the end, so that the chunks are given back.

### `exchanges_fts` and `fts_meta`

The words of the turns (FTS5, `porter unicode61`, `detail=column`). The text itself is read from `exchanges` by rowid. Three triggers keep it true for every program that writes `exchanges`.

| `fts_meta.key` | Value |
| --- | --- |
| `exchanges_fts_built` | `1` when every turn is in the text index, else `0`: the search goes another way until `scripts/backfill-fts.mjs` has built it. |
| `idx_facts_active_dropped_at` | When this version last dropped an index that 1.7.x makes at every open, in milliseconds. |

### `facts`, `fact_revisions` and `fact_origins`

One row of `facts` for each sentence that was learned, active (`is_active = 1`) or not: a fact that is merged away or switched off stays, and so does its history.

| Columns of `facts` | Meaning |
| --- | --- |
| `fact`, `fact_kr` | The sentence, and the same in Korean when there is one. |
| `category` | `decision`, `preference`, `pattern`, `knowledge` or `constraint`; older rows can have another word. |
| `scope_type`, `scope_project` | `global`, or `project` with the path of its folder. A slug that an older version wrote is turned into the path when the database is opened. |
| `source_exchange_ids` | JSON list of the turns it was drawn from. `memory-doc:…` names a line of a memory document. |
| `created_at`, `updated_at` | When it was stored, and when its sentence, its sources or its state last changed. A classification or a vector changes neither. |
| `content_at`, `statement_window` | When the sentence was said: a moment, or the first and the last one possible (`from/to`). Empty when only the turns can tell. The trigger `facts_reworded_au` empties both when a program changes the sentence and says nothing about them. |
| `embedding`, `embedding_version` | The vector as floats, and which model made it and those in `vec_facts` and `vec_facts_kr`. |
| `ontology_category_id`, `ontology_attempts`, `ontology_last_attempt_at` | Its category, or how often one was asked for in vain. |
| `consolidation_attempts` | How often the provider refused a comparison of it. |
| `coding_agent`, `consolidated_count`, `tags`, `review_history` | See above; the agent of the conversation. |

A row of `fact_revisions` says which sentence (`previous_fact`) became which (`new_fact`), when and why. `fact_origins` names the facts that came from another device, whose turns are not here and never were.

### Ontology

`ontology_domains` and `ontology_categories` (of a domain) are names the model has given; `name_key` is the name without case, spacing and punctuation, by which a category is found again. It is empty on rows of older versions until somebody looks for one. `ontology_relations` holds what was judged of two sentences: `source_fact_id` `relation_type` `target_fact_id`. When a sentence changes, what was judged by it goes, and the fact is judged again. `owed_relations` (`fact_id`, `since`) is made when it is first needed: the facts whose neighbours have still to be judged, because the process ended or the model could not be reached. The ontology backfill takes up those that have waited for an hour.

### `exchange_repoints`

Rows of `exchanges` that were replaced (`from_id`) and the row that took their place (`to_id`). Facts and revisions that name the old one as their source are changed after the write (`repointQueuedExchangeSources` in `src/index-exchanges.ts`): at once when facts had been taken from the session (`session_id`), and for every pair once more when it is a day old (`queued_at`). Then the pair goes.

### Passage index

The keyword side of the default search. Every turn is cut into passages of about 200 characters, at most 280 (`src/passages.ts`). No message text is copied: a passage is a character range of the stored messages.

```sql
CREATE TABLE passage_owners (      -- one row per indexed turn
  n INTEGER PRIMARY KEY,
  exchange_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,        -- PASSAGE_VERSION; a turn with an older one is cut again, one with a newer one stays
  answers TEXT                     -- where in the answer each of its messages starts, and its line in the transcript: [[0,4],[35,6]];
                                   -- NULL not looked up yet, '[]' not to be had, '' the turn has no passages (machine noise)
);
CREATE TABLE passages (
  owner INTEGER NOT NULL,          -- passage_owners.n
  seq INTEGER NOT NULL,
  role INTEGER NOT NULL,           -- 0 user message, 1 answer
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  text_id INTEGER NOT NULL,        -- passage_texts.id
  PRIMARY KEY (owner, seq)
) WITHOUT ROWID;
CREATE TABLE passage_texts (       -- one row per distinct text, however many turns hold it
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- never given again
  hash BLOB NOT NULL UNIQUE        -- of PASSAGE_VERSION and the text, so that no text keeps the terms of other rules
);
CREATE VIRTUAL TABLE passages_fts USING fts5(  -- rowid = passage_texts.id
  terms, content='', contentless_delete=1, tokenize='unicode61'
);
```

`terms` holds what `passageTerms()` makes of the text: Latin words and numbers whole, Hangul, Han and kana as overlapping pairs of characters. The trigger `exchanges_passages_ad` removes the passages of a deleted or replaced turn, also when a version without these tables deletes it. A turn such a version adds has no row in `passage_owners`; the search then asks the whole-turn keyword index as well, and `scripts/passage-backfill-worker.js` cuts the turn at the next session start. The worker also drops the texts no turn holds any more.

Any of the tables can be dropped or emptied at any time: they are filled again from `exchanges`.

### `archive_progress`

What the index says about each archived conversation: which state of its source it holds in full, and where the next run begins when the conversation has grown (`src/archive-progress.ts`).

```sql
CREATE TABLE archive_progress (
  archive_path TEXT PRIMARY KEY,
  source TEXT,                     -- which file the source was (device, inode, size, times) when all its turns were in the index; NULL when some are not
  archived TEXT,                   -- what the archived file was then
  version INTEGER NOT NULL,        -- RECORD_VERSION; with another one the record does not count
  line INTEGER NOT NULL,           -- the last turn that was seen begins at this line
  offset INTEGER NOT NULL,         -- bytes before it
  summary_failures INTEGER NOT NULL,
  summary_retry_at INTEGER NOT NULL
) WITHOUT ROWID;
```

A record is true or it is not there. It is written after the turns, in a transaction that looks whether they are all there, and the trigger `archive_progress_ad` takes back what it says when any program deletes a turn. A conversation without a true record is read again from its first line, so rows can be deleted at any time.

## Indexes

Besides those that look rows up by a column (`idx_timestamp`, `idx_session_id`, `idx_project`, `idx_archive_path` and so on):

| Index | For |
| --- | --- |
| `idx_exchanges_path_line` | Finding the row a turn replaces. Making it reads every turn under the write lock, so it is made only while there are none. `scripts/dedupe-exchange-snapshots.mjs --create-index` makes it on a database that has turns; without it the lookup goes by file. |
| `idx_ontology_relations_triple` | Unique: one relation of a kind between two facts. |
| `idx_facts_category`, `idx_facts_ontology`, `idx_facts_tags`, `idx_relations_type` | Counting without reading the facts, which carry a vector each. |

## Schema evolution

`PRAGMA user_version` is the number of the schema (`SCHEMA_VERSION` in `src/schema.ts`). Opening a database that has the number and every table, index and trigger only reads it, so it never waits for a process that writes. Any other database gets what it lacks in one transaction that takes the write lock first: missing tables and columns, indexes and triggers whose definition differs, and the passage tables anew when one of them is missing or different. Processes that open an old database at the same moment do it one after the other.

Versions up to 1.10.0 share the database. They do not know the number, and create only what has no table, index or trigger of its name. So a new column needs a constant default or none, a new definition of an index keeps the old name, and the number goes up with every change.
