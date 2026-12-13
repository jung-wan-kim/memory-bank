# 재현 부록 · Memory Bank 783eda1

[보고서로 돌아가기](README.md)

## 환경과 범위

- 기준은 로컬 Git `783eda1c6a191ea2d2485ef3f63080fb4cdf83b5`다. Node.js 26.15.0, Vitest 3.2.7, 저장소의 기존 의존성을 사용했다. 보고서와 부록은 기준 커밋 이후 추가한 문서다. 해당 커밋의 제품 코드와 이 부록이 함께 있는 작업 폴더에서 저장소 루트를 기준으로 실행한다.
- 아래 코드는 결과를 관찰하기 위한 실험이다. 종료 코드 0은 실험이 실행됐다는 의미다. 관찰한 문제가 해결됐다는 판정으로 사용하면 안 된다.
- 실험용 데이터베이스는 메모리에서만 열고(`:memory:`) [기존 시험](../../test/avatar-responder.test.ts)의 최소 스키마에 필요한 열만 보충한다. 대화·프로젝트·벡터는 모두 합성 자료다. 실제 서비스에 질문을 보내지 않는다.
- 실제 검색 함수, 선택기, 추출 응답 판독기, 통합 함수, 태그 검색과 복원 함수를 호출한다. 모델 응답과 벡터 생성, 세션 전달 기록의 저장장치, 로그 출력은 대역으로 교체한다. 문장 품질을 측정하는 시험은 아니다.
- 제외 실험은 [종료 작업의 main 본문](../../scripts/fact-extract-worker.js#L190-L313)을 가져와 잠금, 데이터베이스 열기와 로깅을 대체한다. 임시 폴더에 사용자 문답 2건과 마지막 제외 메시지가 담긴 파일을 만들고 실제 선행 색인 함수에 전달한다. 같은 파일과 세션 ID를 쓰면서 기존에 색인된 행의 수만 0개와 2개로 바꾼다. 실제 호스트의 이벤트 처리나 네트워크 호출을 시험하지 않았다.

## 실행 순서

기준 커밋과 빌드 일치를 먼저 확인한다. 실험에서는 메모리 DB만 연다. 제외 실험에 쓰는 임시 파일은 해당 블록을 벗어날 때 정리된다. 다른 버전이나 신뢰하지 않는 체크아웃에서 아래 코드를 실행하지 않는다.

```sh
git rev-parse HEAD
node scripts/check-dist-fresh.mjs
sed -n '/^```js$/,/^```$/p' docs/architecture-review-20261214/reproduction.md | sed '1d;$d' | node --experimental-test-module-mocks --input-type=module
```

## 실행 관찰값

표준 출력 10줄이다. 표준 오류의 시험 모듈 경고, 판독 경고와 색인 진단 메시지는 제외했다. 동일 거리에 있는 후보의 표시 순서는 환경에 따라 다를 수 있다.

```text
scope {"first":["g","a"],"scoped":[],"promptHasB":true,"returned":["b"]}
recall {"automatic":[],"direct":["a"],"explicitTool":true}
evolution {"merged":true,"first":"📌 관련 과거 결정:\n- [decision] The project uses Node 20. (2026-01-01)","sameSession":"","newSession":"📌 관련 과거 결정:\n- [decision] The project uses Node 22. (2026-01-01)","tagged":["The project uses Node 22."],"row":{"consolidated_count":7,"created_at":"2026-01-01","content_at":"2026-09-01"}}
tag ["t1","t2"]
restore [3,5,3,1]
extract {"response":"[]","result":{"extracted":0,"saved":0},"marker":{"extracted":0,"saved":0,"dropped_batches":0,"seen_exchanges":2},"before":1,"second":"no_new_exchanges","extraCalls":0}
extract {"response":"broken","result":{"extracted":0,"saved":0},"marker":{"extracted":0,"saved":0,"dropped_batches":0,"seen_exchanges":2},"before":1,"second":"no_new_exchanges","extraCalls":0}
extract {"response":"{\"a\":[],\"b\":[]}","result":{"extracted":0,"saved":0},"marker":{"extracted":0,"saved":0,"dropped_batches":0,"seen_exchanges":2},"before":1,"second":"no_new_exchanges","extraCalls":0}
clock {"graph":{"judged":1,"created":1,"reverseExisting":0,"siblingSupersedes":0,"reverseSupersedes":0},"graphOrder":[{"source_fact_id":"september","target_fact_id":"march"}],"beforeMerge":[["september",""],["march",""]],"verdictPrompt":"Existing fact: \"Use pnpm for this repository.\"\nNew fact: \"Use npm for this repository.\"","contradictions":1,"kept":[{"id":"march"}],"revision":[{"fact_id":"september","source_exchange_id":null}]}
late-exclusion [{"priorRows":0,"preindex":"excluded_marker","calls":0,"sentToFakeModel":false,"sentMarker":false},{"priorRows":2,"preindex":"excluded_marker","calls":1,"sentToFakeModel":true,"sentMarker":false}]
```

## 기존 시험의 범위

다음 17개 파일에서 307건이 통과했다. `inject-select.test.ts`의 과거 비공개 보고서가 필요한 1건은 미실행이다. 저장소 전체 시험을 이번에 다시 실행했다는 뜻은 아니다.

```sh
node_modules/.bin/vitest run --no-cache --maxWorkers=3 --minWorkers=1 \
  test/avatar-responder.test.ts test/ontology-classifier.test.ts test/facts-tool.test.ts \
  test/inject-select.test.ts test/dedupe-exact-facts.test.ts test/consolidate-content-order.test.ts \
  test/consolidate-apply.test.ts test/sync-incremental.test.ts test/extraction-repeat-session-end.test.ts \
  test/extraction-session-retry.test.ts test/fact-extract-worker-execution.test.ts test/llm.test.ts \
  test/server-scope-guard.test.ts test/shared-server-scope.test.ts test/sync-import-skips.test.ts \
  test/verify-repair-safety.test.ts test/archive-publish.test.ts
```

## 합성 실험 원문

```js
// Run from the Memory Bank checkout. No live DB or model call.
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import Database from 'better-sqlite3';
import * as vec from 'sqlite-vec';
import { EMBEDDING_VERSION } from './dist/embedding-version.js';
import { parseJsonResponse } from './dist/llm.js?parse-only';

const q = Array(384).fill(0);
q[0] = 1;
const current = '/fixture/project-a', other = '/fixture/project-b';
let db, ledger, prompt, answer, calls;
const fixture = readFileSync('test/avatar-responder.test.ts', 'utf8').split('db.exec(\u0060')[1].split('\u0060);')[0];
function start() {
  db = new Database(':memory:');
  vec.load(db);
  db.exec(fixture);
  db.exec(`ALTER TABLE facts ADD COLUMN tags TEXT;
    ALTER TABLE facts ADD COLUMN consolidation_attempts INTEGER DEFAULT 0;
    ALTER TABLE facts ADD COLUMN coding_agent TEXT;
    CREATE TABLE exchanges(id TEXT PRIMARY KEY, session_id TEXT, timestamp TEXT, user_message TEXT,
      assistant_message TEXT, project TEXT, is_sidechain INTEGER DEFAULT 0, coding_agent TEXT, archive_path TEXT, line_start INT, line_end INT);
    CREATE TABLE extraction_log(session_id TEXT PRIMARY KEY,processed_at TEXT NOT NULL, extracted INTEGER DEFAULT 0,
      saved INTEGER DEFAULT 0,dropped_batches INTEGER DEFAULT 0,claim_owner TEXT,seen_exchanges INTEGER);
    CREATE TABLE fact_revisions(id TEXT PRIMARY KEY, fact_id TEXT, previous_fact TEXT, new_fact TEXT,
      reason TEXT,source_exchange_id TEXT,created_at TEXT);`);
  ledger = new Set();
  calls = 0;
  answer = '[]';
  prompt = '';
}
function put(id, sentence, project, delta = 0, count = 1, day = '2026-01-01') {
  const vector = q.slice();
  vector[1] = delta;
  const blob = Buffer.from(Float32Array.from(vector).buffer);
  db.prepare(`INSERT INTO facts(id,fact,scope_type,scope_project,category,embedding_version,
    consolidated_count,embedding,created_at,updated_at,source_exchange_ids)
    VALUES (?,?,?,?,'decision',?,?,?,?,?,?)`).run(id, sentence, project ? 'project' : 'global', project,
    EMBEDDING_VERSION, count, blob, day, day, JSON.stringify(['ex-' + id]));
  db.prepare('INSERT INTO vec_facts (id,embedding) VALUES (?,?)').run(id, blob);
}
function conversation() {
  for (const id of ['one','two']) db.prepare(`INSERT INTO exchanges
    (id,session_id,project,timestamp,user_message,assistant_message) VALUES (?,?,?,?,?,?)`)
    .run(id, 'fixture', current, '2026-01-01T00:00:00Z',
    'Use the latest stable runtime for the product. Please record the project decision.',
    'The project will use the stable release of the runtime and test all dependencies.');
}
function show(key, value) { console.log(key, JSON.stringify(value)); }
function ids(rows) { return rows.map(function(r) { return r.fact.id; }); }
mock.module('./dist/llm.js', {exports:{
  callHaiku: async function(_system, body) { calls++; prompt = body; return answer; }, parseJsonResponse
}});
mock.module('./dist/embeddings.js', {exports:{EMBEDDING_VERSION,
  initEmbeddings:async function(){}, generateEmbedding:async function(){return q},queryBaseline:async function(){return 0}
}});

mock.module('./dist/search.js', {exports:{getSearchDb:function(){return db}}});
mock.module('./dist/inject-ledger.js', {exports:{loadLedger:function(){return ledger}}});
mock.module('./dist/inject-log.js', {exports:{appendInjectLog:function(){},pluginVersion:function(){return 'fixture'},shortId:String,sessionKey:String}});
mock.module('./dist/repeat-detector.js', {exports:{detectRepeat:async function(){return []},formatRepeatContext:function(){return ''}}});
const F = await import('./dist/fact-db.js');
const { getRelatedFacts } = await import('./dist/ontology-db.js');
const { askAvatar } = await import('./dist/avatar-responder.js');
const { computeInjectResult } = await import('./dist/inject-core.js');
const { selectInjectFacts } = await import('./dist/inject-select.js');
const { applyConsolidationResult } = await import('./dist/consolidator.js');
const { runFactExtraction } = await import('./dist/fact-extractor.js');
const { findExactDuplicateGroups, applyExactDedupe, restoreExactDedupe } = await import('./dist/dedupe-exact-facts.js');
const { formatFactSearch } = await import('./dist/facts-tool.js');

start();
put('a','Project A decision',current);
put('g','Shared setting',null);
put('b','Only project B uses this setting',other);
db.exec("INSERT INTO ontology_relations(id,source_fact_id,relation_type,target_fact_id) VALUES ('r','g','SUPPORTS','b')");
answer = '{"answer":"test","confidence":0.8,"cited_fact_ids":["g"]}';
const out = await askAvatar(db,'What is the current setting?',current);
show('scope', {first:ids(F.searchSimilarFacts(db,q,current,10,.6)),scoped:ids(getRelatedFacts(db,'g',1,.6,.2,current)),
  promptHasB:prompt.includes('Only project B'), returned:ids(out.relatedDecisions)});
db.close();

start();
for(let i=0;i<60;i++) put('b'+i,'Decision in B '+i, other, .001*i);
put('a','The only project A decision', current, .07);
show('recall',{automatic:ids(selectInjectFacts(db,q,0,current).gated),
  direct:ids(F.searchFactsFiltered(db,q,{project:current,limit:5,threshold:0}).results),
  explicitTool:formatFactSearch(db,q,{query:'demo',project:current,limit:5}).includes('only project A')});
db.close();

start();
put('a','The project uses Node 20.',current,0,4,'2026-01-01');
F.addFactTags(db,'a',['verified']);
async function inject() {
  const result=await computeInjectResult('Which Node runtime is used for this repository?',current,'daemon','demo-session');
  if(result.failed) throw Error('injection failed');
  for (const k of result.ledgerKeys) ledger.add(k);
  return result.context.trim();
}
const first = await inject();
put('b','The project uses Node 22.',current,0,3,'2026-09-01');
const merged = applyConsolidationResult(db,F.getActiveFact(db,'a'),F.getActiveFact(db,'b'),
  {relation:'EVOLUTION',merged_fact:'The project uses Node 22.',reason:'runtime update'},{embedding:q});
const sameSession = await inject();
ledger.clear();
show('evolution', {merged,first,sameSession,newSession:await inject(),
  tagged:F.findFactsByTags(db,['verified']).map(function(f){return f.fact}),
  row:db.prepare("SELECT consolidated_count,created_at,content_at FROM facts WHERE id='a'").get()});
db.close();

start();
put('t1','One policy is tagged.',current);
put('t2','Another policy is tagged.',current);
F.addFactTags(db,'t1',['release_ok']);
F.addFactTags(db,'t2',['release-ok']);
show('tag', F.findFactsByTags(db,['release_ok']).map(function(f){return f.id}).sort());
db.close();

start();
put('s','Retain the same statement.',current,0,3,'2026-01-01');
put('t','Retain the same statement.',current,0,2,'2026-02-01');
function count(){return db.prepare("SELECT consolidated_count FROM facts WHERE id='s'").pluck().get()}
const sequence = [count()];
const batch=applyExactDedupe(db,findExactDuplicateGroups(db),{counts:'sum'});
sequence.push(count());
for(let n=0;n<2;n++){restoreExactDedupe(db,batch.backupTable);sequence.push(count())}
show('restore',sequence);
db.close();

for (const response of ['[]','broken','{"a":[],"b":[]}']) {
  start();
  conversation();
  answer=response;
  const result=await runFactExtraction(db,'fixture',current,'claude-code');
  const marker=db.prepare('SELECT extracted,saved,dropped_batches,seen_exchanges FROM extraction_log').get();
  db.prepare("UPDATE exchanges SET id='revised',assistant_message='The final decision has been revised.' WHERE id='two'").run();
  const before=calls;
  const next=await runFactExtraction(db,'fixture',current,'claude-code');
  show('extract',{response,result,marker,before,second:next.skipped,extraCalls:calls-before});
  db.close();
}

start();
put('march','Use npm for this repository.',current,0,1,'2026-10-01T00:00:00Z');
put('september','Use pnpm for this repository.',current,0,1,'2026-09-01T00:00:00Z');
db.exec("INSERT INTO exchanges(id,timestamp) VALUES ('ex-march','2026-03-01T00:00:00Z'),('ex-september','2026-09-01T00:00:00Z')");
answer='{"has_relation":true,"relation_type":"SUPERSEDES","reasoning":"test"}';
const {detectRelations}=await import('./dist/ontology-classifier.js');
const {consolidateAllPending}=await import('./dist/consolidator.js');
const graph = await detectRelations(db,F.getActiveFact(db,'march'));
const graphOrder = db.prepare('SELECT source_fact_id,target_fact_id FROM ontology_relations').all();
const beforeMerge = selectInjectFacts(db,q,0,current).lines.map(function(v){return [v.fact.id,v.note]});
answer='{"relation":"CONTRADICTION","merged_fact":"","reason":"fixed branch for test"}';
const result = await consolidateAllPending(db,null,{now:new Date('2026-12-01')});
show('clock',{graph,graphOrder,beforeMerge,verdictPrompt:prompt,contradictions:result.contradictions,
  kept:db.prepare('SELECT id FROM facts WHERE is_active=1').all(),
  revision:db.prepare('SELECT fact_id,source_exchange_id FROM fact_revisions').all()});
db.close();

// Seed two prior rows only in the second case, then read the same marked transcript.
import { mkdtempDisposableSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { preindexSession, INDEX_EXCLUSION_MARKERS } = await import('./dist/session-preindex.js');
const sid='10101010-aaaa-4bbb-8ccc-dddddddddddd';
const worker = readFileSync('scripts/fact-extract-worker.js','utf8');
const workerMain = worker.slice(worker.indexOf('async function main()'),worker.indexOf('main().catch('));
{
  using temp = mkdtempDisposableSync(join(tmpdir(),'mb-review-'));
  process.env.TEST_PROJECTS_DIR = join(temp.path,'projects');
  process.env.MEMORY_BANK_CONFIG_DIR = join(temp.path,'config');
  process.env.TEST_ARCHIVE_DIR = join(temp.path,'archive');
  process.env.TEST_DB_PATH = join(temp.path,'test.db');
  process.env.CONVERSATION_SEARCH_EXCLUDE_PROJECTS = 'unrelated';
  const dir = join(process.env.TEST_PROJECTS_DIR,'-fixture-project-a');
  mkdirSync(dir,{recursive:true});
  const path = join(dir,sid+'.jsonl');
  start();
  conversation();
  const events=[];
  function add(role,content) {
    events.push(JSON.stringify({sessionId:sid,cwd:current,type:role,uuid:'event-'+events.length,
      timestamp:new Date(Date.UTC(2026,0,1,0,0,events.length)).toISOString(),message:{role,content}}));
  }
  for (const row of db.prepare('SELECT * FROM exchanges').all()) {
    add('user',row.user_message);
    add('assistant',row.assistant_message);
  }
  add('user',INDEX_EXCLUSION_MARKERS[0]);
  writeFileSync(path,events.join('\n')+'\n');
  db.close();
  const outcomes=[];
  for (const seeded of [false,true]) {
    start();
    if (seeded) {
      conversation();
      db.prepare('UPDATE exchanges SET session_id=?').run(sid);
    }
    const log=[];
    await runInNewContext(workerMain+'\nmain()',{
      process:{env:{SESSION_ID:sid,CWD:current},on:function(){}},
      log:function(s){log.push(s)}, acquireSessionLock:function(){return {held:false,release:function(){}}},
      preindexSession, openDatabase:async function(){return {db}}, runFactExtraction
    });
    if (!log.some(s=>s.includes('status=excluded_marker'))) throw Error(JSON.stringify(log));
    outcomes.push({priorRows:seeded?2:0,preindex:'excluded_marker',calls,
      sentToFakeModel:prompt.includes('stable runtime'),sentMarker:prompt.includes(INDEX_EXCLUSION_MARKERS[0])});
    if (db.open) db.close();
  }
  show('late-exclusion',outcomes);
}
```
