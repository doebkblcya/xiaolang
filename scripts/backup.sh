#!/usr/bin/env bash
# Daily backup of a Compose deployment: consistent SQLite snapshot + config + plugins
# -> tar.gz -> rclone upload (e.g. Cloudflare R2) -> retention cleanup.
#
# Usage:
#   APP_DIR=/home/me/xiaolang scripts/backup.sh          # back up and upload
#   APP_DIR=/home/me/xiaolang scripts/backup.sh --local  # local archive only
#
# The database runs in WAL mode while the bot is up, so copying the file would miss
# uncommitted pages; sqlite3 .backup takes an online consistent snapshot instead.
# Old backups are only removed after an upload has been verified.
#
# Environment (defaults in brackets):
#   APP_DIR          deployment directory containing compose.yml and data/ [current directory]
#   BACKUP_DIR       local archive directory [$APP_DIR/backups]
#   RCLONE_REMOTE    rclone destination [r2:xiaolang-backups]
#   KEEP_LOCAL_DAYS  local retention in days [14]
#   KEEP_REMOTE_DAYS remote retention in days [90]
set -Eeuo pipefail

APP_DIR="$(cd "${APP_DIR:-.}" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
RCLONE_REMOTE="${RCLONE_REMOTE:-r2:xiaolang-backups}"
KEEP_LOCAL_DAYS="${KEEP_LOCAL_DAYS:-14}"
KEEP_REMOTE_DAYS="${KEEP_REMOTE_DAYS:-90}"
LOG_FILE="$BACKUP_DIR/backup.log"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
log() { printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG_FILE"; }
fail() { log "ERROR: $*"; echo "backup failed: $*" >&2; exit 1; }

case "${1:-}" in
  --local) UPLOAD=false ;;
  "") UPLOAD=true ;;
  *) echo "usage: $0 [--local]" >&2; exit 2 ;;
esac

DB="$APP_DIR/data/xiaolang.sqlite"
command -v sqlite3 >/dev/null || fail "sqlite3 is not installed"
[[ -f "$DB" ]] || fail "database not found: $DB"
if $UPLOAD; then command -v rclone >/dev/null || fail "rclone is not installed"; fi

STAMP="$(date +%Y%m%d-%H%M%S)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
umask 077
mkdir -p "$WORK/data"

log "start: $APP_DIR"
sqlite3 "$DB" ".timeout 10000" ".backup '$WORK/data/xiaolang.sqlite'" || fail "sqlite3 .backup failed"
[[ "$(sqlite3 "$WORK/data/xiaolang.sqlite" 'PRAGMA quick_check;')" == ok ]] || fail "snapshot failed quick_check"

# Everything except the live database files is small and copied as-is.
for item in data/settings.json data/panel-auth.json data/persona data/wiki data/skills config.local.json .env compose.yml plugins; do
  [[ -e "$APP_DIR/$item" ]] && cp -a "$APP_DIR/$item" "$WORK/$item"
done

# Detect a concurrent Wiki commit between the SQLite snapshot and Markdown copy.
if [[ "$(sqlite3 "$WORK/data/xiaolang.sqlite" "SELECT count(*) FROM sqlite_master WHERE name='wiki_pages'")" == 1 ]]; then
  wiki_versions() {
    sqlite3 "$1" ".timeout 10000" "SELECT id,updated,dirty FROM wiki_pages ORDER BY id; SELECT id FROM wiki_removed ORDER BY id;"
  }
  snapshot_versions="$(wiki_versions "$WORK/data/xiaolang.sqlite")" || fail "cannot check Wiki snapshot"
  live_versions="$(wiki_versions "$DB")" || fail "cannot check Wiki versions"
  [[ "$snapshot_versions" == "$live_versions" ]] || fail "Wiki changed during backup, retry"
fi

ARCHIVE="$BACKUP_DIR/xiaolang-backup-$STAMP.tar.gz"
tar -czf "$ARCHIVE" -C "$WORK" . || fail "tar failed"
log "archive: $(basename "$ARCHIVE") ($(du -h "$ARCHIVE" | cut -f1))"

if $UPLOAD; then
  rclone copy "$ARCHIVE" "$RCLONE_REMOTE/" >> "$LOG_FILE" 2>&1 || fail "upload failed"
  local_size="$(stat -c %s "$ARCHIVE")"
  remote_size="$(rclone lsl "$RCLONE_REMOTE/" 2>/dev/null | awk -v f="$(basename "$ARCHIVE")" '$4 == f {print $1}')"
  [[ "$remote_size" == "$local_size" ]] || fail "upload check failed: remote ${remote_size:-missing} != local $local_size"
  rclone delete "$RCLONE_REMOTE/" --min-age "${KEEP_REMOTE_DAYS}d" --include 'xiaolang-backup-*.tar.gz' >> "$LOG_FILE" 2>&1 \
    || log "WARN: remote retention cleanup failed"
  log "uploaded: $RCLONE_REMOTE/$(basename "$ARCHIVE")"
fi

find "$BACKUP_DIR" -maxdepth 1 -name 'xiaolang-backup-*.tar.gz' -mtime "+$KEEP_LOCAL_DAYS" -delete
log "done"
