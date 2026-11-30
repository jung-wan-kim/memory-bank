# Memory Bank 공용 서버 기동 잠금 PID 재사용 가드 및 다중 에이전트 동기화 완결 계획 (2026-11-30)

P3_SNAPSHOT: /tmp/mb-p3-snap-20261130.json

## Spec (목표/제약/용어)

- **목표**: 로컬 `memory-bank` 공용 서버 기동 잠금(`.lock`)의 무관 프로세스 PID 재사용으로 인한 46초 연결 지연을 제거하고, 다중 코딩 에이전트(`getAgentSources`) 세션 트랜스크립트 인덱싱·프리인덱스·동기화 경로를 테스트와 함께 완결한다.
- **제약**: 기존 숫자형 `.lock` 파일 하위 호환성 유지; `ps` 조회 실패·비지원 환경에서는 보수적으로 살아 있는 잠금으로 취급(오판 삭제 금지); `src/` 수정 후 `npm run build` 로 `dist/` 및 번들 스탬프 최신화 필수; 커밋 메시지에 AI 금지 토큰 미사용.
- **용어**:
  - **기동 잠금(start lock)**: 중계(`relay`)가 공용 서버를 띄우는 동안 다른 중계의 중복 기동을 막는 `<stem>.lock` 파일.
  - **에이전트 소스(`AgentSource`)**: `claude-code` 외 추가 설정된 코딩 에이전트의 세션 `.jsonl` 루트 디렉터리.

## Plan Summary

**Scope:** 2 tasks across 6 files — complexity LOW

**Key Deliverables:**
1. `src/shared-identity.ts` (`startLockHolder`) 무관 프로세스 PID 재사용 감지 및 `test/shared-identity.test.ts` 회귀 테스트
2. `src/indexer.ts` · `src/session-preindex.ts` · `src/sync-cli.ts` 다중 에이전트 소스 트랜스크립트 처리 및 `test/session-preindex.test.ts` 다중 에이전트 회귀 테스트

**Acceptance Criteria:**
- `AC-001`: 살아 있는 비-Node 프로세스(예: `/bin/sleep`)의 PID 가 적힌 기동 잠금 파일이 1초 경과 후 `alive: false, orphan: true` 로 판정되어 즉시 회수 가능해지고, 살아 있는 Node 프로세스(`process.pid`) 잠금은 계속 보존된다.
  - `verify:` `npx vitest run test/shared-identity.test.ts` (exit 0)
  - `evidence:` `src/shared-identity.ts`, `test/shared-identity.test.ts`
- `AC-002`: `MEMORY_BANK_AGENT_SOURCES` 에 등록된 보조 에이전트 루트의 세션 `.jsonl` 파일을 `findSessionTranscript` 와 `indexSession` 이 정상 탐색·인덱싱하며 `npm run build && npm test` 전체가 통과한다.
  - `verify:` `npm run build && npm test` (exit 0)
  - `evidence:` `src/session-preindex.ts`, `src/indexer.ts`, `src/sync-cli.ts`

## Program Design

- **`src/shared-identity.ts`**:
  - `isRelayCandidateProcess(pid: number): boolean` 추가 (`pid === process.pid` 즉시 `true`; `spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 1_500 })` 결과가 `status === 0` 이고 비어 있지 않을 때만 `/\bnode\b|mcp-server|relay/i` 매치 여부 확인, 그 외는 `true`).
  - 파울러 냄새 점검: 단일 책임 순수 판별 함수 추출로 `Long Function` 및 `Duplicated Code` 없음.

**Steps:**
1. `qa-inventory-gen.sh` 및 `docs/qa-test-plan.md` 갱신, `P3_SNAPSHOT` 기록
2. `src/shared-identity.ts` 및 테스트(`test/shared-identity.test.ts`, 다중 에이전트 프리인덱스 테스트) 구현 → `npm run build`
3. 파울러 『리팩토링』 구조 코드 리뷰 → Phase 4 QA 레벨1~3 → `origin/main` 반영

**Risks / Stop rules:**
- `relay` 번들의 외부 모듈 허용 목록(`fs`, `os`, `path`, `net`, `url`, `crypto`, `child_process`) 외 모듈은 import 하지 않는다(`test/shared-server-e2e.test.ts` 검증).

**Open Questions:**
- [ ] 프롬프트 주입 소켓을 `(색인 폴더, 버전)` 단일 소켓에서 서버 설정 identity 별 라우팅으로 분리할지 — graduation: 세션별 상이한 임베딩 모델을 동시에 쓰는 실제 사례 발생 시 프로토콜 개정 티켓 전환
