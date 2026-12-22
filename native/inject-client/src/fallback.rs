//! What happens when no daemon answers: scripts/inject-context.js gets the input as it came, why there was no answer (it
//! does not ask again), the id of this run and what is left of the hook's time.
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;

const BUDGET_ENV: &str = "MEMORY_BANK_INJECT_HOOK_BUDGET_MS";
const HOOK_BUDGET_MS: u64 = 30_000;
/// LOG_MARGIN_MS, MIN_COMPUTE_MS and HANDOVER_MS of src/inject-protocol.ts.
const KEPT_MS: u64 = 3_000 + 3_000 + 500;

/// The wrapper starts node when the budget is not written in digits, or in more than nine.
fn budget_ms() -> u64 {
    let given = std::env::var(BUDGET_ENV).ok().and_then(|text| text.parse().ok());
    given.filter(|&ms| ms > 0).unwrap_or(HOOK_BUDGET_MS)
}

/// patienceMs() of src/inject-protocol.ts.
pub fn patience() -> Duration {
    let budget = budget_ms();
    Duration::from_millis((budget / 2).max(budget.saturating_sub(KEPT_MS)))
}

pub fn exec_node(reason: &str, req_id: &str, raw_stdin: &[u8], elapsed: Duration) {
    let left = budget_ms().saturating_sub(elapsed.as_millis() as u64).max(1);
    let node = Command::new("node")
        .arg(std::env::var("MEMORY_BANK_PLUGIN_ROOT").unwrap_or_default() + "/scripts/inject-context.js")
        .env("MEMORY_BANK_INJECT_DAEMON_FAILED", reason)
        .env("MEMORY_BANK_INJECT_REQ_ID", req_id)
        .env(BUDGET_ENV, left.to_string())
        .stdin(Stdio::piped())
        .spawn();
    match node {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(raw_stdin);
            }
            let _ = child.wait();
        }
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "inject-client: node not found — no fallback for this prompt ({reason}): {error}");
        }
    }
}
