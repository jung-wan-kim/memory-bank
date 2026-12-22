#!/bin/bash
# SessionStart (async): build the native client of the prompt hook (native/inject-client) when cargo is there and the
# client of these sources is not. When anything fails the hook goes on with node: nothing here can break a prompt.
#
# <index>/bin/memory-bank-inject-client-<hash> is the client of the sources with that hash: a binary gets the name after
# it has given the hash itself, so plugins of two versions do not take each other's away. After a failure the same
# sources are not built again for six hours (<index>/state/native-build-failed-<hash> holds the time of it).
# One line per run in <index>/logs/native-build.log.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE="$ROOT/native/inject-client"
. "$ROOT/hooks/index-dir.sh"
BUILD_DIR="$INDEX_DIR/native-build"
RETRY_AFTER_S=21600

finish() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$INDEX_DIR/logs/native-build.log" >&2
  exit 0
}
mkdir -p "$INDEX_DIR/logs" "$INDEX_DIR/bin" "$INDEX_DIR/state" "$BUILD_DIR" 2>/dev/null || finish "디렉터리 생성 실패 — node 경로 유지"

hash_in() { tr -d '[:space:]' 2>/dev/null < "$1"; }
WANT="$(hash_in "$CRATE/SRC_HASH")" 2>/dev/null
[[ -n "$WANT" ]] || finish "SRC_HASH 없음 — node 경로 유지 ($CRATE)"
BIN="$INDEX_DIR/bin/memory-bank-inject-client-$WANT"
if [[ -x "$BIN" && -f "$BIN.srchash" && "$(hash_in "$BIN.srchash")" == "$WANT" ]]; then finish "up to date ($WANT) — 재빌드 없음"; fi

# MEMORY_BANK_CARGO: the cargo to use, or "none" to do without.
CARGO="${MEMORY_BANK_CARGO:-$(command -v cargo || ls "${CARGO_HOME:-${HOME-}/.cargo}/bin/cargo" /opt/homebrew/bin/cargo 2>/dev/null | head -1)}"
[[ -n "$CARGO" && "$CARGO" != none ]] || finish "cargo 없음 — node 경로 유지 (설치: https://rustup.rs)"

# A mark that cannot be read, or one from the future, must not keep the client away for good.
MARK="$INDEX_DIR/state/native-build-failed-$WANT"
START=$(date +%s)
FAILED_AT="$(cat "$MARK" 2>/dev/null)"
if [[ "$FAILED_AT" =~ ^[1-9][0-9]{0,11}$ ]] && (( FAILED_AT <= START && START - FAILED_AT < RETRY_AFTER_S )); then
  finish "지난 빌드 실패($WANT) 후 $(( (START - FAILED_AT) / 60 ))분 — $(( RETRY_AFTER_S / 3600 ))시간 안에는 다시 시도하지 않음, node 경로 유지 (바로 다시 하려면 삭제: $MARK)"
fi
fail() {
  date +%s > "$MARK.$$" && mv -f "$MARK.$$" "$MARK"
  finish "$* — node 경로 유지, $(( RETRY_AFTER_S / 3600 ))시간 뒤 다시 시도"
}

# The client has no dependencies, so nothing is fetched.
MEMORY_BANK_INJECT_CLIENT_SRC_HASH="$WANT" "$CARGO" build --release --quiet --offline --manifest-path "$CRATE/Cargo.toml" --target-dir "$BUILD_DIR" \
  > "$BUILD_DIR/last-build.out" 2>&1 || fail "cargo build 실패 ($(tail -c 300 "$BUILD_DIR/last-build.out" | tr '\n' ' '))"
# The copy is asked for its hash, not the file it was made from: another version may be building in the same folder.
NEW="$BIN.$$"
GOT="$(cp "$BUILD_DIR/release/memory-bank-inject-client" "$NEW" 2>/dev/null && "$NEW" --src-hash 2>/dev/null)"
if ! [[ "$GOT" == "$WANT" ]]; then
  rm -f "$NEW"
  fail "바이너리 해시 불일치($GOT ≠ $WANT) — 설치하지 않음"
fi
mv -f "$NEW" "$BIN" && printf '%s\n' "$WANT" > "$BIN.srchash" || fail "설치 실패"
rm -f "$MARK"
find "$INDEX_DIR/bin" -name 'memory-bank-inject-client-*' ! -name "*-$WANT*" -mtime +30 -delete 2>/dev/null
finish "built $WANT in $(( $(date +%s) - START ))s → $BIN"
