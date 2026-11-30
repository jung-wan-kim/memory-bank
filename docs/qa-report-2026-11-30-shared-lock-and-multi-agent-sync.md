# QA 보고 — 2026-11-30 공용 서버 기동 잠금 PID 재사용 가드 및 다중 에이전트 색인 완결 (`memory-bank`)

계획 `docs/plans/2026-11-30-shared-lock-and-multi-agent-sync.md` · 시나리오 `docs/qa-test-plan.md` · 커밋 `a55e9b9` → `9e0a8cf` → `ed2dda9`(`origin/main`).

## 결과 요약

| 구분 | 항목 | 변경 전 (`fed0209`) | 변경 후 (`ed2dda9`) | 증거 |
|---|---|---|---|---|
| L1 (`AC-001`) | 공용 서버 기동 잠금(`.lock`) PID 재사용 | 죽은 중계의 PID 를 비-Node 프로세스(`/bin/sleep`, Finder 등)가 물려받으면 `isAlive` 가 참이라 46초 대기(> MCP 30초 타임아웃) | 고정 환경(`LC_ALL=C`, 1.5s 상한) `ps -o command=` 로 프로세스 명령줄을 대조해 비-Node 재사용 PID 잠금을 1초 경과 즉시 고아로 회수(`ps` 실패 시 보수적 유지) | `src/shared-identity.ts`, `test/shared-identity.test.ts` |
| L2 (`AC-002`) | 다중 코딩 에이전트 세션 탐색·색인 | `findSessionTranscript`·`indexSession`·`sync-cli` 가 기본 `~/.claude/projects` 위주 동작 | `getAgentSources()`(`MEMORY_BANK_AGENT_SOURCES`) 전 루트 순회 + `ENOENT` 무오류 건너뛰기 + `Source: <dir> (<name>)` 로그 호환 유지 | `src/session-preindex.ts`, `src/indexer.ts`, `src/sync-cli.ts`, `test/session-preindex.test.ts` |
| Node 26 호환 | 잘린 `.zst` 스트림 오류 메시지 | Node 26 `createZstdDecompress()` 가 프레임 말단에서 원시 `unexpected end of file` 을 먼저 던져 `incompleteZstdError` 진단 누락(14건 실패) | 절단 프레임 꼬리(`isCutTail`) 디코더 EOF 를 잡아 부분 복호화 청크 전달 뒤 `incompleteZstdError` 로 일관 보고(`fs` 시스템콜 오류는 그대로 전파) | `src/archive-io.ts`, `test/archive-io.test.ts`, `test/truncated-archive.test.ts` |

## 검증 레벨 사다리

| 레벨 | 판정 | 근거 |
|---|---|---|
| 1 기능 | PASS (148.8 s) | `npm run build` rc 0 · `check-dist-fresh` 통과(189개 컴파일 파일 + 번들 스탬프 일치) · `vitest` 187파일 통과(`2,300 passed · 26 skipped · 0 failed`) · `shared-server-e2e` 8개 동시 중계 세션 연결 완주 |
| 2 휴리스틱 | PASS (1.2 s) | `H-001` `LC_ALL=C` 고정 환경 및 1,500ms 타임아웃 · `H-002` 미존재 에이전트 루트(`ENOENT`) 무오류 건너뛰기 |
| 3 적대 | PASS (1.5 s) | `A-001` `ps` 실패·빈 출력 시 보수적 `alive: true` 유지(오판 잠금 탈취 차단) · `A-002` `relay` 번들(`dist/mcp-server.js`) 허용 외 외부 패키지 유입 0건 · 하드 계약 `29/29` |
| 4 운영 | N/A | 플러그인 마켓플레이스 릴리스 태그 발행은 이번 작업 범위 제외 |
