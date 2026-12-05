#!/usr/bin/env bash
# Claude Code SessionEnd hook: strip transcript → fm session - (async, fail-open).
#
# Claude Code passes SessionEnd JSON on stdin including transcript_path.
# This hook never blocks session end on vault errors (fail-open).
#
# Install (settings.json hooks.SessionEnd):
#   { "hooks": { "SessionEnd": [{ "hooks": [{ "type": "command", "command": "/path/to/frank-memory/scripts/claude-session-hook.sh" }] }] } }
#
# Requires: FM_URL, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET (same as doctor/backup).
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FM="${ROOT}/scripts/fm.mjs"
MAX_CHARS=14000
TMP=
cleanup() { [[ -n "${TMP:-}" && -f "$TMP" ]] && rm -f "$TMP"; }
trap cleanup EXIT

# Fail-open: missing env or tools → exit 0 quietly.
if [[ -z "${FM_URL:-}" ]]; then
  exit 0
fi
if [[ ! -f "$FM" ]]; then
  exit 0
fi

# Read SessionEnd payload (may be empty / malformed).
PAYLOAD=$(cat || true)
TRANSCRIPT=
if [[ -n "$PAYLOAD" ]]; then
  TRANSCRIPT=$(PAYLOAD="$PAYLOAD" python3 - <<'PY' 2>/dev/null || true
import json, os
try:
    d = json.loads(os.environ.get("PAYLOAD") or "")
except Exception:
    d = {}
print(d.get("transcript_path") or "")
PY
)
fi

if [[ -z "$TRANSCRIPT" || ! -f "$TRANSCRIPT" ]]; then
  exit 0
fi

umask 077
TMP=$(mktemp)
# Keep recent user/assistant turns; strip tool-result bulk / huge blobs; cap ~12–16KB.
python3 - "$TRANSCRIPT" "$MAX_CHARS" >"$TMP" <<'PY' 2>/dev/null || exit 0
import json, sys
path, max_chars = sys.argv[1], int(sys.argv[2])
turns = []
try:
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            role = obj.get("role") or obj.get("type") or ""
            # Claude Code JSONL: often {"type":"user"|"assistant", "message":{...}} or message-shaped.
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
            r = (msg.get("role") if isinstance(msg, dict) else None) or role
            if r not in ("user", "assistant", "human"):
                # Also accept type user/assistant at top level.
                t = str(obj.get("type") or "")
                if t in ("user", "assistant"):
                    r = t
                else:
                    continue
            content = msg.get("content") if isinstance(msg, dict) else None
            parts = []
            if isinstance(content, str):
                parts.append(content)
            elif isinstance(content, list):
                for p in content:
                    if isinstance(p, str):
                        parts.append(p)
                    elif isinstance(p, dict):
                        ptype = p.get("type") or ""
                        if ptype in ("tool_result", "tool_use", "server_tool_use"):
                            continue  # strip tool bulk
                        if ptype == "text" and isinstance(p.get("text"), str):
                            text = p["text"]
                            if len(text) > 2000:
                                text = text[:2000] + "…"
                            parts.append(text)
                        elif ptype == "thinking":
                            continue
            text = "\n".join(x.strip() for x in parts if x and str(x).strip()).strip()
            if not text:
                continue
            if len(text) > 4000:
                text = text[:4000] + "…"
            label = "User" if r in ("user", "human") else "Assistant"
            turns.append(f"{label}: {text}")
except Exception:
    sys.exit(0)

# Prefer the most recent turns that fit the budget.
out = []
used = 0
for t in reversed(turns):
    extra = len(t) + (1 if out else 0)
    if used + extra > max_chars:
        break
    out.append(t)
    used += extra
out.reverse()
sys.stdout.write("\n\n".join(out))
PY

if [[ ! -s "$TMP" ]]; then
  exit 0
fi

# Hand temp-file ownership to the background subshell so EXIT trap does not
# delete it while `fm session` still needs stdin.
BG_TMP="$TMP"
TMP=
# Async, fail-open: never block SessionEnd on vault errors.
(
  node "$FM" session - --json --source "claude code session" <"$BG_TMP" >/dev/null 2>&1 || true
  rm -f "$BG_TMP"
) &
disown 2>/dev/null || true
exit 0
