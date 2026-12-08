#!/usr/bin/env bash
# Download a full frank-memory backup (restorable from the dashboard's Backup section).
# /api/* is behind Cloudflare Access, so this uses an Access service token: create one in Zero Trust
# (Access > Service credentials), allow it in a Service Auth policy on the vault's Access application,
# and list its client ID in the Worker's ACCESS_SERVICE_TOKENS secret.
# Usage: FM_URL=https://memory.example.com CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… scripts/backup.sh [out-dir]
# Set FM_INCLUDE_EMBEDDINGS=0 for a smaller file without embeddings (they are recomputed on restore).
# Never prints secrets. Keeps the file only if it is a complete backup.
set -euo pipefail
U=${FM_URL:?set FM_URL to the vault origin, e.g. https://memory.example.com}
U=${U%/}
: "${CF_ACCESS_CLIENT_ID:?set CF_ACCESS_CLIENT_ID to the Access service token client ID}"
: "${CF_ACCESS_CLIENT_SECRET:?set CF_ACCESS_CLIENT_SECRET to the Access service token secret}"
# Optional: FM_INCLUDE_EMBEDDINGS=0 asks the API for a backup without embeddings.
QUERY=""
if [ "${FM_INCLUDE_EMBEDDINGS:-1}" = "0" ]; then
  QUERY="?embeddings=0"
fi
OUT=${1:-.}
if ! OUT=$(cd "$OUT" && pwd); then
  echo "backup: not a directory: ${1}" >&2
  exit 2
fi
# The backup holds the whole vault: owner-only file, written to an unpredictable temp name first.
umask 077
P=$(mktemp "$OUT/.frank-memory-backup.XXXXXX")
trap 'rm -f "$P"' EXIT
# Headers go in on stdin so the secret never appears in the process list.
printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -fsS -H @- "$U/api/backup$QUERY" -o "$P"
python3 - "$P" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception as e:
    sys.exit(f"backup: response is not valid JSON ({e}); is FM_URL the vault origin, and is the service token valid? (an Access login page or an error page would look like this)")
missing = [k for k in ("format", "exported_at", "memories", "exclusions", "batches", "guide") if k not in d]
if d.get("format") != "frank-memory-backup" or missing:
    sys.exit(f"backup: response is not a frank-memory backup (missing key: {missing[0] if missing else 'format'}); refusing to save a partial backup")
print(f"backup: {len(d['memories'])} memories, {len(d['exclusions'])} exclusions, {len(d['batches'])} batches, guide v{d['guide']['version']}, made {d['exported_at']}")
PY
F="$OUT/frank-memory-backup-$(date -u +%Y-%m-%dT%H%M%SZ).json"
mv "$P" "$F"
trap - EXIT
# The last line reports the saved file's absolute path, for callers (e.g. the backup workflow) to pick up.
echo "saved $F"
