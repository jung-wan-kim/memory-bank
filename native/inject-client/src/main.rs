//! The client of the UserPromptSubmit hook: passes what the hook got on to the inject daemon, prints the block that comes
//! back and tells the daemon that it is out. It knows no rule about prompts (src/inject-protocol.ts); when no daemon
//! answers, scripts/inject-context.js takes over with the same input.
//!
//! hooks/inject-context.sh starts it with MEMORY_BANK_PLUGIN_ROOT and MEMORY_BANK_INDEX_DIR, and only when it was built
//! from the sources the plugin has.

mod daemon;
mod fallback;

use std::io::{IsTerminal, Read, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const STDIN_WAIT: Duration = Duration::from_millis(2_000);

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--src-hash") {
        return println!("{}", option_env!("MEMORY_BANK_INJECT_CLIENT_SRC_HASH").unwrap_or("unpinned"));
    }
    let started = Instant::now();
    let patience = started + fallback::patience();
    let raw = read_stdin(patience.min(started + STDIN_WAIT));
    let meta = daemon::Request::new(&raw);
    match daemon::ask(&meta, patience) {
        Ok(answer) => deliver(answer),
        Err(reason) => fallback::exec_node(reason, &meta.req_id, &raw, started.elapsed()),
    }
}

/// stdin to its end, or what has arrived by `until`; nothing from a terminal.
fn read_stdin(until: Instant) -> Vec<u8> {
    let mut text = Vec::new();
    if std::io::stdin().is_terminal() {
        return text;
    }
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut chunk = [0; 65_536];
        while let Ok(length @ 1..) = std::io::stdin().read(&mut chunk) {
            let _ = send.send(chunk[..length].to_vec());
        }
    });
    while let Ok(chunk) = receive.recv_timeout(until.saturating_duration_since(Instant::now())) {
        text.extend(chunk);
    }
    text
}

/// Only what the host took counts as shown.
fn deliver(answer: daemon::Answer) {
    let mut out = std::io::stdout().lock();
    let line = [&answer.block[..], b"\n"].concat();
    if !answer.block.is_empty() && out.write_all(&line).and_then(|_| out.flush()).is_ok() {
        answer.delivered();
    }
}
