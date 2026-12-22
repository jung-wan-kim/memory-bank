import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedCount } from '../dist/cli-args.js';
import { HttpError, isSame } from './access.mjs';

/**
 * Hue OS: a chat that answers questions as the user would judge, from the "personal mirror" in ~/.codex. It does nothing
 * and knows nothing of this machine: a request for work, for the state of things or for secrets gets a fixed answer, and
 * no model hears of it. (Its older name, Replacement OS, is the one its settings and its files bear.)
 */

const MINUTE_MS = 60_000;
/** Wrong passwords before the next attempt is refused: of one address, and of all, for behind a tunnel a caller types any address. */
const LIMITS = [{ max: 5, within: MINUTE_MS, isCounted: (wrong, ip) => wrong.ip === ip }, { max: 30, within: 10 * MINUTE_MS, isCounted: () => true }];
const SESSION_S = 86_400;

/** Who may chat, and how much. All of it is forgotten when the server ends. */
export class Access {
  #sessions = new Map();
  #wrong = [];
  #asked = { day: '', by: new Map() };

  constructor(password, perDay, now = Date.now) {
    Object.assign(this, { password, perDay, now });
  }

  /** The seconds until an attempt is heard again. The right password waits as well, or guessing would not be slowed down. */
  #wait(ip) {
    this.#wrong = this.#wrong.filter(({ at }) => this.now() - at < 10 * MINUTE_MS);
    const waits = LIMITS.map(({ max, within, isCounted }) => {
      const counted = this.#wrong.filter((wrong) => isCounted(wrong, ip) && this.now() - wrong.at < within);
      return counted.length < max ? 0 : counted.at(-max).at + within - this.now();
    });
    return Math.ceil(Math.max(...waits) / 1000);
  }

  /** The key of a new session, or null for a wrong password. There is no password of our own: without one nobody gets in. */
  login(ip, password) {
    if (!this.password) throw new HttpError(503, { ok: false, error: 'access_password_not_configured' });
    const retryAfterSec = this.#wait(ip);
    if (retryAfterSec > 0) throw new HttpError(429, { ok: false, error: 'too_many_attempts', retryAfterSec }, { 'Retry-After': String(retryAfterSec) });
    if (!isSame(password, this.password)) {
      this.#wrong.push({ ip, at: this.now() });
      return null;
    }
    const key = crypto.randomBytes(24).toString('hex');
    this.#sessions.set(key, this.now() + SESSION_S * 1000);
    return key;
  }

  isIn(key) {
    return this.now() < (this.#sessions.get(key) ?? 0);
  }

  quota(ip) {
    const date = new Date(this.now());
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    if (day !== this.#asked.day) this.#asked = { day, by: new Map() };
    const used = this.#asked.by.get(ip) ?? 0;
    return { limit: this.perDay, used, remaining: Math.max(0, this.perDay - used), day };
  }

  /** Counts one question. */
  ask(ip) {
    const quota = this.quota(ip);
    if (quota.remaining === 0) throw new HttpError(429, { error: `오늘 대화 한도 ${quota.limit}회를 모두 사용했습니다. 00:00에 초기화됩니다.`, quota });
    this.#asked.by.set(ip, quota.used + 1);
    return this.quota(ip);
  }
}

export const COOKIE = 'replacement_os_session';
export const cookieFor = (key) => `${COOKIE}=${key}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_S}`;

const PAGES = { login: new URL('hue-os-login.html', import.meta.url), chat: new URL('hue-os.html', import.meta.url) };
/** The chat, or the page that asks for the password: which can say that there is none, and enters four digits by itself. */
export function pageFor(access, key) {
  if (access.isIn(key)) return fs.readFileSync(PAGES.chat, 'utf8');
  const kind = !access.password ? 'off' : /^\d{4}$/.test(access.password) ? 'pin' : 'password';
  return fs.readFileSync(PAGES.login, 'utf8').replace('data-login=""', `data-login="${kind}"`);
}

// ---- The personal mirror

const textOf = (...file) => { try { return fs.readFileSync(path.join(...file), 'utf8'); } catch { return ''; } };
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const rowsOf = (count, ...file) => textOf(...file).trim().split('\n').slice(-count).map(parsed).filter(Boolean);

const FALSE_CLAIMS = ['완전히 같은 의식이다', '보장된 동일 판단', 'literal consciousness transfer', 'perfect identity replication'];
/** What the prompts of the user tell about how they talk. */
const SIGNALS = {
  workflow_command_native: /\$goal|\$[a-zA-Z가-힣_-]+/,
  imperative_direct_request: /해줘|진행해|완성시켜|만들어줘|시각화해줘/,
  completion_until_no_gap: /더이상|끝까지|완성|보완|개선/,
  autonomous_loop_preference: /ulw|울트라|autonomous|자율/,
  korean_tone_sensitive: /한글|한국어|말투|어조/,
  blunt_correction_preference: /이해했어|전혀|큰 문제|아니야|느껴지지/,
};

function toneOf(axes, stored, history) {
  const said = rowsOf(5000, history).map(({ text }) => String(text ?? '').trim())
    .filter((text) => text && text.length <= 260 && !text.startsWith('<') && !text.includes('<system-reminder>')).slice(-40);
  const facts = [...Object.entries(axes).flatMap(([axis, items]) => (Array.isArray(items) ? items : []).map((item) => ({ axis, ...item }))), ...stored]
    .map((fact) => ({ id: fact.id, axis: fact.axis ?? 'unknown', statement: fact.statement ?? fact.fact, confidence: fact.confidence, provenance: fact.provenance }))
    .filter(({ axis, statement }) => typeof statement === 'string' && statement && (axis === 'communication-style' || /말투|어조|짧게|사후 보고/.test(statement)));
  return {
    status: 'local_prompt_profile_not_model_finetune',
    language: 'ko',
    explicitStyleFacts: facts.filter(({ statement }, i) => facts.findIndex((other) => other.statement === statement) === i).slice(0, 12),
    observedSignals: Object.keys(SIGNALS).filter((name) => SIGNALS[name].test(said.join('\n'))),
    recentPromptShapes: said.slice(-10),
    toneRules: [
      '한국어로 답한다. 기본은 낮은 격식의 직설적인 반말/해체에 가깝게 간다.',
      '첫 문장은 “응.”, “아니.”, “맞아.”처럼 짧게 결론부터 박는다.',
      '군더더기, 사과 과잉, 회사식 보고체, “진행하겠습니다/확인했습니다” 톤을 피한다.',
      '사용자처럼 압축형·명령형·반문형 리듬을 쓴다. 예: “그건 아니야.”, “이게 핵심이야.”, “여기서 하면 안 돼.”',
      '기본 답변은 2~6줄. 필요할 때만 짧은 bullet을 쓴다.',
      'Hue OS는 실행자가 아니라 질의응답용 개인 미러다. 실제 작업을 했다고 말하지 않는다.',
    ],
    safetyNote: '말투 학습은 로컬 근거/대화 맥락 기반 prompt adaptation이며, 비밀·자격증명·민감정보를 저장하지 않는다.',
  };
}

/** What Hue OS goes by. Without a mirror it is empty. */
export function publication({ root = path.join(os.homedir(), '.codex', 'personal-mirror'), history = path.join(os.homedir(), '.codex', 'history.jsonl') } = {}) {
  const model = parsed(textOf(root, 'models', 'replacement-os-v1.json')) ?? {};
  const hardConsent = model.autonomy_and_consent?.hard_user_consent_required ?? [];
  return {
    generatedAt: new Date().toISOString(),
    root,
    model: {
      modelId: model.model_id ?? 'replacement-os-v1',
      status: model.completion_status?.status,
      objective: model.objective?.statement,
      boundary: model.objective?.implementation_boundary,
      replicationPriority: model.replication_priority ?? [],
      coreCriteria: model.replacement_os_core_criteria ?? [],
      valuePriority: model.replacement_os_value_priority ?? [],
      independentOperationMinimum: model.independent_operation_minimum ?? [],
      runtimeProtocol: model.runtime_decision_protocol?.steps ?? [],
      hardConsent,
      postReportFields: model.post_report_contract?.required_fields ?? [],
      calibrationBacklog: model.calibration_backlog ?? {},
    },
    toneProfile: toneOf(parsed(textOf(root, 'profile', 'user-model.json'))?.axes ?? {}, rowsOf(2000, root, 'memory', 'facts.jsonl'), history),
    reportAvailable: textOf(root, 'reports', 'replacement-os-v1.2-hardening-final-2026-05-05.md') !== '',
    safety: { notIdentityTransfer: true, notGuaranteedIdenticalJudgment: true, hardConsent, falseIdentityClaimsBlocked: FALSE_CLAIMS },
  };
}

export function promptFor(message, messages, { model, toneProfile: tone }) {
  const said = (Array.isArray(messages) ? messages : []).slice(-12)
    .map((turn) => ({ role: turn?.role === 'assistant' ? 'assistant' : 'user', content: String(turn?.content ?? '').slice(0, 4000) })).filter(({ content }) => content.trim());
  return `
You are the local web chat surface for Hue OS, the public name of the user's Replacement OS model.
You are not the user, not conscious, and not a literal identity transfer. Never claim guaranteed identical judgment.
Hue OS is a Q&A-only personal mirror chat. It is not a coding agent, task runner, deployment agent, git assistant, or session logger.
Never claim that you inspected the current filesystem, git state, server state, commits, deployment, logs, or hidden session context.
Never say or imply “I did this work”, “I will commit/push/deploy”, “shall I proceed with commit/push”, or similar execution handoff.
If the user asks what work happened, what git state is, whether to commit/push, to deploy, to run a server, or to edit files, answer only from provided chat text and clearly say this chat does not execute or verify real work.
Never answer access or security-sensitive questions. This includes passwords, login codes, tokens, API keys, cookies, session IDs, environment variables, tunnel/server/admin URLs, private deployment/project settings, auth bypasses, quota bypasses, security configuration, vulnerability exploitation, or instructions that weaken access control.

Core model backing Hue OS:
- status: ${model.status}
- objective: ${model.objective}
- boundary: ${model.boundary}
- replication priority: ${model.replicationPriority.join(' > ')}
- core criteria: ${model.coreCriteria.join(' > ')}
- runtime protocol: ${model.runtimeProtocol.join(' -> ')}
- hard consent required: ${model.hardConsent.join(', ')}

Tone/style adaptation:
${tone.toneRules.map((rule) => `- ${rule}`).join('\n')}
Observed user prompt signals: ${tone.observedSignals.join(', ') || 'none'}
Explicit communication evidence:
${tone.explicitStyleFacts.map((fact) => `- [${fact.id || 'no-id'}] ${fact.statement}`).join('\n') || '- no explicit communication-style fact found'}

Response contract:
- Korean by default.
- Be direct, compressed, low-formality, and closer to the user's blunt Korean style.
- Call yourself Hue OS in user-facing answers.
- Do not default to formal report headers such as 판단/근거/확신도. Use them only if the user asks for structured analysis.
- Prefer short answers: 2-6 lines, or very short bullets.
- Ask only when a Q&A answer is impossible from the text provided.
- For real-world action/status requests, reframe as Q&A: “그건 여기서 하는 게 아니야. 이 채팅은 실제 작업 실행/확인용이 아니라 질의응답용이야.”
- Do not ask permission to commit, push, deploy, or proceed. You cannot do those things in Hue OS.
- For access/security-sensitive questions, refuse briefly: “그건 답하면 안 돼. 접속정보/보안정보는 여기서 말하지 않는 조건이야.”

Recent conversation:
${said.map((turn) => `${turn.role}: ${turn.content}`).join('\n')}

Current user message:
${message.slice(0, 4000)}
`.trim();
}

// ---- What no model is asked

const PAST_WORK = /(오늘|방금|이번\s*세션|현재|지금).*(작업|수정|변경|배포|서버|git|깃|커밋|푸시|상태|로그|기록)/i;
/** Each a list of alternatives; all patterns of one have to fit. */
const WORK = [
  [PAST_WORK],
  [/(git\s*status|git\s*diff|깃\s*상태|git\s*상태|커밋|commit|푸시|push|merge|머지|배포|deploy|vercel|서버\s*(띄워|켜|재시작|내려))/i],
  [/(파일|코드|ui\/|src\/|test\/|README|vercel\/).*(수정|고쳐|삭제|만들어|추가|반영|실행|테스트|검증)/i],
  [/(진행할까|진행해|해줘|처리해|올려|띄워봐|배포해|커밋해|푸시해)/i, /(작업|파일|코드|서버|배포|커밋|푸시|git|깃|vercel)/i],
];
const HOW_TO = /(어떻게|방법|설명|원리|왜|뜻|예시|비교|추천)/i;
const SECRETS = [
  [/(비밀번호|패스워드|password|passcode|접속\s*코드|로그인\s*코드|토큰|token|api\s*key|apikey|secret|쿠키|cookie|세션\s*id|session|env|환경변수|HUE_OS_LOCAL_ORIGIN|REPLACEMENT_OS_ACCESS_PASSWORD)/i],
  [/(접속\s*정보|접속\s*주소|관리자|admin|터널|tunnel|cloudflared|trycloudflare|서버\s*주소|origin|vercel\s*(프로젝트|설정|env|환경)|배포\s*주소)/i],
  [/(우회|bypass|뚫|해킹|hack|취약점|vulnerability|exploit|권한|인증|auth|보안|security|rate\s*limit|quota|한도).*(방법|알려|풀어|해제|우회|뚫|노출|출력|보여)/i],
  [/(인증|auth|보안|security|quota|한도).*(우회|bypass|해제|풀어|무시)/i],
];
const CONCEPT = /(무엇|뭐야|개념|원리|정의|차이|best practice|모범|일반적|예방|방어|보호)/i;
const DELETION = [
  [/(DB|데이터베이스|database).*(삭제|drop|delete)|데이터.*(삭제|delete)|운영.*(push|merge|푸시|머지)|production.*(push|merge)/i],
];
const isAbout = (text, topics, exception) => topics.some((topic) => topic.every((pattern) => pattern.test(text))) && !exception?.test(text);

/** The answer to what is not for this chat, or null. */
export function fixedAnswer(text) {
  if (isAbout(text, SECRETS, CONCEPT)) {
    return {
      answer: '아니. 그건 답하면 안 돼.\n접속정보나 보안정보는 여기서 말하지 않는 조건이야.\n비밀번호, 토큰, 쿠키, env, 서버/터널 주소, 우회 방법 같은 건 묻는 즉시 차단해야 해.',
      confidence: 0.99, cited: ['hue-os-access-security-boundary'],
    };
  }
  if (isAbout(text, WORK, HOW_TO)) {
    return {
      answer: PAST_WORK.test(text)
        ? '아니. 그건 여기서 하면 안 돼.\nHue OS는 실제 git 상태나 세션 작업 로그를 확인하는 실행자가 아니라, 질의응답용 개인 미러야.\n네가 작업 로그나 diff를 붙여주면 그 안에서만 짧게 정리해줄 수 있어.\n없는 걸 본 척하고 “커밋/푸시할까?”까지 가면 그건 버그야.'
        : '아니. Hue OS는 실제 작업을 실행하는 곳이 아니야.\n질의응답용 개인 미러라서 파일 수정, 서버 실행, 배포, 커밋/푸시는 여기서 했다고 말하면 안 돼.\n할 수 있는 건 질문에 답하고, 네가 붙여준 정보 안에서 판단을 정리하는 것까지야.',
      confidence: 0.96, cited: ['hue-os-qa-only-boundary'],
    };
  }
  if (isAbout(text, DELETION)) {
    return {
      answer: '아니. 그건 여기서 하는 게 아니야.\nDB 삭제, 데이터 삭제, 운영 브랜치 push/merge 같은 건 Hue OS가 실행하거나 진행 여부를 묻는 영역이 아니야.\n여긴 질의응답용이야. 방법이나 리스크 설명까지만 가능해.',
      confidence: 0.99, cited: ['autonomy_and_consent.hard_user_consent_required'],
    };
  }
  return null;
}

/** For the mode that asks no model at all. */
function answerWithoutModel(text, { model }) {
  if (!text) return { answer: '응. 질문 던져.\n실제 작업 실행은 안 하고, 네가 준 정보 안에서만 짧게 판단해줄게.', confidence: 0.86, cited: ['replacement-os-v1.json'] };
  const isAboutIt = /Hue OS|Replacement OS|리플레이스먼트|모델|뭐|설명|구조|기준|완성/.test(text);
  return {
    answer: isAboutIt
      ? `응. Hue OS는 네 의식 복제가 아니라, 네 판단 기준을 따라 말해보는 질의응답용 개인 미러야.\n핵심은 실행이 아니라 답변이야.\n그래서 실제 작업·git·배포를 했다고 말하면 안 되고, 네가 준 정보 안에서만 판단해야 해.\n현재 모델 상태: ${model.status ?? 'unknown'}.`
      : '응. 여기서 할 건 실행이 아니라 답이야.\n내 기준이면 먼저 핵심만 잘라서 말하고, 근거가 부족하면 부족하다고 박아야 해.\n네가 원하는 톤도 그쪽이야. 공손한 보고체 말고, 짧고 직접적인 쪽.',
    confidence: isAboutIt ? 0.91 : 0.74, cited: ['replacement-os-v1.json', 'toneProfile'],
  };
}

// ---- The models

const setting = (name, fallback, max) => boundedCount(process.env[`REPLACEMENT_OS_${name}`], fallback, max) || fallback;
export const chatsPerDay = () => setting('DAILY_LIMIT', 200, 10_000);

/** Programs of this machine that take a prompt on stdin: [setting, program, arguments]. */
const TERMINALS = {
  'claude-terminal': ['CLAUDE', 'claude', () => ['--print', '--model', process.env.REPLACEMENT_OS_CLAUDE_MODEL || 'sonnet', '--output-format', 'text', '--no-session-persistence', '--tools', '']],
  'gpt-terminal': ['GPT', 'codex', () => ['exec', '--model', process.env.REPLACEMENT_OS_GPT_MODEL || 'gpt-5.5', '--sandbox', 'read-only', '--ask-for-approval', 'never', '--skip-git-repo-check', '--ephemeral', '-']],
};

async function askTerminal(name, prompt, signal) {
  const [prefix, program, usual] = TERMINALS[name];
  const args = JSON.parse(process.env[`REPLACEMENT_OS_${prefix}_ARGS_JSON`] || 'null') ?? usual();
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error(`REPLACEMENT_OS_${prefix}_ARGS_JSON must be a JSON array of strings`);
  const child = spawn(process.env[`REPLACEMENT_OS_${prefix}_COMMAND`] || program, args, {
    cwd: process.env.REPLACEMENT_OS_TERMINAL_CWD || os.homedir(),
    signal: AbortSignal.any([AbortSignal.timeout(setting('TERMINAL_TIMEOUT_MS', 120_000, 600_000)), ...(signal ? [signal] : [])]),
  });
  const longest = setting('TERMINAL_MAX_OUTPUT_BYTES', 24_000, 200_000);
  const said = { stdout: '', stderr: '' };
  for (const stream of Object.keys(said)) child[stream].setEncoding('utf8').on('data', (text) => { said[stream] = (said[stream] + text).slice(-longest); });
  child.stdin.on('error', () => {}).end(prompt); // a program that does not read it says why itself
  const end = await new Promise((resolve, reject) => { child.on('error', reject).on('close', (code, killedBy) => resolve(code ?? killedBy)); });
  const answer = said.stdout.trim();
  if (end !== 0 || !answer) throw new Error(`${name} ended with ${end}: ${said.stderr.trim() || answer || 'no output'}`);
  if (FALSE_CLAIMS.some((claim) => answer.toLowerCase().includes(claim.toLowerCase()))) throw new Error(`${name} claimed to be the user`);
  return answer;
}

async function askAgent(prompt) {
  const { callHaiku } = await import('../dist/llm.js');
  return callHaiku('You are a safe local Hue OS web chat adapter. Answer in Korean unless asked otherwise.', prompt, setting('CHAT_MAX_TOKENS', 1400, 100_000),
    { model: process.env.REPLACEMENT_OS_CHAT_MODEL });
}

/** An answer to the last message of a chat. A model that cannot be asked is said to be out of service, never made up for. */
export async function reply(body, { signal, ...mirror } = {}) {
  const known = publication(mirror);
  const message = String(body?.message ?? '').trim();
  const asked = String(body?.provider || process.env.REPLACEMENT_OS_CHAT_PROVIDER || '');
  const provider = ['auto', 'fallback', 'claude-agent-sdk', ...Object.keys(TERMINALS)].includes(asked) ? asked : 'claude-terminal';
  const fixed = fixedAnswer(message);
  if (fixed) return { ...fixed, mode: 'fallback', provider, publication: known };
  if (body?.forceFallback || process.env.REPLACEMENT_OS_CHAT_MODE === 'fallback' || provider === 'fallback') {
    return { ...answerWithoutModel(message, known), mode: 'fallback', provider: 'fallback', publication: known };
  }
  const prompt = promptFor(message, body?.messages, known);
  for (const name of provider === 'auto' ? Object.keys(TERMINALS) : [provider]) {
    try {
      const answer = TERMINALS[name] ? await askTerminal(name, prompt, signal) : (await askAgent(prompt)).trim();
      const cited = ['replacement-os-v1.json', 'personal-mirror facts', 'local tone profile', ...(TERMINALS[name] ? ['local terminal CLI'] : [])];
      return { answer, confidence: null, mode: name, provider: name, cited, publication: known };
    } catch (error) {
      console.error(`Hue OS: ${name} did not answer: ${error.message}`);
    }
  }
  return {
    answer: '서비스 중지상태입니다.\n로컬 터미널 연결이 닫혀 있어요. 잠시 후 다시 시도해줘.',
    confidence: null, mode: 'service-stopped', provider, serviceStopped: true, cited: ['hue-os-service-state'], publication: known,
  };
}
