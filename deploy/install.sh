#!/usr/bin/env bash
# Pasang / perbarui layanan KIP TOEFL di VPS (jalankan sebagai root):
#   bash install.sh <commit-sha>
# - Kode diambil dari repo szultami-bit/KIP-TOEFL pada commit tertentu.
# - Rahasia buatan server dibuat sekali dan tidak pernah ditampilkan.
# - Tidak menyentuh gerbang Caddy games; API berjalan sendiri di port 8443.
set -euo pipefail

SHA="${1:?pakai: bash install.sh <commit-sha>}"
APP=/opt/kip-toefl
REPO=szultami-bit/KIP-TOEFL
TLS=/var/lib/docker/volumes/kip-edurace-https_caddy-data/_data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/srv2091961.hstgr.cloud

log() { echo "[install] $*"; }

install -d -m 755 "$APP" "$APP/data" "$APP/data/storage"
install -d -m 700 "$APP/secrets" "$APP/import" "$APP/releases" "$APP/backups"

# 1) Kode pada commit yang ditentukan
REL="$APP/releases/$SHA"
if [ ! -d "$REL/server" ]; then
  log "Mengambil kode $SHA ..."
  TMP=$(mktemp -d)
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$SHA" | tar -xz -C "$TMP" --strip-components=1
  mkdir -p "$REL"
  cp -r "$TMP/server" "$TMP/deploy" "$REL/"
  rm -rf "$TMP"
fi
ln -sfn "$REL" "$APP/current"

# 2) Rahasia buatan server
for f in db-superuser-password db-app-password otp-hmac-secret storage-signing-secret; do
  [ -s "$APP/secrets/$f" ] || (umask 077 && openssl rand -hex 32 >"$APP/secrets/$f")
done

# 3) File kunci dari pemilik: disiapkan kosong bila belum ada (diisi pemilik sendiri)
install -d -m 700 /root/.kip-secrets
for f in midtrans-server-key-sandbox midtrans-signature-key-sandbox resend-api-key; do
  [ -e "/root/.kip-secrets/$f" ] || install -m 600 /dev/null "/root/.kip-secrets/$f"
done

# 4) Prasyarat
[ -s "$TLS/srv2091961.hstgr.cloud.crt" ] && [ -s "$TLS/srv2091961.hstgr.cloud.key" ] || {
  log "Sertifikat srv2091961.hstgr.cloud tidak ditemukan di $TLS"; exit 1; }
if ss -ltn | grep -q ':8443 ' && ! docker ps --format '{{.Names}}' | grep -qx kip-toefl-api; then
  log "Port 8443 sudah dipakai layanan lain; dibatalkan."; exit 1
fi

# 5) Database dulu, lalu migrasi data (bila belum), lalu API & cadangan
cd "$APP/current/deploy"
export APP_VERSION="$SHA"
docker compose -p kip-toefl up -d db
for i in $(seq 1 60); do
  docker exec kip-toefl-db pg_isready -U postgres -d toefl >/dev/null 2>&1 && break
  sleep 2
done
if [ -s "$APP/import/db_cluster.backup.gz" ]; then
  bash "$APP/current/deploy/migrate.sh"
else
  log "Belum ada cadangan di $APP/import; migrasi dilewati."
fi
docker compose -p kip-toefl up -d --build api backup

# 6) Buka port 8443 di firewall (disetujui pemilik)
if command -v ufw >/dev/null 2>&1; then ufw allow 8443/tcp comment 'KIP TOEFL API' >/dev/null || true; fi

sleep 3
log "Status:"
curl -sk --max-time 10 https://127.0.0.1:8443/health || true
echo
log "Selesai ($SHA)."
