#!/bin/bash
# UserPromptSubmit hook: what past sessions decided about the prompt, for its context.
#
# stdin goes as it came to the native client when there is one of the sources this plugin has
# (scripts/build-native-client.sh), else to scripts/inject-context.js: both do the same. The hook never fails a prompt:
# it ends with 0, and what went wrong is in <index>/logs/inject-context.err.log.
#
# Every prompt waits for this script, and a process costs more than all the rest of it: it does with builtins what it can.
set -uo pipefail

HOOKS="${BASH_SOURCE[0]%/*}"
[[ "$HOOKS" != "${BASH_SOURCE[0]}" ]] || HOOKS=.
ROOT="$HOOKS/.."
. "$HOOKS/index-dir.sh"

LOG="$INDEX_DIR/logs/inject-context.err.log"
[[ -d "${LOG%/*}" ]] || mkdir -p "${LOG%/*}" 2>/dev/null
{ : >> "$LOG"; } 2>/dev/null || LOG=/dev/null
# With more than a megabyte in it the log becomes .old. Only a process can tell the size, so none is asked before
# something new is in it.
if [[ -s "$LOG" && "$LOG" -nt "$LOG.looked" ]]; then
  : > "$LOG.looked"
  if (( $(wc -c < "$LOG") > 1048576 )); then mv -f "$LOG" "$LOG.old" || : > "$LOG"; fi
fi 2>/dev/null

# PIN: the first line of a file without its white space.
read_pin() { PIN=; IFS= read -r PIN < "$1"; PIN="${PIN//[[:space:]]/}"; } 2>/dev/null
read_pin "$ROOT/native/inject-client/SRC_HASH"
WANT_HASH="$PIN"
NATIVE_BIN="${MEMORY_BANK_NATIVE_CLIENT:-$INDEX_DIR/bin/memory-bank-inject-client-$WANT_HASH}"
read_pin "$NATIVE_BIN.srchash"
HAVE_HASH="$PIN"

CLIENT=(node "$ROOT/scripts/inject-context.js")
# A folder that node would write another way, or a time that is not in plain digits: node knows what is meant.
ODD_FOLDER='//|(^|/)\.\.?/'
PLAIN_TIME='^[0-9]{0,9}$'
if [[ -n "$WANT_HASH" && "$HAVE_HASH" == "$WANT_HASH" && -f "$NATIVE_BIN" && -x "$NATIVE_BIN"
  && ! "$INDEX_DIR" =~ $ODD_FOLDER && "${MEMORY_BANK_INJECT_HOOK_BUDGET_MS-}" =~ $PLAIN_TIME ]]; then
  CLIENT=("$NATIVE_BIN")
fi

export MEMORY_BANK_CLIENT="${MEMORY_BANK_CLIENT:-claude-code}" MEMORY_BANK_PLUGIN_ROOT="$ROOT" MEMORY_BANK_INDEX_DIR="$INDEX_DIR"
# In braces, because it is bash itself that says on stderr when a client dies of a signal.
{ "${CLIENT[@]}"; } 2>> "$LOG"
exit 0
