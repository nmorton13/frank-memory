#!/usr/bin/env bash
# Push a single frank-memory backup file to a separate PRIVATE GitHub repository and prune old
# backups past the retention window.
#
# Safety checks (fail closed):
#   1. Refuses to push to the same repository as GITHUB_REPOSITORY.
#   2. Queries the GitHub API to verify BACKUP_REPO has "private": true before cloning or pushing.
#   3. Requires retention-days >= 1 (enforced by prune-backups.sh) and verifies the newly added
#      backup file still exists in backups/ before committing and pushing.
#   4. Passes BACKUP_REPO_TOKEN via stdin / ephemeral GIT_ASKPASS only (never in argv or URLs).
#
# Usage:
#   BACKUP_REPO_TOKEN=… scripts/push-backup.sh <backup-file> <owner/repo> [retention-days]
#
# Test hooks (not used in production):
#   BACKUP_API_BASE   Override https://api.github.com (for local mock API tests).
#   BACKUP_REMOTE_URL Override https://github.com/<owner/repo> (for local bare git repo tests).
set -euo pipefail

BACKUP_FILE=${1:?usage: push-backup.sh <backup-file> <owner/repo> [retention-days]}
BACKUP_REPO=${2:?usage: push-backup.sh <backup-file> <owner/repo> [retention-days]}
DAYS=${3:-30}
: "${BACKUP_REPO_TOKEN:?set BACKUP_REPO_TOKEN to a fine-grained PAT with contents:write on BACKUP_REPO}"

if [ ! -f "$BACKUP_FILE" ]; then
  echo "push-backup: backup file not found: $BACKUP_FILE" >&2
  exit 2
fi

case "$BACKUP_REPO" in
  */*)
    case "$BACKUP_REPO" in
      */*/*|*[[:space:]]*) echo "push-backup: BACKUP_REPO must be in owner/repo form" >&2; exit 2 ;;
    esac
    ;;
  *) echo "push-backup: BACKUP_REPO must be in owner/repo form" >&2; exit 2 ;;
esac

if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  repo_lc=$(printf '%s' "$BACKUP_REPO" | tr '[:upper:]' '[:lower:]')
  self_lc=$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')
  if [ "$repo_lc" = "$self_lc" ]; then
    echo "push-backup: refusing to push backups to the current repository ($GITHUB_REPOSITORY); use a separate private repo" >&2
    exit 1
  fi
fi

API_BASE=${BACKUP_API_BASE:-https://api.github.com}
API_BASE=${API_BASE%/}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)

umask 077
META=$(mktemp "${RUNNER_TEMP:-/tmp}/frank-memory-meta.XXXXXX")
ASKPASS=$(mktemp "${RUNNER_TEMP:-/tmp}/git-askpass.XXXXXX")
WORK=$(mktemp -d "${RUNNER_TEMP:-/tmp}/frank-memory-push.XXXXXX")
cleanup() { rm -f "$META" "$ASKPASS"; rm -rf "$WORK"; }
trap cleanup EXIT

# Verify BACKUP_REPO is private before cloning or pushing anything.
if ! printf 'Authorization: Bearer %s\nAccept: application/vnd.github+json\nX-GitHub-Api-Version: 2022-11-28\n' "$BACKUP_REPO_TOKEN" |
  curl -fsS -H @- "$API_BASE/repos/$BACKUP_REPO" -o "$META"; then
  echo "push-backup: failed to verify privacy of $BACKUP_REPO via GitHub API; refusing to push" >&2
  exit 1
fi

python3 - "$META" "$BACKUP_REPO" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
except Exception as e:
    sys.exit(f"push-backup: invalid GitHub API response when checking {sys.argv[2]} ({e}); refusing to push")
if data.get("private") is not True:
    sys.exit(f"push-backup: refusing to push to {sys.argv[2]} because repository is not private")
PY

chmod 700 "$ASKPASS"
cat > "$ASKPASS" <<'EOF'
#!/bin/sh
case "$1" in
  *Username*) printf '%s\n' "x-access-token" ;;
  *Password*) printf '%s\n' "$BACKUP_REPO_TOKEN" ;;
esac
EOF
export GIT_ASKPASS="$ASKPASS"
export GIT_TERMINAL_PROMPT=0

REMOTE_URL=${BACKUP_REMOTE_URL:-"https://github.com/${BACKUP_REPO}"}
git -c credential.helper= clone --depth 1 "$REMOTE_URL" "$WORK/repo"
mkdir -p "$WORK/repo/backups"

base=$(basename "$BACKUP_FILE")
cp "$BACKUP_FILE" "$WORK/repo/backups/$base"

"$SCRIPT_DIR/prune-backups.sh" "$WORK/repo/backups" "$DAYS"

if [ ! -f "$WORK/repo/backups/$base" ]; then
  echo "push-backup: newly added backup $base is missing after pruning; refusing to commit" >&2
  exit 1
fi

cd "$WORK/repo"
if [ -n "$(git status --porcelain -- backups)" ]; then
  git add -- backups
  git -c user.name="frank-memory backup" -c user.email="backup@localhost" \
    commit -m "backup: $base (${DAYS}d retention)

Automated by .github/workflows/backup.yml."
  git push origin HEAD
  echo "pushed $base to ${BACKUP_REPO}"
else
  echo "no new backup file to push"
fi
