//! One question to the inject daemon. src/inject-protocol.ts describes the protocol and has the same names and numbers.
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ANSWER_WAIT: Duration = Duration::from_millis(3_000);
const WARMING_WAIT: Duration = Duration::from_millis(20_000);
const REQUEST_ENV: [&str; 9] = [
    "USER_PROMPT", "CWD", "SESSION_ID", "MEMORY_BANK_CLIENT", "CLAUDE_CODE_ENTRYPOINT",
    "MEMORY_BANK_INJECT_HEADLESS", "MEMORY_BANK_INJECT_CODEX", "MEMORY_BANK_DB_PATH", "TEST_DB_PATH",
];
const LONGEST_SOCKET_PATH: usize = if cfg!(target_os = "linux") { 107 } else { 103 };

pub struct Request {
    pub req_id: String,
    line: String,
}

impl Request {
    pub fn new(stdin: &[u8]) -> Request {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        let req_id = format!("{:x}-{:x}", std::process::id(), now.as_nanos());
        let env = REQUEST_ENV.iter().filter_map(|name| {
            let value = std::env::var_os(name)?;
            Some(format!("{}:{}", quoted(name), quoted(&value.to_string_lossy())))
        });
        let line = format!(
            "{{\"stdin\":{},\"env\":{{{}}},\"cwd\":{},\"req_id\":{},\"client_impl\":\"native\"}}\n",
            quoted(&String::from_utf8_lossy(stdin)),
            env.collect::<Vec<_>>().join(","),
            quoted(&std::env::current_dir().unwrap_or_default().to_string_lossy()),
            quoted(&req_id),
        );
        Request { req_id, line }
    }
}

fn quoted(text: &str) -> String {
    let mut json = String::from("\"");
    for c in text.chars() {
        match c {
            '"' | '\\' => json.extend(['\\', c]),
            '\0'..='\x1f' => json.push_str(&format!("\\u{:04x}", c as u32)),
            _ => json.push(c),
        }
    }
    json + "\""
}

pub struct Answer {
    pub block: Vec<u8>,
    conn: UnixStream,
}

impl Answer {
    pub fn delivered(mut self) {
        let _ = self.conn.write_all(b"delivered\n");
    }
}

enum Said {
    Warming,
    End(Result<Answer, &'static str>),
}

/// The block, or why there is none. The other thread does what can block, so no wait is longer than it says here.
pub fn ask(request: &Request, patience: Instant) -> Result<Answer, &'static str> {
    let socket = socket_path().ok_or("socket-path-too-long")?;
    let line = request.line.clone();
    let (tell, hear) = mpsc::channel();
    std::thread::spawn(move || {
        let end = talk(&socket, &line, &tell);
        let _ = tell.send(Said::End(end));
    });
    let mut until = patience.min(Instant::now() + ANSWER_WAIT);
    let mut is_warming = false;
    loop {
        match hear.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(Said::End(end)) => return end,
            Ok(Said::Warming) if is_warming => {} // a daemon that never gets ready must not hold the prompt
            Ok(Said::Warming) => {
                is_warming = true;
                until = patience.min(Instant::now() + WARMING_WAIT);
            }
            Err(_) => return Err("daemon-timeout"),
        }
    }
}

fn talk(socket: &str, request: &str, tell: &mpsc::Sender<Said>) -> Result<Answer, &'static str> {
    let mut conn = UnixStream::connect(socket).map_err(|_| "no-daemon")?;
    conn.write_all(request.as_bytes()).map_err(|_| "daemon-closed")?;
    let mut answer = BufReader::new(conn.try_clone().map_err(|_| "daemon-closed")?);
    loop {
        let mut line = String::new();
        answer.read_line(&mut line).map_err(|_| "daemon-closed")?;
        match line.strip_suffix('\n').ok_or("daemon-closed")?.split_once(' ') {
            None if line == "warming\n" => {
                let _ = tell.send(Said::Warming);
            }
            Some(("ok", bytes)) => {
                let length = bytes.parse().map_err(|_| "daemon-error")?;
                let mut block = Vec::new();
                answer.take(length).read_to_end(&mut block).map_err(|_| "daemon-closed")?;
                return if block.len() as u64 == length { Ok(Answer { block, conn }) } else { Err("daemon-closed") };
            }
            _ => return Err("daemon-error"),
        }
    }
}

/// Where the daemon of this version listens (injectSocketPathIn in src/version-guard.ts), when a name for it is short enough.
fn socket_path() -> Option<String> {
    let env = |name| std::env::var(name).unwrap_or_default();
    let folder = env("MEMORY_BANK_INDEX_DIR");
    let package = std::fs::read_to_string(env("MEMORY_BANK_PLUGIN_ROOT") + "/package.json").unwrap_or_default();
    let version = package.split_once("\"version\"").and_then(|(_, rest)| rest.split('"').nth(1)).filter(|version| {
        (1..=32).contains(&version.len()) && version.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
    });
    let versioned = version.map(|version| format!("{folder}/inject-daemon-{version}.sock"));
    let names = versioned.into_iter().chain([format!("{folder}/inject-daemon.sock")]);
    names.into_iter().find(|name| name.len() <= LONGEST_SOCKET_PATH)
}
