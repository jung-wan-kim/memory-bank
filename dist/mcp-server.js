#!/usr/bin/env node

// src/mcp-server.ts
import path10 from "node:path";
import { fileURLToPath as fileURLToPath3, pathToFileURL as pathToFileURL2 } from "node:url";

// src/session-context.ts
import path from "node:path";
var validSessionCwd = (value) => typeof value === "string" && path.isAbsolute(value) && !value.includes("\0") && Buffer.byteLength(value) <= 4096;
function validSessionLocale(value) {
  if (typeof value !== "string" || value.length > 64) return false;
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
  const { locale } = new Intl.DateTimeFormat().resolvedOptions();
  return validSessionLocale(locale) ? locale : null;
}

// src/relay.ts
import { spawn as spawn2 } from "node:child_process";
import fs7 from "node:fs";
import net2 from "node:net";
import path8 from "node:path";
import { pathToFileURL } from "node:url";

// src/node-abi.ts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path2 from "node:path";

// src/text.ts
var messageOf = (error) => error instanceof Error ? error.message : String(error);

// src/node-abi.ts
var PROBE_TIMEOUT_MS = 3e3;
function requiredNativeAbi(error) {
  const abi = /compiled against a different Node\.js version using\s+NODE_MODULE_VERSION (\d+)/.exec(messageOf(error))?.[1];
  return abi ? Number(abi) : null;
}
var namesIn = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
function candidateNodes(env = process.env, home = os.homedir(), root = "/") {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  const kegs = ["opt/homebrew/opt", "usr/local/opt"].flatMap((folder) => namesIn(path2.join(root, folder)).filter((name) => /^node(@\d+)?$/.test(name)).map((name) => path2.join(root, folder, name, "bin")));
  const managed = [[".nvm/versions/node", "bin"], [".volta/tools/image/node", "bin"], [".local/share/fnm/node-versions", "installation/bin"], [".asdf/installs/nodejs", "bin"]].flatMap(([folder, bin]) => namesIn(path2.join(home, folder)).map((version) => path2.join(home, folder, version, bin)));
  const folders = [...(env.PATH ?? "").split(path2.delimiter).filter(Boolean), ...kegs, ...managed, path2.join(root, "usr/local/bin"), path2.join(root, "usr/bin")];
  const nodes = [env.MEMORY_BANK_NODE ?? "", ...folders.map((folder) => path2.join(folder, exe))];
  return [...new Set(nodes)].filter((node) => node && fs.existsSync(node));
}
function abiOf(node) {
  const asked = spawnSync(node, ["-p", "process.versions.modules"], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
  return asked.status === 0 ? Number(asked.stdout) : null;
}
function nativeAbiMismatch() {
  try {
    const Database = createRequire(import.meta.url)("better-sqlite3");
    new Database(":memory:").close();
    return null;
  } catch (error) {
    return requiredNativeAbi(error);
  }
}
function mismatchInChild(root) {
  const look = "const D=require('module').createRequire(process.argv[1])('better-sqlite3'); new D(':memory:').close()";
  const { status, stderr } = spawnSync(process.execPath, ["-e", look, path2.join(root, "package.json")], { encoding: "utf8", timeout: 2 * PROBE_TIMEOUT_MS });
  return status === 0 ? null : requiredNativeAbi(stderr);
}
function compatibleNode(label, need = nativeAbiMismatch()) {
  if (need === null) return process.execPath;
  const node = candidateNodes().find((candidate) => candidate !== process.execPath && abiOf(candidate) === need);
  if (node) return node;
  console.error(`${label}: better-sqlite3 needs NODE_MODULE_VERSION ${need} but ${process.execPath} is ${process.versions.modules} and no installed node matches \u2014 set MEMORY_BANK_NODE to a node with ABI ${need}`);
  return null;
}
var compatibleNodeFor = (root, label) => compatibleNode(label, mismatchInChild(root));

// src/pid-lock.ts
import fs4 from "node:fs";
import path5 from "node:path";
import { randomUUID } from "node:crypto";

// src/paths.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
function superpowersDirOf(env) {
  return env.MEMORY_BANK_CONFIG_DIR || env.PERSONAL_SUPERPOWERS_DIR || path3.join(env.XDG_CONFIG_HOME || path3.join(env.HOME || os2.homedir(), ".config"), "superpowers");
}
var indexDirOf = (env) => path3.join(superpowersDirOf(env), "conversation-index");
function privateDir(dir) {
  fs2.mkdirSync(dir, { recursive: true, mode: 448 });
  return dir;
}
var getIndexDir = () => privateDir(indexDirOf(process.env));

// src/proc.ts
import { spawn, spawnSync as spawnSync2 } from "node:child_process";
import fs3 from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
var ps = (pid, ...fields) => spawnSync2("ps", ["-ww", ...fields.flatMap((field) => ["-o", `${field}=`]), "-p", String(pid)], {
  env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
  encoding: "utf8",
  timeout: 2e3
}).stdout?.trim() ?? "";
var commandLineOf = (pid) => ps(pid, "command");
function startedAfter(pid, time) {
  const [state, ...began] = ps(pid, "stat", "lstart").split(/ +/);
  return state.startsWith("Z") || Date.parse(`${began.join(" ")} UTC`) > time + 2e3;
}
function packageAt(dir) {
  try {
    const read2 = JSON.parse(fs3.readFileSync(path4.join(dir, "package.json"), "utf8"));
    return read2 && typeof read2 === "object" ? read2 : null;
  } catch {
    return null;
  }
}
function isProgram(url) {
  try {
    return fs3.realpathSync(process.argv[1]) === fs3.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
var INSTALL_DIR = path4.join(path4.dirname(fileURLToPath(import.meta.url)), "..");
function startDetached(program, args = [], { by = process.execPath, env, log } = {}) {
  if (process.env.MEMORY_BANK_SESSION_START_SPAWN === "0") {
    console.error(`would start ${program}`);
    return null;
  }
  const file = log ? fs3.openSync(log, "a", 384) : null;
  try {
    const stdio = file === null ? "ignore" : ["ignore", file, file];
    const child = spawn(by, [path4.join(INSTALL_DIR, program), ...args], { detached: true, stdio, windowsHide: true, env });
    child.on("error", (error) => console.error(`[memory-bank] ${program} could not be started: ${error.message}`));
    child.unref();
    return child;
  } finally {
    if (file !== null) fs3.closeSync(file);
  }
}

// src/pid-lock.ts
var UNNAMED_GRACE_MS = 6e4;
function read(lock) {
  const stat = fs4.statSync(lock);
  let text = "";
  try {
    text = fs4.readFileSync(stat.isDirectory() ? path5.join(lock, "pid") : lock, "utf8");
  } catch {
  }
  return { pid: Number(/\d+/.exec(text)?.[0] ?? 0), text, ageMs: Date.now() - stat.mtimeMs };
}
var isOwned = ({ pid, ageMs }) => pid === 0 ? Math.abs(ageMs) < UNNAMED_GRACE_MS : isRunning(pid) && !startedAfter(pid, Date.now() - ageMs);
function isHeld(lock) {
  try {
    return isOwned(read(lock));
  } catch {
    return false;
  }
}
var ownName = (lock) => `${lock}.${randomUUID()}.tmp`;
var TAKEN = ["EEXIST", "ENOTEMPTY", "ENOTDIR"];
function create(lock, { text = String(process.pid), directory }) {
  if (fs4.existsSync(lock)) return false;
  const own = ownName(lock);
  if (directory) fs4.mkdirSync(own, { mode: 448 });
  fs4.writeFileSync(directory ? path5.join(own, "pid") : own, text, { mode: 384 });
  try {
    if (directory) fs4.renameSync(own, lock);
    else fs4.linkSync(own, lock);
    return true;
  } catch (error) {
    if (TAKEN.includes(error.code ?? "") || fs4.existsSync(lock)) return false;
    throw error;
  } finally {
    fs4.rmSync(own, { recursive: true, force: true });
  }
}
function remove(lock) {
  const gone = ownName(lock);
  fs4.renameSync(lock, gone);
  fs4.rmSync(gone, { recursive: true, force: true });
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
    privateDir(path5.dirname(lock));
    for (let look = 0; look < 2; look++) {
      if (create(lock, options)) return mine;
      let holder;
      try {
        holder = read(lock);
      } catch {
        continue;
      }
      if (isOwned(holder)) return { acquired: false, holder };
      return takeOver(lock, holder.pid, options) ? { ...mine, wasLeft: true } : { acquired: false };
    }
    return { acquired: false };
  } catch (error) {
    return { acquired: false, problem: messageOf(error) };
  }
}

// src/shared-identity.ts
import crypto from "node:crypto";
import fs5 from "node:fs";
import path6 from "node:path";

// src/version-guard.ts
var WEDGED_AFTER_MS = 6 * 60 * 60 * 1e3;
var MAX_UNIX_SOCKET_PATH_BYTES = process.platform === "linux" ? 107 : 103;

// src/shared-identity.ts
var KINDS = [
  [null, /^(CLAUDE_CODE_(SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN|SSE_PORT)|CLAUDE_(PROJECT_DIR|PLUGIN_ROOT|PLUGIN_DATA|ENV_FILE))$/],
  [null, /^MEMORY_BANK_(SHARED_SERVER$|INJECT_REQ_ID$|RELAY_|WRAPPER_)/],
  ["passthrough", /^(PATH|USER|LOGNAME|SHELL|TMPDIR)$/],
  ["identity", /^(MEMORY_BANK_|TEST_)/],
  ["identity", /^(HOME|XDG_CONFIG_HOME|PERSONAL_SUPERPOWERS_DIR|CONVERSATION_SEARCH_EXCLUDE_PROJECTS|TZ)$/],
  ["identity", /^(HTTPS_PROXY|HTTP_PROXY|NO_PROXY|ALL_PROXY|https_proxy|http_proxy|no_proxy|all_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/],
  ["child", /^(ANTHROPIC_|_?CLAUDE_|DISABLE_|ENABLE_|(CLAUDECODE|API_TIMEOUT_MS|MAX_THINKING_TOKENS)$)/],
  ["child", /^(LANG|LC_(ALL|MESSAGES|TIME|NUMERIC|CTYPE|COLLATE))$/],
  // Where the account of a cloud provider comes from, and how its endpoint is reached.
  ["child", /^(AWS_|GOOGLE_|CLOUD_ML_|VERTEX_|CLOUDSDK_|GCLOUD_|GCE_METADATA_|AZURE_|IDENTITY_|IMDS_|MSI_|MSAL_)/],
  ["child", /^(METADATA_SERVER_DETECTION|DETECT_GCP_RETRIES|NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_SYSTEM_CA|NODE_USE_ENV_PROXY)$/]
];
var serverEnvKind = (name) => KINDS.find(([, names]) => names.test(name))?.[0] ?? null;
var IS_PATH = /(_DIR|_FILE|_PATH|^XDG_CONFIG_HOME|^NODE_EXTRA_CA_CERTS|^CLOUDSDK_CONFIG|^GOOGLE_APPLICATION_CREDENTIALS|^AWS_CA_BUNDLE)$/;
function variablesOf(kind, env, cwd) {
  const found = {};
  const lost = [];
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (value === void 0 || serverEnvKind(name) !== kind) continue;
    if (!IS_PATH.test(name) || value === "" || path6.isAbsolute(value)) found[name] = value;
    else if (cwd === null) lost.push(name);
    else found[name] = path6.resolve(cwd, value);
  }
  return { found, lost };
}
function childEnvFor(env, cwd) {
  const { found, lost } = variablesOf("child", env, cwd);
  return { env: found, dropped: lost };
}
function serverEnvFor(env, cwd) {
  const { found, lost } = variablesOf("identity", env, cwd);
  return lost.length > 0 ? null : found;
}
var spawnEnvFor = (env, serverEnv) => ({ ...serverEnv, ...variablesOf("passthrough", env, null).found });
var sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
function distFingerprint(distDir) {
  const names = fs5.readdirSync(distDir).filter((name) => name.endsWith(".js")).sort();
  return sha256(JSON.stringify(names.map((name) => [name, digestOf(path6.join(distDir, name))])));
}
function digestOf(file) {
  const { ino, size, mtimeNs, ctimeNs } = fs5.statSync(file, { bigint: true });
  const state = [file, ino, size, mtimeNs, ctimeNs].join();
  if (!digests.has(state)) digests.set(state, sha256(fs5.readFileSync(file)));
  return digests.get(state);
}
var digests = /* @__PURE__ */ new Map();
function sharedServerIdentity({ version, fingerprint, serverEnv }) {
  const env = Object.keys(serverEnv).sort().map((name) => [name, serverEnv[name]]);
  return sha256(JSON.stringify({ v: version, f: fingerprint, env }));
}
function sharedSocketPathIn(indexDir, version, identity, maxBytes = MAX_UNIX_SOCKET_PATH_BYTES) {
  if (!/^[0-9A-Za-z.+-]{1,32}$/.test(version)) return null;
  const file = path6.join(indexDir, `mb-shared-${version}-${identity.slice(0, 8)}.sock`);
  return Buffer.byteLength(file) <= maxBytes ? file : null;
}
var sharedPidPath = (socketPath) => socketPath.replace(/\.sock$/, ".pid");
var sharedLockPath = (socketPath) => socketPath.replace(/\.sock$/, ".lock");
var sharedServerArg = (identity) => `--mb-shared=${identity.slice(0, 8)}`;

// src/shared-mode.ts
import fs6 from "node:fs";
import path7 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var SHARED_SWITCH_FILE = "shared-server.off";
function sharedMode({ entryUrl, env, cwd, platform = process.platform }) {
  const local = (reason) => ({ kind: "session-local", reason });
  if (/^(0|false|off|no)$/i.test(env.MEMORY_BANK_SHARED_SERVER ?? "")) return local("switch-off");
  if (platform === "win32") return local("windows");
  const entry = fileURLToPath2(entryUrl);
  if (path7.extname(entry) !== ".js") return local("source-run");
  const serverEnv = serverEnvFor(env, cwd);
  const indexDir = serverEnv && indexDirOf(serverEnv);
  if (indexDir && fs6.existsSync(path7.join(indexDir, SHARED_SWITCH_FILE))) return local("switch-off-file");
  const distDir = path7.dirname(entry);
  const serverEntry = path7.join(distDir, "shared-server.js");
  if (!fs6.existsSync(serverEntry)) return { kind: "broken", reason: "server-file-missing" };
  const version = packageAt(path7.join(distDir, ".."))?.version;
  if (typeof version !== "string" || version === "") return { kind: "broken", reason: "no-version" };
  if (!serverEnv || !indexDir) return local("relative-path");
  const identity = sharedServerIdentity({ version, fingerprint: distFingerprint(distDir), serverEnv });
  const socketPath = sharedSocketPathIn(indexDir, version, identity);
  if (socketPath === null) return local("socket-path-too-long");
  return { kind: "shared", socketPath, indexDir, identity, version, serverEnv, serverEntry };
}

// src/shared-protocol.ts
var CONTROL_PREFIX = '{"mb_relay":';
var EXIT_CANNOT_RUN = 69;
var EXIT_INSTALL = 70;
var EXIT_NAME_TAKEN = 76;
var EXIT_OTHER_CODE = 77;
var EXIT_OTHER_NODE = 78;
function positiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// src/wrapper-core.ts
var LineSplitter = class {
  constructor(max = Infinity) {
    this.max = max;
  }
  line = "";
  /** A line was longer than `max`: nothing of it came out, and nothing after it will. */
  tooLong = false;
  /** The lines this chunk ends. */
  push(chunk) {
    const lines = [];
    const parts = chunk.split("\n");
    for (const [i, part] of parts.entries()) {
      this.tooLong ||= this.line.length + part.length > this.max;
      if (this.tooLong) return lines;
      this.line += part;
      if (i === parts.length - 1) return lines;
      lines.push(this.line);
      this.line = "";
    }
    return lines;
  }
};
function onLines(stream, handle, max) {
  const splitter = new LineSplitter(max);
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    for (const line of splitter.push(chunk)) if (line !== "") handle(line);
    if (splitter.tooLong) stream.destroy();
  });
}
function parse(line) {
  try {
    return JSON.parse(line) ?? {};
  } catch {
    return {};
  }
}
var isId = (id) => typeof id === "string" || typeof id === "number";
var isInitialized = ({ result }) => typeof result?.protocolVersion === "string" && typeof result.serverInfo?.name === "string" && typeof result.serverInfo.version === "string" && typeof result.capabilities === "object" && result.capabilities !== null && !Array.isArray(result.capabilities);
var failure = (id, code, message) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
var LastingSession = class {
  constructor(toClient) {
    this.toClient = toClient;
  }
  /** The client has an answer to its `initialize`. */
  greeted = false;
  /** The server is being given the handshake again; the client's own lines wait. */
  replaying = false;
  send = null;
  initialize = null;
  initialized = null;
  /** Requests the server has and still owes an answer. */
  owed = /* @__PURE__ */ new Set();
  /** Lines no server has got. */
  held = [];
  /** Why there is no server, once that is known. */
  why = null;
  quietSince = 0;
  onRefused = null;
  fromClient(line) {
    const { id, method, params } = parse(line);
    const item = isId(id) && method !== void 0 ? { id, line } : { line };
    if (method === "initialize" && item.id !== void 0) {
      this.initialize = { id: item.id, line };
      this.initialized = null;
      this.greeted = false;
    }
    const ready = this.send !== null && !this.replaying;
    if (method === "notifications/initialized") {
      this.initialized = line;
      if (this.greeted && !ready) return;
    }
    if (method === "notifications/cancelled") {
      this.owed.delete(params?.requestId);
      this.held = this.held.filter((h) => h.id === void 0 || h.id !== params?.requestId);
    }
    if (ready) return this.pass(item);
    this.held.push(item);
    if (this.why === null) return;
    this.unavailable(this.why);
    if (item.id !== void 0) this.onRefused?.();
  }
  /** There is a server: `send` gives it a line. */
  connected(send) {
    this.send = send;
    this.why = null;
    this.heard();
    this.replaying = this.greeted;
    if (this.replaying) send(this.initialize.line);
    else this.release();
  }
  /** A line of the server. False when the server did not take the handshake it was given again. */
  fromServer(line) {
    this.heard();
    const message = parse(line);
    const isAnswer = isId(message.id) && message.method === void 0;
    if (this.replaying) {
      if (!isAnswer || message.id !== this.initialize.id) return true;
      if (!isInitialized(message)) return false;
      this.goOn();
      return true;
    }
    if (isAnswer) {
      if (!this.owed.delete(message.id)) return true;
      if (message.id === this.initialize?.id) this.greeted = true;
    }
    this.toClient(line);
    return true;
  }
  /** The handshake is over, as far as this server goes. */
  goOn() {
    this.replaying = false;
    if (this.initialized !== null) this.send(this.initialized);
    this.release();
  }
  /** The server is gone. What it did not get waits for the next one, the client's first `initialize` too. */
  lost() {
    this.send = null;
    this.replaying = false;
    for (const id of this.owed) {
      if (id === this.initialize?.id) this.held.unshift(this.initialize);
      else this.toClient(failure(id, -32001, "memory-bank server restarted; in-flight request aborted \u2014 please retry"));
    }
    this.owed.clear();
  }
  /** No server can be had for now: what waits is answered, and so is what comes until there is one. */
  unavailable(why) {
    this.why = why;
    for (const { id } of this.held.splice(0)) {
      if (id === void 0) continue;
      if (id === this.initialize?.id) this.greeted = true;
      this.toClient(failure(id, -32003, `memory-bank: the shared server is not available (${why}) \u2014 the call was not run; retry shortly`));
    }
  }
  /** Leave it without a server for a while, longer each time; after many times until somebody asks. */
  async rest(why, times) {
    this.unavailable(why);
    const asked = new Promise((resolve) => {
      this.onRefused = resolve;
    });
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(3e4, 1e3 * 2 ** (times - 1)));
    });
    if (times > 10) await asked;
  }
  idle() {
    return this.owed.size === 0 && this.held.length === 0 && !this.replaying;
  }
  /** How long the server has said nothing while it owed an answer. */
  silentFor(now) {
    return this.owed.size === 0 ? 0 : now - this.quietSince;
  }
  heard() {
    this.quietSince = Date.now();
  }
  release() {
    for (const item of this.held.splice(0)) this.pass(item);
  }
  pass({ id, line }) {
    if (id !== void 0) {
      if (this.owed.size === 0) this.heard();
      this.owed.add(id);
    }
    this.send(line);
  }
};

// src/supervisor.ts
var REPAIRS = ["install", "rebuild"];
var MAX_FAILURES = 5;
var STABLE_MS = 1e4;
var KILL_AFTER_MS = 3e3;
var LEAVE_WITHIN_MS = 5e3;
var isCrash = (signal) => signal !== null && ["SIGSEGV", "SIGBUS", "SIGILL", "SIGABRT", "SIGTRAP", "SIGFPE"].includes(signal);
function afterEnd({ code, signal, failures, repairs, greeted }) {
  const broken = code === EXIT_INSTALL || isCrash(signal);
  if (broken && repairs < REPAIRS.length) return REPAIRS[repairs];
  if (broken || code === EXIT_CANNOT_RUN || failures > MAX_FAILURES) return greeted ? "stay" : "leave";
  return "start";
}
var Supervisor = class {
  constructor(session, machine) {
    this.session = session;
    this.machine = machine;
  }
  version = null;
  startedAt = 0;
  /** Null while there is no server: one has ended and the next has not begun. */
  stopServer = null;
  changing = false;
  leavingWith = null;
  failures = 0;
  repairs = 0;
  start() {
    const version = this.machine.versionOnDisk();
    if (version !== this.version) this.repairs = 0;
    this.version = version;
    this.startedAt = Date.now();
    try {
      const relay = this.machine.join((code) => void this.ended({ code, signal: null }));
      this.stopServer = relay ? () => {
        relay.stop();
        void this.ended({ code: 0, signal: null });
      } : this.startChild();
    } catch (error) {
      this.machine.say(`the server cannot be started: ${messageOf(error)}`);
      void this.ended({ code: 1, signal: null });
    }
  }
  /** Change to the code of an update, once it is on disk and no call is running. */
  changeToUpdate() {
    const version = this.machine.versionOnDisk();
    if (version === null || version === this.version || !this.stopServer || !this.session.idle()) return;
    this.changing = true;
    this.session.lost();
    this.stopServer();
  }
  /** The session is over. */
  leave(code) {
    if (this.leavingWith !== null) return;
    this.leavingWith = code;
    setTimeout(() => this.machine.exit(code), LEAVE_WITHIN_MS);
    if (this.stopServer) this.stopServer();
    else this.machine.exit(code);
  }
  startChild() {
    const child = this.machine.spawnServer();
    child.on("error", (error) => this.machine.say(`the server cannot be started: ${error.message}`));
    const { stdin, stdout } = child;
    if (!stdin || !stdout) throw new Error("no pipes");
    const kill = () => {
      child.kill("SIGKILL");
    };
    stdin.on("error", () => {
    });
    child.on("exit", () => {
      setTimeout(() => stdout.destroy(), 1e3).unref();
    });
    child.on("close", (code, signal) => {
      clearTimeout(hangs);
      void this.ended({ code, signal });
    });
    onLines(stdout, (line) => {
      if (!this.session.fromServer(line)) this.session.goOn();
    });
    this.session.connected((line) => {
      stdin.write(`${line}
`);
    });
    const hangs = setTimeout(() => {
      if (!this.session.replaying) return;
      this.machine.say("replay handshake timed out \u2014 killing hung server");
      kill();
    }, this.machine.replayWithinMs);
    return () => {
      child.kill("SIGTERM");
      setTimeout(kill, KILL_AFTER_MS).unref();
    };
  }
  async ended(end) {
    this.stopServer = null;
    this.session.lost();
    if (this.leavingWith !== null) return this.machine.exit(this.leavingWith);
    if (this.changing) {
      this.changing = false;
      this.machine.say(`live-swapping server ${this.version} -> ${this.machine.versionOnDisk()} (no session restart)`);
      return this.start();
    }
    const ran = Date.now() - this.startedAt;
    if (ran >= STABLE_MS) this.failures = 0;
    this.failures++;
    const next = afterEnd({ ...end, failures: this.failures, repairs: this.repairs, greeted: this.session.greeted });
    const how = `code=${end.code} signal=${end.signal}`;
    const why = `the server ended ${ran}ms after its start, ${how}`;
    if (next === "leave") {
      this.session.unavailable(why);
      return this.leave(end.code || 1);
    }
    if (next === "install" || next === "rebuild") {
      this.repairs++;
      this.machine.say(`server died ${ran}ms after spawn (${how}) \u2014 rescue attempt`);
      if (this.session.greeted) this.session.unavailable(`${why}; npm ${next} is to repair that`);
      await this.machine.npm(next, "startup crash rescue");
    } else {
      this.machine.say(`server crashed (${how}) \u2014 respawning with handshake replay`);
      if (next === "stay") {
        process.env.MEMORY_BANK_RELAY_YOUNG_MS = "1";
        await this.session.rest(why, this.failures);
      } else if (this.failures > 1) await new Promise((resolve) => {
        setTimeout(resolve, 250 * 2 ** this.failures);
      });
    }
    if (this.leavingWith === null) this.start();
  }
};

// src/unix-socket.ts
import net from "node:net";
var PROBE_TIMEOUT_MS2 = 500;
var REFUSALS = { ECONNREFUSED: "dead", ENOENT: "absent" };
function probeSocket(p) {
  return new Promise((resolve) => {
    const probe = net.connect(p);
    const say2 = (answer) => {
      probe.destroy();
      resolve(answer);
    };
    probe.setTimeout(PROBE_TIMEOUT_MS2, () => say2("unknown"));
    probe.once("connect", () => say2("alive"));
    probe.on("error", (error) => say2(REFUSALS[error.code ?? ""] ?? "unknown"));
  });
}

// src/relay.ts
var relayTimes = (env) => ({
  /** A relay younger than this that gets no server gives up. An older one goes on trying, unless npm or other code can help. */
  youngMs: positiveMs(env.MEMORY_BANK_RELAY_YOUNG_MS, 8e3),
  helloMs: positiveMs(env.MEMORY_BANK_RELAY_HELLO_MS, 1e4),
  startWaitMs: positiveMs(env.MEMORY_BANK_RELAY_START_WAIT_MS, 3e4),
  /** A server that owes an answer and says nothing for this long is pinged, and ended when it is silent for as long again. */
  pingAfterMs: positiveMs(env.MEMORY_BANK_RELAY_PING_AFTER_MS, 3e4),
  /** A connection that ends sooner counts as a server that ended right after it started. */
  stableMs: positiveMs(env.MEMORY_BANK_RELAY_STABLE_MS, 1e4)
});
var answersWithinMs = (t) => 3 * t.startWaitMs + t.helloMs + 1e4;
var giveUp = (why, code = EXIT_CANNOT_RUN) => ({ why, code });
var sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
var say = (text) => console.error(`[memory-bank relay] ${text}`);
var LOG_MAX_BYTES = 1024 * 1024;
var Relay = class {
  constructor(mode, hello, session, ended) {
    this.mode = mode;
    this.hello = hello;
    this.session = session;
    this.ended = ended;
    this.log = path8.join(mode.indexDir, "logs", "shared-server.log");
    this.run().catch((error) => {
      say(`stopped: ${messageOf(error)}`);
      this.stop();
      ended(1);
    });
  }
  t = relayTimes(process.env);
  began = Date.now();
  log;
  debug = process.env.MEMORY_BANK_RELAY_DEBUG === "1" ? say : () => {
  };
  node = process.execPath;
  socket = null;
  stopped = false;
  stop() {
    this.stopped = true;
    this.socket?.destroy();
  }
  async run() {
    let failures = 0;
    let quickDeaths = 0;
    while (!this.stopped) {
      const link = await this.connect().catch((error) => giveUp(messageOf(error)));
      if (this.stopped) return;
      if ("why" in link) {
        if (link.code !== EXIT_CANNOT_RUN || Date.now() - this.began < this.t.youngMs) {
          say(`cannot start the shared server: ${link.why}. Log: ${this.log}. This session has no memory-bank tools until it starts; set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
          return this.ended(link.code);
        }
        await this.rest(link.why, ++failures);
      } else {
        failures = 0;
        const connectedAt = Date.now();
        await this.serve(link);
        if (this.stopped) return;
        const quick = this.session.replaying || Date.now() - connectedAt < this.t.stableMs;
        this.session.lost();
        quickDeaths = quick ? quickDeaths + 1 : 0;
        if (quickDeaths >= 2) {
          await this.rest("the shared server keeps ending right after it starts", quickDeaths);
        } else say("the shared server went away \u2014 reconnecting");
      }
      if (this.codeChanged()) return this.ended(EXIT_OTHER_CODE);
    }
  }
  /** A relay talks to the server of its own code only. When other code is on disk, whoever started this one starts that. */
  codeChanged() {
    const now = sharedMode({ entryUrl: pathToFileURL(this.mode.serverEntry).href, env: process.env, cwd: this.hello.cwd });
    return now.kind === "shared" && now.identity !== this.mode.identity;
  }
  rest(why, times) {
    say(`no shared server (${why}) \u2014 calls are answered with an error until one starts. Log: ${this.log}`);
    return this.session.rest(`${why}; log: ${this.log}`, times);
  }
  async connect() {
    let silent = 0;
    let hungUp = 0;
    let wereEnded = 0;
    const until = Date.now() + 2 * this.t.startWaitMs;
    for (let pause = 100; Date.now() <= until; ) {
      const greeting = await this.greet();
      if (typeof greeting === "object" || this.stopped) return greeting;
      if (greeting === "silent") {
        if (++silent > 2 || !await this.endServer(this.pidOnFile())) return giveUp("a process holds the socket but does not answer");
        continue;
      }
      if (greeting === "hung up" && ++hungUp > 5) return giveUp("something answers on the socket but this session cannot connect to it");
      const outcome = await this.startServer();
      if (typeof outcome === "object" && (!outcome.wasEnded || ++wereEnded > 2)) return outcome;
      if (outcome === "answers") continue;
      await sleep(pause);
      pause = Math.min(1e3, pause * 1.5);
    }
    return giveUp("no server came up on the socket");
  }
  /** Connect and say which session this is. Nothing of the client's goes out before the server took that. */
  greet() {
    return new Promise((resolve) => {
      const socket = net2.connect(this.mode.socketPath);
      this.socket = socket;
      let accepted = false;
      const closed = new Promise((done) => {
        socket.once("close", () => done());
      });
      const settle = (greeting) => {
        clearTimeout(timer);
        resolve(greeting);
        if (!accepted) socket.destroy();
      };
      const timer = setTimeout(() => settle("silent"), this.t.helloMs);
      socket.on("error", () => settle("nobody"));
      socket.on("close", () => settle("hung up"));
      socket.once("connect", () => {
        const { identity, version } = this.mode;
        const hello = { mb_relay: 1, identity, version, pid: process.pid, ...this.hello };
        socket.write(`${JSON.stringify(hello)}
`);
      });
      onLines(socket, (line) => {
        if (socket.destroyed) return;
        if (accepted) return this.fromServer(socket, line);
        const pid = this.pidIn(line);
        if (typeof pid === "object") return settle(pid);
        accepted = true;
        this.debug(`connected to shared server ${pid}${this.session.greeted ? " \u2014 replaying the handshake" : ""}`);
        this.session.connected((next) => {
          socket.write(`${next}
`);
        });
        settle({ socket, pid, closed });
      });
    });
  }
  /** The pid of the server that took the hello, or why there is no point in asking again. */
  pidIn(line) {
    let reply = null;
    try {
      reply = JSON.parse(line);
    } catch {
    }
    if (reply?.mb_relay === 1 && reply.ok === false) return giveUp(`the shared server refused this session (${reply.error})`);
    const { ok, version, pid = 0 } = reply ?? {};
    if (reply?.mb_relay === 1 && ok === true && version === this.mode.version && Number.isSafeInteger(pid) && pid >= 1) return pid;
    return giveUp("a process that is not a memory-bank shared server answers on the socket");
  }
  fromServer(socket, line) {
    if (line.startsWith(CONTROL_PREFIX)) this.session.heard();
    else if (!this.session.fromServer(line)) socket.destroy();
  }
  /** Until the connection ends. A server that hangs still holds it: only its silence shows. */
  async serve({ socket, pid, closed }) {
    const connectedAt = Date.now();
    let pingedAt = null;
    const watch = setInterval(() => {
      const now = Date.now();
      const silentMs = this.session.silentFor(now);
      if (this.session.replaying) {
        if (now - connectedAt >= this.t.helloMs) socket.destroy();
      } else if (silentMs < this.t.pingAfterMs) pingedAt = null;
      else if (pingedAt === null) {
        pingedAt = now;
        socket.write(`${CONTROL_PREFIX}1,"ping":${now}}
`);
        this.debug(`ping \u2014 no answer for ${silentMs}ms`);
      } else if (now - pingedAt >= this.t.pingAfterMs) {
        clearInterval(watch);
        void this.endServer(pid).then(() => socket.destroy());
      }
    }, Math.max(250, Math.min(5e3, this.t.pingAfterMs / 4)));
    await closed;
    clearInterval(watch);
  }
  pidOnFile() {
    try {
      return Number(fs7.readFileSync(sharedPidPath(this.mode.socketPath), "utf8"));
    } catch {
      return 0;
    }
  }
  /** End a server that does not answer. False when that pid is not this server: it may have been given to anything. */
  async endServer(pid) {
    const command = pid > 1 ? commandLineOf(pid) : "";
    if (!command.includes("shared-server.js") || !command.includes(sharedServerArg(this.mode.identity))) return false;
    say(`shared server ${pid} does not answer \u2014 ending it`);
    for (const [signal, patienceMs] of [["SIGTERM", 2e3], ["SIGKILL", 1e3]]) {
      try {
        process.kill(pid, signal);
      } catch {
        return true;
      }
      for (const until = Date.now() + patienceMs; Date.now() < until && isRunning(pid); ) await sleep(50);
    }
    return true;
  }
  /** Start a server, unless another relay is at it, and wait until it answers. */
  async startServer() {
    const { socketPath } = this.mode;
    const lock = takeLock(sharedLockPath(socketPath));
    if (!lock.acquired) {
      if (lock.problem) return giveUp(`the index dir cannot be written: ${lock.problem}`);
      if ((lock.holder?.ageMs ?? 0) < this.t.startWaitMs + 15e3) return "later";
    }
    try {
      if (await probeSocket(socketPath) === "alive") return "answers";
      const server = this.spawnServer();
      const ended = new Promise((resolve) => {
        server.once("error", (error) => resolve(giveUp(`the server process cannot be started: ${error.message}`)));
        server.once("exit", (code, signal) => resolve(this.whyEnded(code, signal)));
      });
      const startedAt = Date.now();
      for (let waited = 0; waited < this.t.startWaitMs; waited = Date.now() - startedAt) {
        const outcome = await Promise.race([ended, sleep(20 + waited / 20)]);
        if (outcome !== void 0) return outcome;
        if (await probeSocket(socketPath) === "alive") return "answers";
      }
      server.kill("SIGKILL");
      return giveUp(`the server did not answer within ${this.t.startWaitMs}ms of being started`);
    } finally {
      if (lock.acquired) lock.release();
    }
  }
  whyEnded(code, signal) {
    if (code === EXIT_NAME_TAKEN) return "later";
    if (code === EXIT_OTHER_NODE) {
      const node = compatibleNodeFor(INSTALL_DIR, "memory-bank relay");
      if (node === null || node === this.node) return giveUp("no installed node can load better-sqlite3", EXIT_INSTALL);
      this.node = node;
      return "later";
    }
    const why = `the server exited during start-up (${signal ?? `code ${code}`})`;
    if (code === EXIT_INSTALL || code === EXIT_OTHER_CODE) return giveUp(why, code);
    if (isCrash(signal)) return giveUp(why, EXIT_INSTALL);
    return { why, code: EXIT_CANNOT_RUN, wasEnded: signal !== null || code === 0 };
  }
  /** Detached, in the index dir and with the settings of a server only: nothing of it belongs to this session. */
  spawnServer() {
    const { indexDir, serverEntry, identity, serverEnv } = this.mode;
    privateDir(path8.dirname(this.log));
    if ((fs7.statSync(this.log, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) fs7.renameSync(this.log, `${this.log}.old`);
    const log = fs7.openSync(this.log, "a", 384);
    try {
      const server = spawn2(this.node, [serverEntry, sharedServerArg(identity)], {
        cwd: indexDir,
        detached: true,
        stdio: ["ignore", log, log],
        env: spawnEnvFor(process.env, serverEnv)
      });
      server.unref();
      return server;
    } finally {
      fs7.closeSync(log);
    }
  }
};

// src/npm.ts
import fs8 from "node:fs";
import path9 from "node:path";
import { setTimeout as sleep2 } from "node:timers/promises";
var npmLock = (folder) => path9.join(folder, ".npm.lock");
async function npmThatGoesOn(folder, what, why, say2) {
  try {
    const lock = npmLock(folder);
    if (isHeld(lock)) {
      say2("npm is at work here already: waiting for it");
      do
        await sleep2(250);
      while (isHeld(lock));
      if (!fs8.existsSync(lock)) return true;
    }
    const log = path9.join(privateDir(path9.join(getIndexDir(), "logs")), "npm.log");
    say2(`npm ${what} (${why}) runs in the background and goes on when this session ends, log: ${log}`);
    const child = startDetached("scripts/deps-heal.js", [folder, what, why], { log });
    child?.ref();
    const code = child && await new Promise((resolve) => {
      child.on("close", resolve);
    });
    say2(code === 0 ? `npm ${what} done.` : `npm ${what} FAILED.`);
    return code === 0;
  } catch (error) {
    say2(`npm ${what} cannot be started: ${messageOf(error)}`);
    return false;
  }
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
var modeOfThisSession = () => sharedMode({ entryUrl: import.meta.url, env: process.env, cwd: ownCwd() });
function joinSharedServer(mode, session, ended) {
  const cwd = ownCwd();
  const child = childEnvFor(process.env, cwd);
  if (child.dropped.length > 0) {
    console.error(`[memory-bank] these LLM settings of this session cannot be passed to the shared server (a relative path and no working directory): ${child.dropped.join(", ")}. ask_avatar answers with an error in this session until they are absolute or unset; the other tools work. Set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
  }
  return new Relay(mode, { cwd, env: child.env, envMissing: child.dropped, locale: ownLocale() }, session, ended);
}
async function main() {
  const mode = modeOfThisSession();
  if (mode.kind === "broken") {
    console.error(`[memory-bank] this install is incomplete: ${WHY_BROKEN[mode.reason]}. This session has no memory-bank tools until it is repaired (reinstall or update the plugin); set MEMORY_BANK_SHARED_SERVER=0 to run a server per session instead.`);
    process.exit(EXIT_CANNOT_RUN);
  }
  if (mode.kind === "shared") {
    const session = new LastingSession((line) => {
      process.stdout.write(`${line}
`);
    });
    joinSharedServer(mode, session, (code) => process.exit(code));
    onLines(process.stdin, (line) => session.fromClient(line));
    process.stdin.on("end", () => process.exit(0));
    process.stdout.on("error", () => process.exit(0));
    for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
    return;
  }
  console.error(`[memory-bank] shared server off: ${WHY_SESSION_LOCAL[mode.reason]} \u2014 this session runs its own server`);
  const entry = fileURLToPath3(import.meta.url);
  const sessionLocal = pathToFileURL2(path10.join(path10.dirname(entry), `stdio-server${path10.extname(entry)}`));
  const { runStdioServer } = await import(sessionLocal.href);
  await runStdioServer();
}
if (isProgram(import.meta.url)) {
  main().catch((error) => {
    console.error("Server error:", error);
    process.exit(EXIT_INSTALL);
  });
}
export {
  INSTALL_DIR,
  LastingSession,
  Supervisor,
  answersWithinMs,
  compatibleNodeFor,
  joinSharedServer,
  modeOfThisSession,
  npmLock,
  npmThatGoesOn,
  onLines,
  packageAt,
  positiveMs,
  relayTimes
};
