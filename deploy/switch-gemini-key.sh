#!/usr/bin/env bash
#
# Switch Gemini settings on the production server and restart the backend.
# Run it ON THE SERVER (use `ssh -t` to see the live progress spinner):
#
#   deploy/switch-gemini-key.sh <NEW_API_KEY>
#   deploy/switch-gemini-key.sh -                       # type the key at a hidden prompt
#   deploy/switch-gemini-key.sh <KEY> --extract-models gemini-3.8-flash,gemini-flash-latest
#   deploy/switch-gemini-key.sh --extract-models default            # back to the built-in list
#   deploy/switch-gemini-key.sh --transcribe-model M --translate-model M
#   deploy/switch-gemini-key.sh --rollback                          # restore the previous settings
#
# Options:  --rebuild      force a rebuild of the app image
#           --skip-check   do not validate the key with Google first
#
# Steps: validate key -> back up .env.production -> update settings ->
#        patch the code if it cannot read GEMINI_EXTRACT_MODELS yet ->
#        rebuild/recreate the app -> wait until healthy -> verify.
# If anything fails after the settings change, the previous settings are restored
# automatically. The full API key is never printed.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env.production"
SRC_FILE="$ROOT/app/services/extraction_service.py"
COMPOSE=(-f "$ROOT/docker-compose.prod.yml" --env-file "$ENV_FILE")
HEALTH_TIMEOUT=120
START=$SECONDS
MARKER="GEMINI_EXTRACT_MODELS"

die()  { echo "ERROR: $*" >&2; exit 1; }
warn() { echo "   ! $*" >&2; }
usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

# ── arguments ─────────────────────────────────────────────────────────────────
KEY=""; TRANSCRIBE=""; TRANSLATE=""; EXTRACT=""; ROLLBACK=0; REBUILD=0; SKIP_CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)          usage 0 ;;
    --rollback)         ROLLBACK=1 ;;
    --rebuild)          REBUILD=1 ;;
    --skip-check)       SKIP_CHECK=1 ;;
    --transcribe-model) [ $# -ge 2 ] || die "--transcribe-model needs a value"; TRANSCRIBE="$2"; shift ;;
    --translate-model)  [ $# -ge 2 ] || die "--translate-model needs a value";  TRANSLATE="$2";  shift ;;
    --extract-models)   [ $# -ge 2 ] || die "--extract-models needs a value";   EXTRACT="$2";    shift ;;
    -)                  read -r -s -p "New GEMINI_API_KEY: " KEY; echo ;;
    -*)                 die "unknown option: $1 (try --help)" ;;
    *)                  [ -z "$KEY" ] || die "more than one key given"; KEY="$1" ;;
  esac
  shift
done

[ -f "$ENV_FILE" ] || die "$ENV_FILE not found. Run this on the server, in the project that has .env.production."
if docker info >/dev/null 2>&1; then DOCKER=(docker); else DOCKER=(sudo docker); fi
dc() { "${DOCKER[@]}" compose "${COMPOSE[@]}" "$@"; }

# ── progress helpers ──────────────────────────────────────────────────────────
STEP=0; TOTAL=0
step() { STEP=$((STEP + 1)); printf '\n[%d/%d] %s\n' "$STEP" "$TOTAL" "$1"; }
ok()   { echo "   ok: $*"; }

# run_live "label" cmd...  Runs cmd in the background and shows a spinner with the
# elapsed time and the latest line of its output. Full output is kept in $LAST_LOG.
LAST_LOG=""
run_live() {
  local label="$1"; shift
  LAST_LOG="$(mktemp)"
  "$@" >"$LAST_LOG" 2>&1 &
  local pid=$! t0=$SECONDS i=0 frames='|/-\' last shown=0
  while kill -0 "$pid" 2>/dev/null; do
    last="$(tail -n 1 "$LAST_LOG" 2>/dev/null | tr -d '\r' | cut -c1-70)"
    if [ -t 1 ]; then
      printf '\r   %s %s %3ds  %s\033[K' "${frames:i++%4:1}" "$label" $((SECONDS - t0)) "$last"
      sleep 0.2
    else                                   # no terminal: one status line every 10 s
      if [ $((SECONDS - t0)) -ge $((shown + 10)) ]; then shown=$((SECONDS - t0)); echo "   ... $label ${shown}s  $last"; fi
      sleep 1
    fi
  done
  local rc=0; wait "$pid" || rc=$?
  [ -t 1 ] && printf '\r\033[K'
  if [ "$rc" -eq 0 ]; then echo "   done: $label ($((SECONDS - t0))s)"; return 0; fi
  echo "   FAILED: $label (exit $rc). Last output:" >&2; tail -n 25 "$LAST_LOG" | sed 's/^/     | /' >&2
  return "$rc"
}

# ── env file helpers ──────────────────────────────────────────────────────────
set_var() {   # set_var NAME VALUE  (replace or append; literal, 600 perms)
  local tmp; tmp="$(mktemp "$ROOT/.env.production.XXXXXX")"; chmod 600 "$tmp"
  NAME="$1" VALUE="$2" awk '
    BEGIN { n = ENVIRON["NAME"]; v = ENVIRON["VALUE"]; done = 0 }
    index($0, n "=") == 1 { if (!done) { print n "=" v; done = 1 } ; next }
    { print }
    END { if (!done) print n "=" v }' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
}
unset_var() { # unset_var NAME
  local tmp; tmp="$(mktemp "$ROOT/.env.production.XXXXXX")"; chmod 600 "$tmp"
  NAME="$1" awk 'BEGIN { n = ENVIRON["NAME"] } index($0, n "=") != 1 { print }' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
}

# ── app lifecycle ─────────────────────────────────────────────────────────────
container_has_marker() {   # does the *running image* know GEMINI_EXTRACT_MODELS?
  dc exec -T app grep -q "$MARKER" app/services/extraction_service.py >/dev/null 2>&1
}

wait_healthy() {
  local cid status t0=$SECONDS
  cid="$(dc ps -q app)"; [ -n "$cid" ] || return 1
  while :; do
    status="$("${DOCKER[@]}" inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo unknown)"
    [ "$status" = healthy ] && return 0
    [ $((SECONDS - t0)) -lt "$HEALTH_TIMEOUT" ] || return 1
    sleep 3
  done
}

recreate_app() { dc up -d --force-recreate app; }
rebuild_app()  { dc --progress plain up -d --build --force-recreate app; }

restore_previous() {   # called when something fails after the settings changed
  [ -n "${BACKUP:-}" ] && [ -f "$BACKUP" ] || return 0
  echo; echo "Restoring the previous settings so the app keeps working..." >&2
  cp -p "$BACKUP" "$ENV_FILE"; chmod 600 "$ENV_FILE"
  if run_live "recreate app with old settings" recreate_app && wait_healthy; then
    echo "   Previous settings restored; the app is healthy again." >&2
  else
    echo "   COULD NOT confirm the app is healthy. Check: docker compose logs app" >&2
  fi
}

show_state() {
  local k models
  envof() { dc exec -T app printenv "$1" 2>/dev/null | tr -d '\r\n' || true; }
  k="$(envof GEMINI_API_KEY)"
  [ -n "$k" ] && echo "   API key in use:        ...${k: -4}" || warn "could not read the key from the container"
  local tr tl; tr="$(envof GEMINI_TRANSCRIBE_MODEL)"; tl="$(envof GEMINI_TRANSLATE_MODEL)"
  echo "   Transcription model:   ${tr:-(default)}"
  echo "   Translation model:     ${tl:-(default)}"
  models="$(dc exec -T app python -c 'from app.services import extraction_service as e; print(", ".join(e._CANDIDATE_MODELS))' 2>/dev/null | tr -d '\r' | tail -n 1 || true)"
  [ -n "$models" ] && echo "   Extraction models:     $models" || warn "could not read the extraction models"
  EXTRACT_NOW="$models"
}

# ── rollback mode ─────────────────────────────────────────────────────────────
if [ "$ROLLBACK" = 1 ]; then
  # shellcheck disable=SC2012
  latest="$(ls -1t "$ROOT"/.env.production.bak.* 2>/dev/null | head -n1 || true)"
  [ -n "$latest" ] || die "no backup found (.env.production.bak.*)"
  TOTAL=3
  step "Restoring $(basename "$latest")"; cp -p "$latest" "$ENV_FILE"; chmod 600 "$ENV_FILE"; ok "settings restored"
  step "Restarting the app";            run_live "recreate app" recreate_app
  step "Checking it is healthy";        run_live "wait for healthy" wait_healthy || die "app is not healthy after ${HEALTH_TIMEOUT}s"
  echo; show_state; echo; echo "Done in $((SECONDS - START))s."
  exit 0
fi

# ── validate input ────────────────────────────────────────────────────────────
[ -n "$KEY$TRANSCRIBE$TRANSLATE$EXTRACT" ] || usage 1
model_ok() { [[ "$1" =~ ^[A-Za-z0-9._:/,-]+$ ]]; }
for v in "$TRANSCRIBE" "$TRANSLATE" "$EXTRACT"; do
  [ -z "$v" ] || model_ok "$v" || die "model names may only contain letters, digits and . _ : / , -  (got: $v)"
done
if [ -n "$KEY" ]; then
  case "$KEY" in *[[:space:]]*|*\"*|*\'*) die "the key contains spaces or quotes; check what you pasted." ;; esac
  [ "${#KEY}" -ge 20 ] || die "that key looks too short (${#KEY} characters)."
fi
EXTRACT_CHANGE=0; [ -n "$EXTRACT" ] && EXTRACT_CHANGE=1

# plan: which steps will run?
TOTAL=4                                       # backup, settings, apply, verify
[ -n "$KEY" ] && [ "$SKIP_CHECK" = 0 ] && TOTAL=$((TOTAL + 1))
[ "$EXTRACT_CHANGE" = 1 ] && TOTAL=$((TOTAL + 1))   # code check/patch

echo "Switching Gemini settings on this server ($TOTAL steps)"

# ── 1. validate the key ───────────────────────────────────────────────────────
if [ -n "$KEY" ] && [ "$SKIP_CHECK" = 0 ]; then
  step "Checking the new key with Google"
  case "$KEY" in AIza*) ;; *) warn "Gemini keys normally start with 'AIza'." ;; esac
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -H "x-goog-api-key: $KEY" \
          "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1" || echo 000)"
  case "$code" in
    200)         ok "Google accepted the key" ;;
    400|401|403) die "Google rejected the key (HTTP $code). Nothing was changed." ;;
    000)         die "could not reach Google to check the key. Nothing was changed. (--skip-check to force)" ;;
    *)           die "unexpected answer from Google (HTTP $code). Nothing was changed. (--skip-check to force)" ;;
  esac
fi

# ── 2. backup ─────────────────────────────────────────────────────────────────
step "Backing up the current settings"
BACKUP="$ROOT/.env.production.bak.$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV_FILE" "$BACKUP"; chmod 600 "$BACKUP"; ok "$(basename "$BACKUP")"

# ── 3. update settings ────────────────────────────────────────────────────────
step "Updating settings"
[ -z "$KEY" ]        || { set_var GEMINI_API_KEY "$KEY";             ok "API key replaced"; }
[ -z "$TRANSCRIBE" ] || { set_var GEMINI_TRANSCRIBE_MODEL "$TRANSCRIBE"; ok "transcription model -> $TRANSCRIBE"; }
[ -z "$TRANSLATE" ]  || { set_var GEMINI_TRANSLATE_MODEL "$TRANSLATE";   ok "translation model -> $TRANSLATE"; }
if [ "$EXTRACT_CHANGE" = 1 ]; then
  if [ "$EXTRACT" = default ]; then unset_var "$MARKER"; ok "extraction models -> built-in list"
  else set_var "$MARKER" "$EXTRACT"; ok "extraction models -> $EXTRACT"; fi
fi

# ── 4. code change (only when needed) ─────────────────────────────────────────
PATCHED=0
if [ "$EXTRACT_CHANGE" = 1 ]; then
  step "Checking the code can read $MARKER"
  if grep -q "$MARKER" "$SRC_FILE" 2>/dev/null; then
    ok "source already supports it"
  else
    [ -f "$SRC_FILE" ] || { restore_previous; die "$SRC_FILE not found"; }
    ORIG="$ROOT/.extraction_service.py.orig"; cp -p "$SRC_FILE" "$ORIG"
    python3 - "$SRC_FILE" <<'PY' || { cp -p "$ORIG" "$SRC_FILE"; restore_previous; die "could not patch the code; the original file was put back."; }
import re, sys
path = sys.argv[1]
s = open(path).read()
m = re.search(r'_CANDIDATE_MODELS\s*=\s*\[(.*?)\]', s, re.S)
if not m:
    sys.exit("could not find _CANDIDATE_MODELS in " + path)
if not re.search(r'^import os$', s, re.M):
    s = re.sub(r'^(import \w+)$', r'import os\n\1', s, count=1, flags=re.M)
    m = re.search(r'_CANDIDATE_MODELS\s*=\s*\[(.*?)\]', s, re.S)
new = (
    "_DEFAULT_MODELS = [" + m.group(1) + "]\n\n"
    '# Override with GEMINI_EXTRACT_MODELS="model-a,model-b" (comma-separated, priority order).\n'
    "_CANDIDATE_MODELS = [\n"
    '    m.strip() for m in os.environ.get("GEMINI_EXTRACT_MODELS", "").split(",") if m.strip()\n'
    "] or _DEFAULT_MODELS"
)
s = s[:m.start()] + new + s[m.end():]
compile(s, path, "exec")                      # refuse to write code that does not compile
open(path, "w").write(s)
PY
    PATCHED=1; ok "patched $(basename "$SRC_FILE") (original kept as .extraction_service.py.orig)"
  fi
fi

# ── 5. apply: rebuild only if the code changed, otherwise just restart ────────
step "Applying"
NEED_BUILD=$REBUILD; [ "$PATCHED" = 1 ] && NEED_BUILD=1
if [ "$EXTRACT_CHANGE" = 1 ] && [ "$EXTRACT" != default ] && [ "$NEED_BUILD" = 0 ] && ! container_has_marker; then
  echo "   the running image does not know $MARKER yet, so it must be rebuilt"; NEED_BUILD=1
fi
if [ "$NEED_BUILD" = 1 ]; then
  echo "   rebuilding the app image (about 1-3 minutes; database and website keep running)"
  run_live "build and start app" rebuild_app || { restore_previous; die "the build failed. Your previous settings are back in place."; }
else
  echo "   restarting only the app container (about 20 seconds)"
  run_live "restart app" recreate_app || { restore_previous; die "restart failed. Your previous settings are back in place."; }
fi
run_live "wait for healthy" wait_healthy || { restore_previous; die "the app did not become healthy within ${HEALTH_TIMEOUT}s. Your previous settings are back in place."; }

# ── 6. verify ─────────────────────────────────────────────────────────────────
step "Verifying what the running app uses"
show_state
if [ "$EXTRACT_CHANGE" = 1 ] && [ "$EXTRACT" != default ]; then
  want="${EXTRACT//,/, }"
  if [ "${EXTRACT_NOW:-}" = "$want" ]; then ok "extraction models match what you asked for"
  else restore_previous; die "the app is not using the requested extraction models (got: ${EXTRACT_NOW:-unknown}). Settings restored."; fi
fi

# keep the 5 newest backups (they contain secrets)
# shellcheck disable=SC2012
ls -1t "$ROOT"/.env.production.bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f --

echo; echo "Done in $((SECONDS - START))s.  To undo: $0 --rollback"
