#!/bin/zsh
# better-jira against the personal sandbox Jira: the dev server on :4800, whose default profile is the sandbox. See SKILL.md.
#   verify.sh doctor           read-only: is :4800 on the sandbox Jira, writable, and holding issues? (GETs only)
#   verify.sh jira <path>      read-only GET on the sandbox Jira's REST API (e.g. /rest/api/3/issue/SAM1-2), prints JSON
#   verify.sh jira <KEY> [history]  read-only: the issue as Jira holds it (from the app's own mirror), or its changelog
#   verify.sh evidence <id>    makes and prints a run's evidence folder
set -u
SELF=${0:A}
cd "${SELF:h}/../../.." || exit 1
PORT=4800
APP=http://127.0.0.1:$PORT
API=http://127.0.0.1:$PORT/api
WORK_SITE=contentstack.atlassian.net
EVIDENCE=.raj/tmp/verify/runs
# `.raj/restart-server.sh` runs `bun start "$HOME/Library/Application Support/Lira-dev"`, which builds dist/Lira-dev/index.js.
BUILD=dist/Lira-dev/index.js

fail() { print -u2 "verify: $*"; exit 1; }
field() { print -r -- "$1" | python3 -c "import sys,json;print(json.load(sys.stdin).get('$2',''))" 2>/dev/null; }
host_of() { local h=${1#*://}; print -r -- "${h%%/*}"; }

# GETs `$1` and prints the body, failing with its status and a short body when it is not a 200.
get() {
  local answer code body
  answer=$(curl -s -o - -w $'\n%{http_code}' --max-time "${3:-20}" "$1") || fail "$2: no answer from $1"
  code=${answer##*$'\n'}
  body=${answer%$'\n'*}
  [ "$code" = 200 ] || fail "$2 answered $code: $(print -r -- "$body" | head -c 300)"
  print -r -- "$body"
}

# The dev server's client payload, or empty when the server has none.
client() { curl -sf --max-time 5 "$API/client" 2>/dev/null; }

# Refuses to read from the work Jira: the sandbox site is whatever :4800 reports, and never contentstack.
sandbox_site() {
  local c site
  c=$(client) || fail "no /api/client on :$PORT."
  site=$(field "$c" site)
  [ -n "$site" ] || fail ":$PORT answered without a site: $(print -r -- "$c" | head -c 300)"
  [ "$(host_of "$site")" = "$WORK_SITE" ] &&
    fail "refusing: :$PORT reports the work Jira ($WORK_SITE). Never drive that."
  print -r -- "$site"
}

case "${1:-}" in
doctor)
  curl -s -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/" ||
    fail "nothing answers on :$PORT. Only the main session starts or restarts it: .raj/restart-server.sh"
  c=$(client) || fail "no /api/client on :$PORT."
  site=$(field "$c" site)
  [ -n "$site" ] || fail ":$PORT answered without a site: $(print -r -- "$c" | head -c 300)"
  [ "$(host_of "$site")" = "$WORK_SITE" ] &&
    fail "refusing: :$PORT is on the work Jira ($WORK_SITE), not the sandbox. Never drive that site."
  writable=$(field "$c" writable)
  [ "$writable" = "True" ] || fail ":$PORT can't write to Jira (writable=$writable)."
  listed=$(get "$API/issues" "the issue list" 15) || exit 1
  issues=$(print -r -- "$listed" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))' 2>/dev/null)
  [ "${issues:-0}" -gt 0 ] || fail ":$PORT answers but holds no issues yet: still syncing, or no boards are chosen."
  stale=$( [ -f $BUILD ] && find apps/web/src apps/server/src packages/shared/src -newer $BUILD -type f | head -1 )
  [ -n "${stale:-}" ] &&
    print "doctor: WARNING $BUILD is older than $stale. Ask the main session to rebuild and restart :$PORT before proving new code."
  print "doctor: ok $APP site=$site writable issues=$issues"
  ;;
jira)
  [ -n "${2:-}" ] || fail "usage: verify.sh jira /rest/api/3/issue/<KEY> | <KEY> | <KEY> history"
  if [[ $2 == /rest/* ]]; then
    sandbox_site >/dev/null
    exec bun "$SELF:h/jira-get.ts" "$2"
  fi
  case "${3:-}" in
    "") endpoint=/issues/$2 ;;
    history | changelog) endpoint=/issues/$2/history ;;
    *) fail "usage: verify.sh jira <KEY> | <KEY> history | /rest/api/3/..." ;;
  esac
  sandbox_site >/dev/null
  body=$(get "$API$endpoint" "issue $2" 15) || exit 1
  print -r -- "$body" | python3 -c 'import sys,json;print(json.dumps(json.load(sys.stdin), indent=1))'
  ;;
evidence)
  [ -n "${2:-}" ] || fail "usage: verify.sh evidence <run-id>"
  mkdir -p $EVIDENCE/$2 && print ${PWD}/$EVIDENCE/$2
  ;;
*) sed -n "2,6p" $SELF; exit 2 ;;
esac
