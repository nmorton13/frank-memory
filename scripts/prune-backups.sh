#!/usr/bin/env bash
# Delete frank-memory backup files in a directory once they are older than the retention window.
# Only files named frank-memory-backup-*.json / .json.gz / .json.enc are considered; anything else
# in the directory is never touched. Used by .github/workflows/backup.yml to keep the private
# backup repository bounded, and safe to run by hand on any backup directory.
#
# Age comes from the UTC timestamp in the filename (frank-memory-backup-YYYY-MM-DDTHHMMSSZ...),
# never from the filesystem mtime: a fresh clone (for example in GitHub Actions) resets every
# mtime to now, which would make every old backup look new. A file whose name carries no
# parseable timestamp falls back to its mtime.
# Usage: scripts/prune-backups.sh <dir> [retention-days]   (default retention: 30 days)
set -euo pipefail
DIR=${1:?usage: prune-backups.sh <dir> [retention-days]}
DAYS=${2:-30}
case "$DAYS" in
  ''|*[!0-9]*) echo "prune-backups: retention-days must be a positive integer (>= 1), got: '$DAYS'" >&2; exit 2 ;;
esac
if [ "$DAYS" -lt 1 ]; then
  echo "prune-backups: retention-days must be at least 1, got: '$DAYS'" >&2
  exit 2
fi
if [ ! -d "$DIR" ]; then
  echo "prune-backups: not a directory: $DIR" >&2
  exit 2
fi
python3 - "$DIR" "$DAYS" <<'PY'
import os, re, sys
from datetime import datetime, timedelta, timezone

dirpath, days = sys.argv[1], int(sys.argv[2])
cutoff = datetime.now(timezone.utc) - timedelta(days=days)
# Only backup files are ever considered; anything else in the directory is left alone.
eligible = re.compile(r"^frank-memory-backup-.+\.json(\.gz|\.enc)?$")
# backup.sh names its file with the UTC time it was made; compression and encryption keep that name.
timestamped = re.compile(r"^frank-memory-backup-(\d{4}-\d{2}-\d{2}T\d{6})Z?\.json(\.gz|\.enc)?$")

removed = 0
for name in sorted(os.listdir(dirpath)):
    if not eligible.match(name):
        continue
    path = os.path.join(dirpath, name)
    if not os.path.isfile(path):
        continue
    m = timestamped.match(name)
    when = None
    if m:
        try:
            when = datetime.strptime(m.group(1), "%Y-%m-%dT%H%M%S").replace(tzinfo=timezone.utc)
        except ValueError:
            when = None  # impossible with the regex, but never trust a bad date silently
    if when is None:
        # No usable timestamp in the name: fall back to the mtime.
        when = datetime.fromtimestamp(os.path.getmtime(path), timezone.utc)
    if when < cutoff:
        os.remove(path)
        print(f"pruned {name} (made {when:%Y-%m-%dT%H%M%SZ}, older than {days} day(s))")
        removed += 1
print(f"prune-backups: removed {removed} file(s) older than {days} day(s) in {dirpath}")
PY