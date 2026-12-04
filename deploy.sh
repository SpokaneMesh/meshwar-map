#!/usr/bin/env bash
# deploy.sh — snapshot database, pull latest code, rebuild and restart app.
#
# Usage (production is root-owned, so this needs sudo):
#   sudo bash /opt/docker/meshwar-map/deploy.sh
#
# Production runs on vps004 (153.75.231.52 / NetBird 100.69.69.104) since 2026-12-04, from
# /opt/docker/meshwar-map, on branch `prod` pulled from Forgejo (inwmesh/wardrive, read-only key,
# ssh alias forgejo-wardrive). Develop on lab003, push to Forgejo (it mirrors to GitHub
# SpokaneMesh/meshwar-map); move `prod` to what should go live, then run this script on vps004.
# vps004 keeps its Traefik labels/networks as local edits in docker-compose.yml, and the Carto key
# in .env. Build there needs host networking: docker compose -f docker-compose.yml
# -f docker-compose.buildnet.yml build app (deploy.sh does this itself when the file exists).
#
# To restore from a backup:
#   gunzip -c backups/wardrive_YYYYMMDD_HHMMSS.sql.gz \
#     | docker compose exec -T postgres psql -U wardrive wardrive
#
# Options:
#   KEEP_BACKUPS=N  — number of backups to retain (default: 10)
#   SKIP_VERIFY=1   — skip the post-deploy HTTP checks

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
BACKUP_DIR="$SCRIPT_DIR/backups"
KEEP_BACKUPS="${KEEP_BACKUPS:-10}"
PUBLIC_URL="${PUBLIC_URL:-https://wardrive.inwmesh.org}"

# ── 1. Pre-flight ─────────────────────────────────────────────────────────────

echo ""
echo "╔══════════════════════════════════════════╗"
echo "║     MeshCore Wardrive — Deploy           ║"
echo "╚══════════════════════════════════════════╝"
echo ""

if ! docker compose -f "$COMPOSE_FILE" ps postgres --status running | grep -q postgres; then
  echo "✗ PostgreSQL container is not running — cannot snapshot. Aborting."
  exit 1
fi

ROLLBACK_TO=$(git -C "$SCRIPT_DIR" rev-parse --short HEAD)
echo "  Current HEAD: $ROLLBACK_TO $(git -C "$SCRIPT_DIR" log -1 --format='%s' | cut -c1-50)"

# The committed docker-compose.yml has NO Traefik networking or labels — those
# live only as an uncommitted local edit on the server. Deploying without them
# takes routing and TLS for wardrive.inwmesh.org down, and the failure is not
# obvious from container health. Refuse rather than risk it.
if ! git -C "$SCRIPT_DIR" status --porcelain docker-compose.yml | grep -q '^ M'; then
  echo ""
  echo "✗ docker-compose.yml is NOT locally modified."
  echo "  Production's Traefik networking/labels are an uncommitted edit to that"
  echo "  file. Their absence means someone reset it from git — deploying now"
  echo "  would break routing and TLS. Re-apply them before continuing."
  exit 1
fi
echo "  Traefik local edit: present ✓"

# ── 2. Snapshot database ──────────────────────────────────────────────────────

mkdir -p "$BACKUP_DIR"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/wardrive_${TIMESTAMP}.sql.gz"

echo "→ Snapshotting database..."
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_dump -U wardrive wardrive | gzip > "$BACKUP_FILE"
SIZE=$(du -sh "$BACKUP_FILE" | cut -f1)
echo "  Saved: $(basename "$BACKUP_FILE") ($SIZE)"

# ── 3. Rotate old backups ─────────────────────────────────────────────────────

BACKUP_COUNT=$(ls "$BACKUP_DIR"/wardrive_*.sql.gz 2>/dev/null | wc -l)
if [ "$BACKUP_COUNT" -gt "$KEEP_BACKUPS" ]; then
  DELETE_COUNT=$(( BACKUP_COUNT - KEEP_BACKUPS ))
  echo "→ Rotating backups (removing $DELETE_COUNT oldest, keeping $KEEP_BACKUPS)..."
  ls -t "$BACKUP_DIR"/wardrive_*.sql.gz | tail -n "$DELETE_COUNT" | xargs rm --
fi
echo "  Backups retained: $(ls "$BACKUP_DIR"/wardrive_*.sql.gz | wc -l)"

# ── 4. Pull latest code ───────────────────────────────────────────────────────

echo "→ Pulling latest code..."
cd "$SCRIPT_DIR"
# --ff-only: refuse rather than create a merge commit on the production tree.
# A merge here would mean production has code that exists nowhere else.
git pull --ff-only
echo "  Now at: $(git log -1 --format='%h %s' | cut -c1-58)"

# ── 5. Rebuild and restart ────────────────────────────────────────────────────

echo "→ Rebuilding and restarting app..."
source /etc/environment
# Build separately from "up": on vps004 the Docker bridge can't reach NetBird DNS, so
# npm install inside the build silently produced an image without node_modules and the
# app crash-looped (Cannot find module 'dotenv', 2026-12-04). The buildnet override
# gives the build host networking. The Dockerfile now also fails the build if the
# packages are missing, so a bad image can't replace the running one.
BUILD_FILES=(-f "$COMPOSE_FILE")
[ -f "$SCRIPT_DIR/docker-compose.buildnet.yml" ] && BUILD_FILES+=(-f "$SCRIPT_DIR/docker-compose.buildnet.yml")
docker compose "${BUILD_FILES[@]}" build app
docker compose -f "$COMPOSE_FILE" up -d app

# ── 6. Confirm startup ────────────────────────────────────────────────────────

echo "→ Waiting for app to start..."
sleep 6
docker compose -f "$COMPOSE_FILE" logs --tail=25 app
FAILED=0
state=$(docker compose -f "$COMPOSE_FILE" ps app --format '{{.State}}' 2>/dev/null || true)
if [ "$state" != "running" ]; then
  echo "✗ app container is '$state', not running."
  FAILED=1
fi

# ── 7. Verify ─────────────────────────────────────────────────────────────────

# Check the PUBLIC url, not localhost. Production removed the host port mapping
# and routes through Traefik, so nothing listens on the host — curling
# localhost:3000 returns 000 even on a perfectly healthy deploy.
if [ "${SKIP_VERIFY:-0}" != "1" ]; then
  echo ""
  echo "→ Verifying..."
  for path in /api/app-config / /api/samples; do
    code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "${PUBLIC_URL}${path}" || echo 000)
    printf "  %-16s HTTP %s\n" "$path" "$code"
    [ "$code" = "200" ] || FAILED=1
  done
  echo "  (000 = unreachable — check Traefik; 5xx = app up but erroring)"
fi

ROLLBACK_CMD="git -C $SCRIPT_DIR reset --hard $ROLLBACK_TO && docker compose ${BUILD_FILES[*]} build app && docker compose -f $COMPOSE_FILE up -d app"
if [ "$FAILED" = "1" ]; then
  echo ""
  echo "✗ Deploy FAILED verification. The site may be down."
  echo "  Backup:   $BACKUP_FILE"
  echo "  Rollback: $ROLLBACK_CMD"
  exit 1
fi

echo ""
echo "✓ Deploy complete."
echo "  Backup:   $BACKUP_FILE"
echo "  Rollback: $ROLLBACK_CMD"
echo ""
