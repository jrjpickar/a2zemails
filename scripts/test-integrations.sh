#!/bin/bash
# Tests the Inbox <-> Estimating Desk integrations.
#
#   scripts/test-integrations.sh          All local tests and builds. Fake data. Sends nothing.
#   scripts/test-integrations.sh --quick  Only the Inbox-to-Desk test. A few seconds.
#   scripts/test-integrations.sh --live   Read-only checks of the deployed sites. Creates, moves and emails nothing.
#
# Settings (all optional except where noted):
#   A2Z_DESK_DIR    Estimating Desk folder. Default: ../desk-proposal-sent-wt
#   A2Z_INBOX_URL   Default: https://a2zemails.netlify.app
#   A2Z_DESK_URL    Needed for --live.
#   For signed --live checks, export all three: ESTIMATING_DESK_IMPORT_SECRET, GHL_CONTACTS_LOCATION_ID,
#   A2Z_TEST_USER (an email with Desk access). Values are never printed.
set -u
inbox="$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:-all}"
failed=0
logs="$(mktemp -d "${TMPDIR:-/tmp}/a2z-tests.XXXXXX")"

line() { printf '%-5s %s\n' "$1" "$2"; }

# ---------- Live, read-only ----------
# check NAME WANTED_STATUS WANTED_TEXT METHOD URL [JSON] [signed]
check() {
  local name="$1" want="$2" text="$3" method="$4" url="$5" json="${6:-}" signed="${7:-}" status
  # The secret goes to curl on stdin, so it does not show in the process list.
  status="$({ [ -n "$signed" ] && printf 'header = "Authorization: Bearer %s"\n' "$ESTIMATING_DESK_IMPORT_SECRET"; } |
    curl -sS -K - -m 25 -o "$logs/body" -w '%{http_code}' -X "$method" ${json:+-H 'Content-Type: application/json' --data-raw "$json"} "$url" 2>"$logs/error")"
  if [ "$status" = "$want" ] && { [ -z "$text" ] || grep -qi -- "$text" "$logs/body"; }; then line PASS "$name"; return; fi
  failed=1
  line FAIL "$name (wanted $want${text:+ with \"$text\"}, got ${status:-no answer})"
  case "$status" in
    404) echo "      Not deployed yet, or the address is wrong." ;;
    502|503) echo "      The site answered, but a setting or a connected service is not ready." ;;
    000) echo "      $(head -1 "$logs/error")" ;;
  esac
}
live() {
  local web="${A2Z_INBOX_URL:-https://a2zemails.netlify.app}" desk="${A2Z_DESK_URL:-}" f
  if [ -z "$desk" ]; then echo "Set A2Z_DESK_URL to the Estimating Desk address first."; exit 2; fi
  web="${web%/}/"; desk="${desk%/}/"
  echo "Live checks, read-only"
  check "Inbox opens" 200 "" GET "$web"
  check "Desk opens" 200 "" GET "$desk"
  check "Inbox refuses a Desk draft with no token" 401 "" POST "${web}api/mcp/mail/proposal-draft" '{}'
  check "Inbox download links are live and reach storage" 404 "File not found" GET \
    "${web}.netlify/functions/ionos?action=lead-file&id=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  for f in inbox-lead-options inbox-lead-duplicates inbox-lead-booking inbox-proposal-sent; do
    check "Desk $f is live and refuses strangers" 401 "Unauthorized" POST "${desk}.netlify/functions/$f" '{}'
  done
  if [ -n "${ESTIMATING_DESK_IMPORT_SECRET:-}" ] && [ -n "${GHL_CONTACTS_LOCATION_ID:-}" ] && [ -n "${A2Z_TEST_USER:-}" ]; then
    local who="\"locationId\":\"$GHL_CONTACTS_LOCATION_ID\",\"requestedBy\":\"$A2Z_TEST_USER\""
    check "Signed: Desk returns lead options" 200 '"self"' POST "${desk}.netlify/functions/inbox-lead-options" "{$who}" signed
    check "Signed: Desk checks duplicates" 200 '"matches"' POST "${desk}.netlify/functions/inbox-lead-duplicates" \
      "{$who,\"address\":\"1 Integration Check Way\",\"companyName\":\"\",\"projectName\":\"\"}" signed
    # booking-... is never a real GHL job, so the Desk accepts the secret and user, then refuses the id.
    check "Signed: Proposal Sent accepts this secret and user (no job moves)" 400 "Invalid opportunity" POST \
      "${desk}.netlify/functions/inbox-proposal-sent" "{$who,\"opportunityId\":\"booking-check\"}" signed
  else
    line SKIP "Signed Desk checks: export ESTIMATING_DESK_IMPORT_SECRET, GHL_CONTACTS_LOCATION_ID and A2Z_TEST_USER"
  fi
  echo "Not covered here: a real email send, a real GHL move, a real PDF or ZIP link."
}

# ---------- Local ----------
use_node_22() {
  [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 22 ] && return
  local dir
  for dir in "$HOME"/.nvm/versions/node/v2[2-9]*/bin; do
    [ -x "$dir/node" ] && { PATH="$dir:$PATH"; export PATH; return; }
  done
  echo "Node 22 or newer is needed. Install it with: nvm install 22"; exit 2
}
run() { # NAME COMMAND...   Runs one step and records pass, fail and time.
  local name="$1" file start=$SECONDS code counts; shift
  file="$logs/$(echo "$name" | tr -cs 'A-Za-z0-9\n' '-').log"
  "$@" >"$file" 2>&1 </dev/null; code=$?
  counts="$(grep -hE '^(#|ℹ) (pass|fail|skipped) ' "$file" | awk '{n[$2]+=$3} END {if (NR) printf ": %d pass, %d fail, %d skipped", n["pass"], n["fail"], n["skipped"]}')"
  if [ "$code" -eq 0 ]; then line PASS "$name$counts ($((SECONDS-start))s)"
  else line FAIL "$name$counts ($((SECONDS-start))s)"; grep -E '^ *(not ok|✖)|Error:|error TS' "$file" | head -12 | sed 's/^/      /'; echo "      Log: $file"; fi
  return $code
}
bridge() { cd "$inbox" && node --import ./test/support/register.mjs --test --test-timeout=30000 test/integration/*.test.mjs; }
inbox_tests() { cd "$inbox" && npm test --silent; }
# The build goes to a temporary folder, because dist/ is committed.
inbox_build() { cd "$inbox" && node_modules/.bin/tsc --noEmit && node_modules/.bin/vite build --outDir "$logs/inbox-dist" --emptyOutDir; }
desk_tests() { cd "$A2Z_DESK_DIR" && npm test --silent; }
desk_build() { cd "$A2Z_DESK_DIR" && npm run build --silent; }
local_tests() {
  A2Z_DESK_DIR="${A2Z_DESK_DIR:-$inbox/../desk-proposal-sent-wt}"
  if [ ! -f "$A2Z_DESK_DIR/netlify/functions/inbox-proposal-sent.js" ]; then
    echo "Estimating Desk code not found at $A2Z_DESK_DIR. Set A2Z_DESK_DIR."; exit 2; fi
  A2Z_DESK_DIR="$(cd "$A2Z_DESK_DIR" && pwd)"; export A2Z_DESK_DIR
  use_node_22
  echo "Local tests, fake data. Node $(node -v)"
  local jobs="" job
  run "Inbox to Desk, real code on both sides" bridge & jobs="$jobs $!"
  if [ "$mode" != --quick ]; then
    run "Inbox tests" inbox_tests & jobs="$jobs $!"
    run "Inbox types and build" inbox_build & jobs="$jobs $!"
    # One lane: the build rewrites folders in the Desk.
    ( run "Desk tests" desk_tests; a=$?; run "Desk build" desk_build && exit $a; exit 1 ) & jobs="$jobs $!"
  fi
  for job in $jobs; do wait "$job" || failed=1; done
}

case "$mode" in
  all|--quick) local_tests ;;
  --live) live ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
[ "$failed" -eq 0 ] && { echo "ALL PASSED"; rm -rf "$logs"; } || echo "SOME CHECKS FAILED"
exit "$failed"
