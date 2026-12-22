---
name: qa-strategy
description: Memory Bank 프로젝트 QA 전략 및 테스트 가이드
---

# QA Strategy — Memory Bank

시험은 "무엇이 늘 그래야 하는가"를 적고 그것을 깨 보려 한다. 장면 하나만 보는 시험은 경우가 정말 하나일 때만 쓴다. 자세한 규칙은 `CLAUDE.md` 의 Testing Patterns 에 있다.

## 실행 명령

```bash
npm run build                                  # TypeScript 컴파일 + esbuild 번들
npm test                                       # dist/ 가 지금 소스의 빌드인지 확인한 뒤 전체 시험
npx vitest run test/search.test.ts             # 파일 하나 (dist/ 확인 없음)
PROPERTY_SEED=7 npx vitest run test/search.test.ts   # 다른 무작위 입력으로
node scripts/mutants.mjs search --only <이름>   # 고친 버그를 되살려 그 시험이 실패하는지 확인
```

- 시험이 띄우는 프로그램은 `dist/` 를 쓴다. 소스를 고쳤으면 먼저 빌드한다.
- 제한 시간은 시험 하나에 120초다. 다른 프로그램이 CPU 를 다 쓰면 10초 걸리던 시험이 40초 걸린다.

## 어디에 무엇이 있나

| 고친 곳 | 시험 |
|---|---|
| 대화 검색, 구간 색인, 질의 계획 | `test/search.test.ts`, `test/search-output.test.ts`, `test/passages.test.ts`, `test/plans.test.ts` |
| 보관과 색인 | `test/archive.test.ts`, `test/sync.test.ts`, `test/live-index.test.ts`, `test/exchange-store.test.ts` |
| 사실, 추출, 통합, 분류 | `test/facts.test.ts`, `test/extraction.test.ts`, `test/extract-workers.test.ts`, `test/consolidate-*.test.ts`, `test/ontology.test.ts` |
| 기기 사이 내보내기와 가져오기 | `test/sync-exchange.test.ts` |
| 프롬프트에 붙는 블록 | `test/inject-*.test.ts` |
| MCP 도구, 공용 서버, 실행기 | `test/mcp-tools.test.ts`, `test/shared-server*.test.ts`, `test/wrapper.test.ts` |
| 세션 시작과 정비 명령 | `test/session-start.test.ts`, `test/maintenance-cli.test.ts`, `test/repair.test.ts` |
| 대시보드 | `test/ui.test.ts`, `test/ui-pages.test.ts`, `test/ui-index.test.ts` |
| 실제 임베딩 모델로 처음부터 끝까지 | `test/index-journey.test.ts` |
| 설정, 매니페스트, 소스의 규칙 | `test/release.test.ts`, `test/paths.test.ts`, `test/source-rules.test.ts` |

공통 도구는 `test/kit/` 에 있다: 무작위 입력 `forAll`, 모든 경우 `everyOf`·`everyList`, 프로세스가 섞이는 모든 순서 `explore`, 모든 값의 증명 `proves`, 임시 홈 `machine()`, 모델 대역 `llm.ts`·`embeddings.ts`.

## 버그를 고칠 때

1. 그 버그가 깨는 성질을 시험으로 적고 고치기 전 코드에서 실패하는지 본다.
2. 고친 뒤 `test/mutants/<영역>.json` 에 버그를 되살리는 변경을 넣고 `scripts/mutants.mjs` 로 확인한다.
3. 어느 시험이 어느 버그와 조건을 막는지는 `docs/verification/` 에 있다.

## 커밋 전

`npm run build`, `npx tsc --noEmit`, `npm test` 가 통과해야 한다. `dist/` 는 소스와 함께 커밋한다. 릴리스에서는 `docs/qa-test-plan.md` 의 사례를 모두 돌린다.

## 알려진 제약

- `better-sqlite3` 는 Node 버전과 맞아야 한다. 맞지 않으면 `npm rebuild better-sqlite3` 를 돌린다.
- sqlite-vec 가상 표는 INSERT OR REPLACE 를 받지 않는다. 지우고 넣는다.
