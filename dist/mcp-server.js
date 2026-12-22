#!/usr/bin/env node

// src/mcp-server.ts
import path9 from "node:path";
import { fileURLToPath as fileURLToPath4, pathToFileURL } from "node:url";

// src/session-context.ts
import path from "node:path";
var MAX_CWD_BYTES = 4096;
function validSessionCwd(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") && path.isAbsolute(value) && Buffer.byteLength(value) <= MAX_CWD_BYTES;
}
var MAX_LOCALE_CHARS = 64;
function validSessionLocale(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LOCALE_CHARS) return false;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(value).length === 1;
  } catch {
    return false;
  }
}

// src/own-cwd.ts
function ownCwd() {
  try {
    const cwd = process.cwd();
    return validSessionCwd(cwd) ? cwd : null;
  } catch {
    return null;
  }
}
function ownLocale() {
  try {
    const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
    return validSessionLocale(locale) ? locale : null;
  } catch {
    return null;
  }
}

// src/relay.ts
import net2 from "node:net";
import fs4 from "node:fs";
import path6 from "node:path";
import { spawn, spawnSync as spawnSync2 } from "node:child_process";

// src/pid-lock.ts
import fs from "node:fs";
import path3 from "node:path";
import { randomUUID } from "node:crypto";

// src/proc.ts
import path2 from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
var ps = (field, pid) => spawnSync("ps", ["-ww", "-o", `${field}=`, "-p", String(pid)], {
  env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
  encoding: "utf8",
  timeout: 2e3
}).stdout?.trim() ?? "";
var startedAfter = (pid, time) => Date.parse(`${ps("lstart", pid)} UTC`) > time + 2e3;
var INSTALL_DIR = path2.join(path2.dirname(fileURLToPath(import.meta.url)), "..");

// src/text.ts
var messageOf = (error) => error instanceof Error ? error.message : String(error);

// src/pid-lock.ts
var UNNAMED_GRACE_MS = 6e4;
function read(lock) {
  const stat = fs.statSync(lock);
  let text = "";
  try {
    text = fs.readFileSync(stat.isDirectory() ? path3.join(lock, "pid") : lock, "utf8");
  } catch {
  }
  return { pid: Number(/\d+/.exec(text)?.[0] ?? 0), text, ageMs: Date.now() - stat.mtimeMs };
}
var isOwned = ({ pid, ageMs }) => pid === 0 ? ageMs < UNNAMED_GRACE_MS : isRunning(pid) && !startedAfter(pid, Date.now() - ageMs);
var ownName = (lock) => `${lock}.${randomUUID()}.tmp`;
var TAKEN = ["EEXIST", "ENOTEMPTY", "ENOTDIR"];
function create(lock, { text = String(process.pid), directory }) {
  if (fs.existsSync(lock)) return false;
  const own = ownName(lock);
  if (directory) fs.mkdirSync(own, { mode: 448 });
  fs.writeFileSync(directory ? path3.join(own, "pid") : own, text, { mode: 384 });
  try {
    if (directory) fs.renameSync(own, lock);
    else fs.linkSync(own, lock);
    return true;
  } catch (error) {
    if (TAKEN.includes(error.code ?? "") || fs.existsSync(lock)) return false;
    throw error;
  } finally {
    fs.rmSync(own, { recursive: true, force: true });
  }
}
function remove(lock) {
  const gone = ownName(lock);
  fs.renameSync(lock, gone);
  fs.rmSync(gone, { recursive: true, force: true });
}
function release(lock) {
  try {
    if (read(lock).pid === process.pid) remove(lock);
  } catch {
  }
}
function takeOver(lock, dead, options = {}) {
  const claim = `${lock}.takeover-${dead}`;
  if (!create(claim, {})) {
    let claimant;
    try {
      claimant = read(claim);
    } catch {
      return false;
    }
    if (isOwned(claimant) || !takeOver(claim, claimant.pid)) return false;
  }
  try {
    let now;
    try {
      now = read(lock);
    } catch {
      return false;
    }
    if (now.pid !== dead || isOwned(now)) return false;
    remove(lock);
    return create(lock, options);
  } finally {
    release(claim);
  }
}
function takeLock(lock, options = {}) {
  const mine = { acquired: true, release: () => release(lock) };
  try {
    fs.mkdirSync(path3.dirname(lock), { recursive: true, mode: 448 });
    for (let look = 0; look < 2; look++) {
      if (create(lock, options)) return mine;
      let holder;
      try {
        holder = read(lock);
      } catch {
        continue;
      }
      if (isOwned(holder)) return { acquired: false, holder };
      return takeOver(lock, holder.pid, options) ? mine : { acquired: false };
    }
    return { acquired: false };
  } catch (error) {
    return { acquired: false, problem: messageOf(error) };
  }
}

// src/shared-identity.ts
import crypto from "node:crypto";
import fs3 from "node:fs";
import path5 from "node:path";

// src/version-guard.ts
import fs2 from "node:fs";
import path4 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var WEDGED_AFTER_MS = 6 * 60 * 60 * 1e3;
var ownVersionCache;
function ownPackageVersion() {
  if (ownVersionCache !== void 0) return ownVersionCache;
  try {
    const pkgPath = path4.join(path4.dirname(fileURLToPath2(import.meta.url)), "..", "package.json");
    const v = JSON.parse(fs2.readFileSync(pkgPath, "utf8")).version;
    ownVersionCache = typeof v === "string" && v ? v : null;
  } catch {
    ownVersionCache = null;
  }
  return ownVersionCache;
}
function maxUnixSocketPathBytes(platform = process.platform) {
  return platform === "linux" ? 107 : 103;
}
var MAX_UNIX_SOCKET_PATH_BYTES = maxUnixSocketPathBytes();

// src/shared-identity.ts
var IDENTITY_PREFIXES = ["MEMORY_BANK_", "TEST_"];
var IDENTITY_NAMES = /* @__PURE__ */ new Set([
  "HOME",
  "XDG_CONFIG_HOME",
  "PERSONAL_SUPERPOWERS_DIR",
  "CONVERSATION_SEARCH_EXCLUDE_PROJECTS",
  // Read once by the Node runtime of the server process: they cannot differ per connection.
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "TZ"
]);
var CHILD_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "_CLAUDE_", "AWS_", "GOOGLE_", "CLOUD_ML_", "VERTEX_", "DISABLE_", "ENABLE_"];
var CHILD_NAMES = /* @__PURE__ */ new Set([
  "CLAUDECODE",
  "API_TIMEOUT_MS",
  "MAX_THINKING_TOKENS",
  "LANG",
  "LC_ALL",
  "LC_MESSAGES",
  "LC_TIME",
  "LC_NUMERIC",
  "LC_CTYPE",
  "LC_COLLATE"
]);
var SESSION_ONLY_NAMES = /* @__PURE__ */ new Set([
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_ENV_FILE",
  "MEMORY_BANK_SHARED_SERVER",
  "MEMORY_BANK_INJECT_REQ_ID"
]);
var SESSION_ONLY_PREFIXES = ["MEMORY_BANK_RELAY_", "MEMORY_BANK_WRAPPER_"];
var PASSTHROUGH_NAMES = /* @__PURE__ */ new Set(["PATH", "USER", "LOGNAME", "SHELL", "TMPDIR"]);
var PATH_NAMES = /* @__PURE__ */ new Set([
  "MEMORY_BANK_CONFIG_DIR",
  "PERSONAL_SUPERPOWERS_DIR",
  "XDG_CONFIG_HOME",
  "MEMORY_BANK_DB_PATH",
  "TEST_DB_PATH",
  "TEST_ARCHIVE_DIR",
  "TEST_PROJECTS_DIR",
  "CLAUDE_CONFIG_DIR"
]);
function serverEnvKind(name) {
  if (SESSION_ONLY_NAMES.has(name) || SESSION_ONLY_PREFIXES.some((p) => name.startsWith(p))) return null;
  if (PASSTHROUGH_NAMES.has(name)) return "passthrough";
  if (IDENTITY_NAMES.has(name) || IDENTITY_PREFIXES.some((p) => name.startsWith(p))) return "identity";
  if (CHILD_NAMES.has(name) || CHILD_PREFIXES.some((p) => name.startsWith(p))) return "child";
  return null;
}
var CHILD_ENV_MAX_NAMES = 256;
var CHILD_ENV_MAX_VALUE_BYTES = 8 * 1024;
var CHILD_ENV_MAX_TOTAL_BYTES = 32 * 1024;
var jsonBytes = (text) => Buffer.byteLength(JSON.stringify(text));
function childEnvFor(env, cwd) {
  const out = {};
  const dropped = [];
  let total = 0;
  for (const name of Object.keys(env).sort()) {
    let value = env[name];
    if (value === void 0 || serverEnvKind(name) !== "child") continue;
    if (PATH_NAMES.has(name) && value !== "" && !path5.isAbsolute(value)) {
      if (cwd === null) {
        dropped.push(name);
        continue;
      }
      value = path5.resolve(cwd, value);
    }
    const bytes = jsonBytes(name) + jsonBytes(value);
    const fits = !value.includes("\0") && Buffer.byteLength(value) <= CHILD_ENV_MAX_VALUE_BYTES && Object.keys(out).length < CHILD_ENV_MAX_NAMES && total + bytes <= CHILD_ENV_MAX_TOTAL_BYTES;
    if (!fits) {
      dropped.push(name);
      continue;
    }
    out[name] = value;
    total += bytes;
  }
  return { env: out, dropped };
}
function serverEnvFor(env, cwd) {
  const out = {};
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (value === void 0 || serverEnvKind(name) !== "identity") continue;
    if (PATH_NAMES.has(name) && value !== "" && !path5.isAbsolute(value)) {
      if (cwd === null) return null;
      out[name] = path5.resolve(cwd, value);
    } else {
      out[name] = value;
    }
  }
  return out;
}
function spawnEnvFor(env, serverEnv) {
  const out = { ...serverEnv };
  for (const name of PASSTHROUGH_NAMES) {
    const value = env[name];
    if (value !== void 0) out[name] = value;
  }
  return out;
}
function distFingerprint(distDir) {
  const hash = crypto.createHash("sha256");
  for (const name of fs3.readdirSync(distDir).filter((n) => n.endsWith(".js")).sort()) {
    hash.update(name).update("\0").update(fs3.readFileSync(path5.join(distDir, name))).update("\0");
  }
  return hash.digest("hex");
}
function sharedServerIdentity(o) {
  const env = Object.keys(o.serverEnv).sort().map((name) => [name, o.serverEnv[name]]);
  return crypto.createHash("sha256").update(JSON.stringify({ v: o.version, f: o.fingerprint, env })).digest("hex");
}
var SOCKET_VERSION_RE = /^[0-9A-Za-z.+-]{1,32}$/;
var sharedFileStem = (version, identity) => `mb-shared-${version}-${identity.slice(0, 8)}`;
function sharedSocketPathIn(indexDir, version, identity, maxBytes = MAX_UNIX_SOCKET_PATH_BYTES) {
  if (!SOCKET_VERSION_RE.test(version) || !/^[0-9a-f]{8,}$/.test(identity)) return null;
  const file = path5.join(indexDir, `${sharedFileStem(version, identity)}.sock`);
  return Buffer.byteLength(file) <= maxBytes ? file : null;
}
var sharedPidPath = (socketPath) => socketPath.replace(/\.sock$/, ".pid");
var sharedLockPath = (socketPath) => socketPath.replace(/\.sock$/, ".lock");
var sharedServerArg = (identity) => `--mb-shared=${identity.slice(0, 8)}`;
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// src/shared-protocol.ts
var CONTROL_PREFIX = '{"mb_relay":';
var EXIT_RETRY = 75;
var EXIT_NAME_TAKEN = 76;
function positiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// src/unix-socket.ts
import net from "node:net";
var PROBE_TIMEOUT_MS = 500;
function probeSocket(p) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(v);
    };
    const probe = net.connect(p);
    probe.setTimeout(PROBE_TIMEOUT_MS, () => done("unknown"));
    probe.on("connect", () => done("alive"));
    probe.on("error", (err) => done(err.code === "ECONNREFUSED" ? "dead" : err.code === "ENOENT" ? "absent" : "unknown"));
  });
}

// src/wrapper-core.ts
var LineSplitter = class {
  buf = "";
  discarding = false;
  /** Feed a chunk; returns complete lines (without trailing newline). */
  push(chunk) {
    const lines = [];
    let start = 0;
    if (this.discarding) {
      const end = chunk.indexOf("\n");
      if (end < 0) return lines;
      start = end + 1;
      this.discarding = false;
    }
    let nl;
    while ((nl = chunk.indexOf("\n", start)) >= 0) {
      lines.push(this.buf + chunk.slice(start, nl));
      this.buf = "";
      start = nl + 1;
    }
    this.buf += chunk.slice(start);
    if (this.buf.length > 16 * 1024 * 1024) {
      this.buf = "";
      this.discarding = true;
    }
    return lines;
  }
};
function parse(line) {
  try {
    const m = JSON.parse(line);
    return m && typeof m === "object" ? m : null;
  } catch {
    return null;
  }
}
var SupervisorState = class {
  initializeLine = null;
  initializedLine = null;
  initializeId = null;
  outstanding = /* @__PURE__ */ new Set();
  onClientLine(line) {
    const m = parse(line);
    if (!m) return;
    if (m.method === "initialize" && m.id !== void 0) {
      this.initializeLine = line;
      this.initializeId = m.id;
    } else if (m.method === "notifications/initialized") this.initializedLine = line;
    if (m.id !== void 0 && m.method !== void 0) this.outstanding.add(m.id);
  }
  onServerLine(line) {
    const m = parse(line);
    if (!m) return;
    if (m.id !== void 0 && m.method === void 0) this.outstanding.delete(m.id);
  }
  idle() {
    return this.outstanding.size === 0;
  }
  /** Replay is only possible once the original handshake was observed. */
  canReplay() {
    return this.initializeLine !== null;
  }
  /**
   * True when the client's initialize request already received its response.
   * Distinguishes a mid-session crash (replay: swallow the duplicate
   * response) from a startup crash (resend: the client is still waiting).
   */
  initializeAnswered() {
    return this.initializeId !== null && !this.outstanding.has(this.initializeId);
  }
  /**
   * Outstanding client→server REQUEST ids, excluding the initialize request
   * (which the supervisor replays/resends, not errors). On an unexpected child
   * death the wrapper must fail these back to the client with a JSON-RPC error
   * — otherwise a caller that sent e.g. tools/call id=7 waits forever
   * (review finding 2026-07-14 HIGH 4).
   */
  outstandingRequestIds() {
    const ids = [];
    for (const id of this.outstanding) {
      if (this.initializeId !== null && id === this.initializeId) continue;
      ids.push(id);
    }
    return ids;
  }
  /**
   * A respawn drops whatever the dead child still owed; forget those ids so
   * the new child starts idle (the swap itself only happens at idle, but a
   * crash-respawn may not).
   */
  resetOutstanding() {
    this.outstanding.clear();
  }
};
function abortedRequestError(id) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32001, message: "memory-bank server restarted; in-flight request aborted \u2014 please retry" }
  });
}
function isInitializeResponse(line, initializeLine) {
  const req = parse(initializeLine);
  const m = parse(line);
  if (!req || !m) return false;
  return m.id !== void 0 && m.id === req.id && m.method === void 0;
}

// src/relay.ts
function timings(env) {
  return {
    // The wrapper counts a child that dies within 10s as a start-up failure; 8s leaves it room to see that.
    youngMs: positiveMs(env.MEMORY_BANK_RELAY_YOUNG_MS, 8e3),
    helloMs: positiveMs(env.MEMORY_BANK_RELAY_HELLO_MS, 1e4),
    startWaitMs: positiveMs(env.MEMORY_BANK_RELAY_START_WAIT_MS, 3e4),
    // The slowest tool call measured under load took 4.5 s; 30 s of silence is not a slow call.
    pingAfterMs: positiveMs(env.MEMORY_BANK_RELAY_PING_AFTER_MS, 3e4),
    // The same 10 s the wrapper uses: a server gone that soon did not get to serve.
    stableMs: positiveMs(env.MEMORY_BANK_RELAY_STABLE_MS, 1e4)
  };
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function unavailableError(id, why) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32003, message: `memory-bank: the shared server is not available (${why}) \u2014 the call was not run; retry shortly` }
  });
}
function attemptConnection(mode, session, helloMs) {
  return new Promise((resolve) => {
    const socket = net2.connect(mode.socketPath);
    const splitter = new LineSplitter();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners("data");
      socket.removeAllListeners("close");
      if (result.kind !== "connected") socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: "silent" }), helloMs);
    socket.setEncoding("utf8");
    socket.on("error", (err) => {
      if (err.code === "ENOENT") finish({ kind: "absent" });
      else if (err.code === "ECONNREFUSED") finish({ kind: "refused" });
      else finish({ kind: "error", why: err.code ?? err.message });
    });
    socket.on("connect", () => {
      const hello = {
        mb_relay: 1,
        identity: mode.identity,
        version: mode.version,
        cwd: session.cwd,
        env: session.env,
        envMissing: session.envMissing,
        locale: session.locale,
        pid: process.pid
      };
      socket.write(JSON.stringify(hello) + "\n");
    });
    socket.on("close", () => finish({ kind: "error", why: "closed before answering the hello" }));
    socket.on("data", (chunk) => {
      const lines = splitter.push(chunk);
      if (lines.length === 0) return;
      const [first, ...rest] = lines;
      let reply = null;
      try {
        const parsed = JSON.parse(first);
        if (parsed && parsed.mb_relay === 1 && typeof parsed.ok === "boolean") reply = parsed;
      } catch {
      }
      if (reply === null) finish({ kind: "not-ours" });
      else if (!reply.ok) finish({ kind: "rejected", error: reply.error });
      else if (reply.version !== mode.version || !Number.isSafeInteger(reply.pid) || reply.pid < 1) finish({ kind: "not-ours" });
      else finish({ kind: "connected", socket, splitter, rest, serverPid: reply.pid });
    });
  });
}
var LOG_MAX_BYTES = 1024 * 1024;
function spawnServer(mode) {
  const logDir = path6.join(mode.indexDir, "logs");
  fs4.mkdirSync(logDir, { recursive: true, mode: 448 });
  const logFile = path6.join(logDir, "shared-server.log");
  try {
    if (fs4.statSync(logFile).size > LOG_MAX_BYTES) fs4.renameSync(logFile, `${logFile}.old`);
  } catch {
  }
  const fd = fs4.openSync(logFile, "a", 384);
  try {
    const child = spawn(process.execPath, [mode.serverEntry, sharedServerArg(mode.identity)], {
      // Never the session's directory: the server must not have a working directory that means anything.
      cwd: mode.indexDir,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: spawnEnvFor(process.env, mode.serverEnv)
    });
    child.unref();
    return child;
  } finally {
    fs4.closeSync(fd);
  }
}
async function endUnresponsiveServer(mode, pid) {
  if (pid === null || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const ps2 = spawnSync2("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2e3 });
  const command = ps2.status === 0 ? String(ps2.stdout) : "";
  if (!command.includes("shared-server.js") || !command.includes(sharedServerArg(mode.identity))) return false;
  console.error(`[memory-bank relay] shared server ${pid} does not answer \u2014 ending it`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return true;
  }
  for (let waited = 0; waited < 2e3 && isAlive(pid); waited += 50) await sleep(50);
  if (isAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
    }
    for (let waited = 0; waited < 1e3 && isAlive(pid); waited += 50) await sleep(50);
  }
  return true;
}
function pidFromFile(socketPath) {
  try {
    const n = Number(fs4.readFileSync(sharedPidPath(socketPath), "utf8").trim());
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}
var ANSWERING_LOOKS = 5;
async function startServer(mode, t) {
  try {
    fs4.mkdirSync(mode.indexDir, { recursive: true, mode: 448 });
  } catch (err) {
    return { kind: "failed", why: `the index dir cannot be created: ${err.message}` };
  }
  const lock = takeLock(sharedLockPath(mode.socketPath));
  if (!lock.acquired && !lock.problem && (lock.holder?.ageMs ?? 0) <= t.startWaitMs + 15e3) {
    await sleep(150);
    return { kind: "again" };
  }
  try {
    if (await probeSocket(mode.socketPath) === "alive") return { kind: "answering" };
    let child;
    try {
      child = spawnServer(mode);
    } catch (err) {
      return { kind: "failed", why: `the server process cannot be started: ${err.message}` };
    }
    let exit = null;
    let spawnError = null;
    child.once("exit", (code, signal) => {
      exit = { code, signal };
    });
    child.once("error", (err) => {
      spawnError = err;
    });
    const until = Date.now() + t.startWaitMs;
    for (; ; ) {
      if (await probeSocket(mode.socketPath) === "alive") return { kind: "answering" };
      if (spawnError !== null) return { kind: "failed", why: `the server process cannot be started: ${spawnError.message}` };
      const ended = exit;
      if (ended !== null) {
        if (ended.code === EXIT_NAME_TAKEN) return { kind: "again" };
        if (ended.code === EXIT_RETRY) return { kind: "later", why: "the socket name is held by something that is not a live server" };
        return { kind: "failed", why: `the server exited during start-up (${ended.signal ?? `code ${ended.code}`})` };
      }
      if (Date.now() > until) {
        try {
          child.kill("SIGKILL");
        } catch {
        }
        return { kind: "failed", why: `the server did not answer within ${t.startWaitMs}ms of being started` };
      }
      await sleep(50);
    }
  } finally {
    if (lock.acquired) lock.release();
  }
}
function validReplayResult(line) {
  const response = JSON.parse(line);
  const result = response.result;
  return response.jsonrpc === "2.0" && !("error" in response) && typeof result?.protocolVersion === "string" && result.capabilities !== null && typeof result.capabilities === "object" && !Array.isArray(result.capabilities) && typeof result.serverInfo?.name === "string" && typeof result.serverInfo?.version === "string";
}
function runRelay(mode, session) {
  const t = timings(process.env);
  const logPath = path6.join(mode.indexDir, "logs", "shared-server.log");
  const state = new SupervisorState();
  const clientSplit = new LineSplitter();
  const pending = [];
  let link = null;
  let phase = "down";
  let needReplay = false;
  let failures = 0;
  let connectedAt = 0;
  let quickDeaths = 0;
  let lastAttemptAt = 0;
  let retryTimer = null;
  let replayTimer = null;
  let downWhy = "no shared server is connected";
  let quietSince = 0;
  let pingSentAt = null;
  let pingSeq = 0;
  let ending = false;
  const debug = process.env.MEMORY_BANK_RELAY_DEBUG === "1" ? (message) => {
    console.error(`[memory-bank relay] ${message}`);
  } : () => {
  };
  const toClient = (line) => {
    process.stdout.write(line + "\n");
  };
  const toServer = (line) => {
    if (link === null) return;
    link.socket.write(line + "\n");
  };
  const flushPending = () => {
    quietSince = Date.now();
    for (const line of pending.splice(0)) toServer(line);
  };
  const failPending = (why) => {
    const keep = [];
    for (const line of pending.splice(0)) {
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
      }
      if (msg && (msg.method === "initialize" || msg.method === "notifications/initialized")) keep.push(line);
      else if (msg && msg.id !== void 0 && msg.method !== void 0) {
        const error = unavailableError(msg.id, `${why}; log: ${logPath}`);
        state.onServerLine(error);
        toClient(error);
      }
    }
    pending.push(...keep);
  };
  const onServerLine = (line) => {
    if (line === "" || !link || link.socket.destroyed) return;
    quietSince = Date.now();
    if (line.startsWith(CONTROL_PREFIX)) {
      pingSentAt = null;
      return;
    }
    if (phase === "replaying") {
      if (state.initializeLine !== null && isInitializeResponse(line, state.initializeLine)) {
        if (!validReplayResult(line)) {
          link.socket.destroy();
          return;
        }
        if (replayTimer) clearTimeout(replayTimer);
        replayTimer = null;
        if (state.initializedLine !== null) {
          const initialized = state.initializedLine;
          toServer(initialized);
          for (let i = pending.length - 1; i >= 0; i--) if (pending[i] === initialized) pending.splice(i, 1);
        }
        phase = "up";
        flushPending();
      }
      return;
    }
    state.onServerLine(line);
    toClient(line);
  };
  const onDisconnect = () => {
    if (ending) return;
    if (replayTimer) clearTimeout(replayTimer);
    replayTimer = null;
    if (phase === "replaying") failPending("reconnect handshake did not complete");
    link = null;
    pingSentAt = null;
    const wasUp = phase === "up" || phase === "replaying";
    phase = "down";
    if (wasUp) {
      const initAnswered = state.initializeAnswered();
      for (const id of state.outstandingRequestIds()) toClient(abortedRequestError(id));
      const initializeLine = state.initializeLine;
      state.resetOutstanding();
      if (initializeLine !== null) {
        if (initAnswered) needReplay = true;
        else {
          state.onClientLine(initializeLine);
          if (!pending.includes(initializeLine)) pending.unshift(initializeLine);
        }
      }
      quickDeaths = Date.now() - connectedAt < t.stableMs ? quickDeaths + 1 : 0;
      if (quickDeaths >= 2) {
        retryLater("the shared server keeps ending right after it starts", Math.min(3e4, 1e3 * 2 ** (quickDeaths - 1)), quickDeaths <= 10);
        return;
      }
      console.error("[memory-bank relay] the shared server went away \u2014 reconnecting");
    }
    void connect();
  };
  const adopt = (a) => {
    link = { socket: a.socket, serverPid: a.serverPid };
    failures = 0;
    connectedAt = Date.now();
    quietSince = Date.now();
    a.socket.on("data", (chunk) => {
      for (const line of a.splitter.push(chunk)) onServerLine(line);
    });
    a.socket.on("error", () => {
    });
    a.socket.on("close", onDisconnect);
    debug(`connected to shared server ${a.serverPid}${needReplay ? " \u2014 replaying the handshake" : ""}`);
    if (needReplay && state.initializeLine !== null) {
      needReplay = false;
      phase = "replaying";
      replayTimer = setTimeout(() => a.socket.destroy(), t.helloMs);
      replayTimer.unref();
      toServer(state.initializeLine);
    } else {
      needReplay = false;
      phase = "up";
      flushPending();
    }
    for (const line of a.rest) onServerLine(line);
  };
  const giveUp = (why) => {
    phase = "down";
    failures++;
    if (process.uptime() * 1e3 < t.youngMs) {
      console.error(`[memory-bank relay] cannot start the shared server: ${why}. Log: ${logPath}. This session has no memory-bank tools until it starts; set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
      process.exit(1);
    }
    retryLater(why, Math.min(3e4, 1e3 * 2 ** (failures - 1)), failures <= 10);
  };
  function retryLater(why, delayMs, timed) {
    phase = "down";
    downWhy = why;
    console.error(`[memory-bank relay] no shared server (${why}) \u2014 calls are answered with an error until one starts. Log: ${logPath}`);
    failPending(why);
    if (timed && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delayMs);
      retryTimer.unref();
    }
  }
  async function connect() {
    if (ending || phase !== "down") return;
    phase = "connecting";
    lastAttemptAt = Date.now();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    let refused = 0;
    let silent = 0;
    let waitedMs = 0;
    let answering = 0;
    for (; ; ) {
      if (ending) return;
      const a = await attemptConnection(mode, session, t.helloMs);
      if (ending) {
        if (a.kind === "connected") a.socket.destroy();
        return;
      }
      if (a.kind === "connected") {
        adopt(a);
        return;
      }
      if (a.kind === "rejected") {
        console.error(`[memory-bank relay] the shared server refused this session (${a.error}). Set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
        process.exit(1);
      }
      if (a.kind === "not-ours") {
        giveUp("a process that is not a memory-bank shared server answers on the socket");
        return;
      }
      if (a.kind === "silent") {
        if (++silent > 2) {
          giveUp("a process holds the socket but does not answer");
          return;
        }
        const ended = await endUnresponsiveServer(mode, pidFromFile(mode.socketPath));
        if (!ended) {
          giveUp("a process that is not a memory-bank shared server holds the socket");
          return;
        }
        continue;
      }
      if (a.kind === "refused" && ++refused < 3) {
        await sleep(100);
        continue;
      }
      if (a.kind === "error" && ++refused < 3) {
        await sleep(100);
        continue;
      }
      const started = await startServer(mode, t);
      if (ending) return;
      if (started.kind === "failed") {
        giveUp(started.why);
        return;
      }
      if (started.kind === "later") {
        const pause = Math.min(2e3, 250 * 2 ** Math.min(3, Math.floor(waitedMs / 500)));
        waitedMs += pause;
        if (waitedMs > t.startWaitMs) {
          giveUp(started.why);
          return;
        }
        await sleep(pause);
      } else if (started.kind === "again") {
        waitedMs += 150;
        if (waitedMs > t.startWaitMs * 2) {
          giveUp("no server came up on the socket");
          return;
        }
      } else if (++answering > ANSWERING_LOOKS) {
        giveUp("something answers on the socket but this session cannot connect to it");
        return;
      }
      refused = 0;
    }
  }
  const watchdog = setInterval(() => {
    if (phase !== "up" || link === null || state.idle()) {
      pingSentAt = null;
      return;
    }
    const now = Date.now();
    if (pingSentAt === null) {
      if (now - quietSince < t.pingAfterMs) return;
      pingSentAt = now;
      link.socket.write(JSON.stringify({ mb_relay: 1, ping: ++pingSeq }) + "\n");
      debug(`ping ${pingSeq} \u2014 no answer for ${now - quietSince}ms`);
      return;
    }
    if (now - pingSentAt < t.pingAfterMs) return;
    const stuck = link;
    pingSentAt = null;
    void endUnresponsiveServer(mode, stuck.serverPid).then(() => stuck.socket.destroy());
  }, Math.max(250, Math.min(5e3, t.pingAfterMs / 4)));
  watchdog.unref();
  const end = (code) => {
    if (ending) return;
    ending = true;
    link?.socket.destroy();
    process.exit(code);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    for (const line of clientSplit.push(chunk)) {
      if (line === "") continue;
      if (state.idle()) quietSince = Date.now();
      state.onClientLine(line);
      if (phase === "up") {
        toServer(line);
        continue;
      }
      pending.push(line);
      if (phase === "down") {
        if (retryTimer === null && Date.now() - lastAttemptAt >= 3e4) void connect();
        else failPending(downWhy);
      }
    }
  });
  process.stdin.on("end", () => end(0));
  process.stdout.on("error", () => end(0));
  process.on("SIGTERM", () => end(0));
  process.on("SIGINT", () => end(0));
  void connect();
}

// src/shared-mode.ts
import fs5 from "node:fs";
import path8 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// src/paths.ts
import os from "os";
import path7 from "path";
function superpowersDirOf(env) {
  if (env.MEMORY_BANK_CONFIG_DIR) return env.MEMORY_BANK_CONFIG_DIR;
  if (env.PERSONAL_SUPERPOWERS_DIR) return env.PERSONAL_SUPERPOWERS_DIR;
  if (env.XDG_CONFIG_HOME) return path7.join(env.XDG_CONFIG_HOME, "superpowers");
  return path7.join(env.HOME || os.homedir(), ".config", "superpowers");
}
function indexDirOf(env) {
  return path7.join(superpowersDirOf(env), "conversation-index");
}

// src/shared-mode.ts
var SHARED_SWITCH_FILE = "shared-server.off";
var SWITCH_OFF_RE = /^(0|false|off|no)$/i;
function sharedMode(o) {
  const local = (reason) => ({ kind: "session-local", reason });
  if (SWITCH_OFF_RE.test(o.env.MEMORY_BANK_SHARED_SERVER ?? "")) return local("switch-off");
  if ((o.platform ?? process.platform) === "win32") return local("windows");
  const entry = fileURLToPath3(o.entryUrl);
  const distDir = path8.dirname(entry);
  const serverEntry = path8.join(distDir, "shared-server.js");
  if (path8.extname(entry) !== ".js") return local("source-run");
  const serverEnv = serverEnvFor(o.env, o.cwd);
  const indexDir = serverEnv === null ? null : indexDirOf(serverEnv);
  if (indexDir !== null && fs5.existsSync(path8.join(indexDir, SHARED_SWITCH_FILE))) return local("switch-off-file");
  if (!fs5.existsSync(serverEntry)) return { kind: "broken", reason: "server-file-missing" };
  const version = o.version === void 0 ? ownPackageVersion() : o.version;
  if (!version) return { kind: "broken", reason: "no-version" };
  if (serverEnv === null || indexDir === null) return local("relative-path");
  const identity = sharedServerIdentity({ version, fingerprint: distFingerprint(distDir), serverEnv });
  const socketPath = sharedSocketPathIn(indexDir, version, identity);
  if (socketPath === null) return local("socket-path-too-long");
  return { kind: "shared", socketPath, indexDir, identity, version, serverEnv, serverEntry };
}

// src/mcp-server.ts
var WHY_SESSION_LOCAL = {
  "switch-off": "MEMORY_BANK_SHARED_SERVER is off",
  "switch-off-file": "shared-server.off is present in the index dir",
  windows: "not available on Windows",
  "source-run": "running from source \u2014 there is no compiled server to start",
  "relative-path": "a path setting is relative and this process has no working directory to resolve it against",
  "socket-path-too-long": "the index dir path is too long for a unix socket \u2014 a shorter MEMORY_BANK_CONFIG_DIR / XDG_CONFIG_HOME turns it on"
};
var WHY_BROKEN = {
  "server-file-missing": "dist/shared-server.js is missing next to dist/mcp-server.js",
  "no-version": "the plugin version (package.json next to dist/) cannot be read"
};
async function main() {
  const cwd = ownCwd();
  const mode = sharedMode({ entryUrl: import.meta.url, env: process.env, cwd });
  if (mode.kind === "broken") {
    console.error(`[memory-bank] this install is incomplete: ${WHY_BROKEN[mode.reason]}. This session has no memory-bank tools until it is repaired (reinstall or update the plugin); set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
    process.exit(1);
  }
  if (mode.kind === "shared") {
    const child = childEnvFor(process.env, cwd);
    if (child.dropped.length > 0) {
      console.error(`[memory-bank] these LLM settings of this session cannot be passed to the shared server (over the size limits, or a relative path with no working directory): ${child.dropped.join(", ")}. ask_avatar answers with an error in this session until they are shortened or unset; the other tools work. Set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
    }
    runRelay(mode, { cwd, env: child.env, envMissing: child.dropped, locale: ownLocale() });
    return;
  }
  console.error(`[memory-bank] shared server off: ${WHY_SESSION_LOCAL[mode.reason]} \u2014 this session runs its own server`);
  const entry = fileURLToPath4(import.meta.url);
  const sessionLocal = path9.join(path9.dirname(entry), `stdio-server${path9.extname(entry)}`);
  const { runStdioServer } = await import(pathToFileURL(sessionLocal).href);
  await runStdioServer();
}
main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
// memory-bank-bundle-stamp v1 inputs=a1de7d0c9e0956740addb32a73a8114cc3d42195b464189bfd51e1019fb6347b body=7d3773d9e8e5c9deec28a828bdbb0573656ac91f52fc2372940c644d273a3b04
