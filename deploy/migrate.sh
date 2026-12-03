#!/usr/bin/env bash
# Pindahkan data TOEFL dari cadangan Supabase (proyek lama yang di-pause) ke database VPS.
#   /opt/kip-toefl/import/db_cluster.backup.gz  -> tabel, fungsi skor, data tes
#   /opt/kip-toefl/import/storage.zip           -> audio listening & sertifikat
# Aman diulang: bila database VPS sudah berisi data, langkah database dilewati.
set -euo pipefail

APP=/opt/kip-toefl
IMP="$APP/import"
DEPLOY="$APP/current/deploy"
DUMP="$IMP/db_cluster.backup.gz"
STORAGE_ZIP="$IMP/storage.zip"
DB="docker exec -i kip-toefl-db psql -U postgres -d toefl -v ON_ERROR_STOP=1 -q"

log() { echo "[migrate] $*"; }

if docker exec kip-toefl-db psql -U postgres -d toefl -tAc "select to_regclass('public.payment_transactions')" | grep -q payment_transactions; then
  log "Database VPS sudah berisi data TOEFL; langkah database dilewati."
else
  [ -s "$DUMP" ] || { log "File $DUMP tidak ada"; exit 1; }
  log "1/4 Memulihkan cadangan Supabase ke database sementara..."
  docker rm -f kip-toefl-scratch >/dev/null 2>&1 || true
  docker run -d --name kip-toefl-scratch -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine >/dev/null
  for i in $(seq 1 60); do
    docker exec kip-toefl-scratch pg_isready -U postgres >/dev/null 2>&1 && break
    sleep 1
  done
  sleep 3
  gunzip -c "$DUMP" | docker exec -i kip-toefl-scratch psql -U postgres -q -v ON_ERROR_STOP=0 >"$IMP/restore.log" 2>&1 || true
  log "    (pesan error bagian internal Supabase di restore.log wajar: $(grep -c ERROR "$IMP/restore.log" || true) baris)"

  log "2/4 Mengambil skema & data public saja..."
  docker exec kip-toefl-scratch pg_dump -U postgres -d postgres -n public --no-owner --no-privileges >"$IMP/public.sql"
  COUNTS=$(docker exec kip-toefl-scratch psql -U postgres -d postgres -tAc \
    "select string_agg(relname||'='||n_live_tup, ', ' order by relname) from pg_stat_user_tables where schemaname='public'")
  docker rm -f kip-toefl-scratch >/dev/null
  log "    tabel: $COUNTS"

  log "3/4 Memasang ke database VPS..."
  $DB <"$DEPLOY/sql/00-compat.sql"
  $DB -c "drop schema public cascade"
  $DB <"$IMP/public.sql"
  $DB <"$DEPLOY/sql/20-post-migrate.sql"
  APP_PW=$(cat "$APP/secrets/db-app-password")
  printf "alter role toefl_app password '%s';\n" "$APP_PW" | $DB
  unset APP_PW
  log "    selesai: $($DB -tAc "select count(*) from public.payment_transactions") transaksi, $($DB -tAc "select count(*) from public.listening_questions") soal listening"
fi

if [ -s "$STORAGE_ZIP" ]; then
  log "4/4 Menyalin file audio & sertifikat..."
  rm -rf "$IMP/storage-unz"
  mkdir -p "$IMP/storage-unz"
  python3 -m zipfile -e "$STORAGE_ZIP" "$IMP/storage-unz/"
  SRC=$(find "$IMP/storage-unz" -mindepth 1 -maxdepth 1 -type d | head -1)
  mkdir -p "$APP/data/storage"
  cp -rn "$SRC"/. "$APP/data/storage/"
  rm -rf "$IMP/storage-unz"
  log "    audio: $(find "$APP/data/storage/listening-audio" -type f | wc -l) file, sertifikat: $(find "$APP/data/storage/certificates" -type f 2>/dev/null | wc -l) file"
else
  log "4/4 storage.zip tidak ada; file audio dilewati."
fi
