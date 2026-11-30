# QA Test Plan — 공용 서버 기동 잠금 PID 재사용 가드 및 다중 에이전트 동기화 완결 (2026-11-30, /team)

범위: `docs/plans/2026-11-30-shared-lock-and-multi-agent-sync.md` (AC-001~AC-002).
대상: `src/shared-identity.ts` · `src/indexer.ts` · `src/session-preindex.ts` · `src/sync-cli.ts` · `test/shared-identity.test.ts` · `test/session-preindex.test.ts`.
실행 표면: 로컬 Node.js MCP 서버·중계·동기화 CLI(헤드리스, 웹 UI 변경 없음).
이전 plan(1.9.0 공용 MCP 서버)은 git 이력(`fed0209`)에 있다.

## 수용 기준 매핑 (AC Coverage)

- AC-001: 살아 있는 비-Node 무관 프로세스(예: `/bin/sleep`)가 물려받은 PID 가 적힌 기동 잠금 파일은 1초 경과 후 `alive: false, orphan: true` 로 판정되어 회수되고, 살아 있는 Node 프로세스(`process.pid`) 잠금은 보존된다 → TC-LOCK-001, TC-NEG-001
- AC-002: `MEMORY_BANK_AGENT_SOURCES` 에 등록된 보조 코딩 에이전트 루트의 세션 `.jsonl` 을 `findSessionTranscript` 와 `indexSession` 이 탐색·인덱싱하며 전체 빌드·테스트 및 잔존 프로세스 0 검증이 통과한다 → TC-AGENT-001, TC-E2E-001

## 레벨1 시나리오 (TC-*)

### LOCK: 기동 잠금 PID 재사용 판별

#### TC-LOCK-001: 비-Node 프로세스로 재사용된 PID 잠금의 고아 판정 및 회수
**심각도**: CRITICAL
- Given: `/bin/sleep 30` 자식 프로세스를 띄워 살아 있는 비-Node PID 확보 후 `.lock` 파일에 기록(생성 시각 5초 전)
- When: `startLockHolder(lockPath)` 및 `removeOrphanStartLock(lockPath)` 호출
- Then: `startLockHolder` 가 `{ alive: false, orphan: true }` 를 반환하고 `removeOrphanStartLock` 가 잠금 파일을 제거하여 46초 대기를 일으키지 않는다. 반면 `String(process.pid)`(살아 있는 Node 프로세스) 잠금은 `{ alive: true, orphan: false }` 로 유지된다
- verify: `npx vitest run test/shared-identity.test.ts -t "reused"` / evidence: `test/shared-identity.test.ts`

### AGENT: 다중 코딩 에이전트 소스

#### TC-AGENT-001: 보조 에이전트 루트 세션 트랜스크립트 탐색 및 인덱싱
**심각도**: HIGH
- Given: 기본 `claude-code` 폴더에는 없고 `MEMORY_BANK_AGENT_SOURCES` 로 추가된 보조 에이전트(`codex`) 폴더에만 존재하는 세션 `.jsonl`
- When: `findSessionTranscript(sessionId)` 및 `preindexSession(sessionId)` 호출
- Then: 보조 에이전트 폴더의 `.jsonl` 경로를 정확히 반환하고 정상 프리인덱싱된다
- verify: `npx vitest run test/session-preindex.test.ts` / evidence: `test/session-preindex.test.ts`

### NEG: 음성 검증

#### TC-NEG-001: 막 생성된(1초 미만) 잠금 및 잘못된 PID 문자열 안전 처리
**심각도**: HIGH
- Given: 생성 직후(`ageMs = 0`) 비-Node 또는 죽은 PID 잠금 파일과 비정수 문자열(`""`, `"not-a-pid"`, `"0"`, `"1"`) 잠금 파일
- When: `startLockHolder` 및 `removeOrphanStartLock` 호출
- Then: 1초 미만 잠금은 아직 PID 기록 중일 수 있으므로 `orphan: false`(제거 안 함), 1초 경과 비정수 잠금은 `orphan: true` 로 처리된다
- verify: `npx vitest run test/shared-identity.test.ts` / evidence: `test/shared-identity.test.ts`

### E2E: 공용 서버 중계 종단 검증

#### TC-E2E-001: 빌드·번들 무결성 및 8개 동시 중계 세션 공용 서버 연결 완주
**심각도**: CRITICAL
- **여정 단계**:
  1. `npm run build` 로 `dist/` 및 `dist/mcp-server.js` 번들·스탬프 생성
  2. 비-Node 프로세스 PID 가 적힌 낡은 `.lock` 이 있는 상태에서 중계 세션 연결 → 45초 지연 없이 즉시 새 공용 서버 기동 및 `initialize`·`tools/list` 응답 확인
  3. 8개 동시 세션 연결 및 전체 `npm test` 통과 확인
- **기대 결과**: 지연 없이 공용 서버 1개 연결 완주, `relay` 번들 외부 의존성 0건 유지, 스위트 종료 후 잔존 프로세스 0
- 증거: `.qa-artifacts/mb-test.log`

## 시나리오 요약

| 카테고리 | CRITICAL | HIGH | MEDIUM | 합계 |
|---|---|---|---|---|
| LOCK | 1 | 0 | 0 | 1 |
| AGENT | 0 | 1 | 0 | 1 |
| NEG | 0 | 1 | 0 | 1 |
| E2E | 1 | 0 | 0 | 1 |
| 합계 | 2 | 2 | 0 | 4 |

검증 레벨 사다리: 레벨2 H-* 2건 · 레벨3 A-* 2건 (게이트 비계수)

## 레벨2 휴리스틱 체크리스트 (H-*)

#### H-001: ps 로캘 독립성 및 타임아웃 상한
- 등급: MEDIUM
- 확인: 한국어 로캘 환경에서도 `LC_ALL=C` 와 1,500ms 타임아웃으로 `ps` 호출이 블로킹 없이 동작하는지 확인

#### H-002: 존재하지 않는 보조 에이전트 디렉터리 무오류 건너뛰기
- 등급: MEDIUM
- 확인: `MEMORY_BANK_AGENT_SOURCES` 에 디스크에 없는 경로가 포함되어도 `findSessionTranscript`·`indexSession`·`syncConversations` 가 `ENOENT` 크래시 없이 다음 소스로 넘어가는지 확인

## 레벨3 적대 시나리오 (A-*)

#### A-001: ps 조회 실패·빈 출력 시 보수적 유지(오판 잠금 탈취 방지)
- 등급: CRITICAL
- 확인: `ps` 명령이 비정상 종료되거나 빈 문자열을 반환할 때 살아 있는 다른 중계 프로세스의 잠금을 잘못 깨지 않도록 보수적으로 `alive: true` 를 유지하는지 확인

#### A-002: relay 번들 허용 외 모듈 유입 차단
- 등급: HIGH
- 확인: `shared-identity.ts` 수정 후 `relay` 번들에 `better-sqlite3`·`@xenova/transformers`·비허용 외부 패키지가 유입되지 않음을 `test/shared-server-e2e.test.ts` 로 검증
