#!/usr/bin/env bash
# Delete frank-memory backup files in a directory once they are older than the retention window.
# Only files named frank-memory-backup-*.json / .json.gz / .json.enc are considered; anything else
# in the directory is never touched. Used by .github/workflows/backup.yml to keep the private
# backup repository bounded, and safe to run by hand on any backup directory.
# Usage: scripts/prune-backups.sh <dir> [retention-days]   (default retention: 30 days)
set -euo pipefail
DIR=${1:?usage: prune-backups.sh <dir> [retention-days]}
DAYS=${2:-30}
case "$DAYS" in
  ''|*[!0-9]*) echo "prune-backups: retention-days must be a non-negative integer, got: '$DAYS'" >&2; exit 2 ;;
esac
if [ ! -d "$DIR" ]; then
  echo "prune-backups: not a directory: $DIR" >&2
  exit 2
fi
removed=0
for pat in 'frank-memory-backup-*.json' 'frank-memory-backup-*.json.gz' 'frank-memory-backup-*.json.enc'; do
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    rm -f "$f"
    echo "pruned $f"
    removed=$((removed + 1))
  done < <(find "$DIR" -maxdepth 1 -type f -name "$pat" -mtime +"$DAYS")
done
echo "prune-backups: removed $removed file(s) older than $DAYS day(s) in $DIR"