# Backend KIP TOEFL di VPS

Mulai Desember 2026 backend toefl.kampunginggrispontianak.com pindah dari Supabase ke VPS Hostinger
(`srv2091961.hstgr.cloud`). Halaman tetap di Vercel; panggilan `/api/*` diteruskan Vercel ke VPS
(lihat `vercel.json`).

## Isi
- `server/` — API Node.js (tanpa framework): pembayaran Midtrans, webhook, cek akses, OTP email (Resend),
  mulai tes, sertifikat PDF, RPC tes (listening/reading/structure), file audio bertanda tangan.
- `deploy/docker-compose.yml` — Postgres 17 + API (HTTPS di port 8443 dengan sertifikat VPS yang sudah
  ada) + cadangan database harian (`/opt/kip-toefl/backups`, simpan 14 hari).
- `deploy/install.sh <sha>` — pasang/perbarui di VPS. `deploy/migrate.sh` — pindahkan data dari cadangan Supabase.
- `kip-backend.js` — pengganti supabase-js di halaman.

## Kunci (diisi pemilik langsung di VPS, tidak pernah lewat chat/repo)
- `/root/.kip-secrets/midtrans-server-key-sandbox` atau `midtrans-signature-key-sandbox` — Server Key Midtrans
  Sandbox (`SB-Mid-server-...`); dipakai yang formatnya cocok.
- `/root/.kip-secrets/resend-api-key` — API key Resend untuk email OTP & sertifikat.

Cek: `curl -sk https://127.0.0.1:8443/health` (atau https://toefl.kampunginggrispontianak.com/api/health).

## Alur bayar
1. Pembeli isi nama + email → `create-midtrans-transaction` (order `TOEFL-YYMMDD-XXXXXX`, nama ikut terkirim,
   metode bayar: QRIS, GoPay, BCA VA, Mandiri, BNI; batas bayar 60 menit; klik ulang memakai transaksi yang sama;
   email yang sudah lunas tidak diminta bayar lagi).
2. Bayar di halaman Midtrans (tab yang sama) → otomatis kembali ke situs, status dicek & dipantau otomatis.
3. Notifikasi Midtrans per transaksi diarahkan ke `/api/functions/v1/midtrans-webhook` (header X-Override-Notification),
   jadi tidak bergantung pada URL notifikasi di dashboard. Bila webhook terlambat, status diambil langsung dari Midtrans.
4. Verifikasi email (OTP) → mulai tes → sertifikat.

Midtrans masih **Sandbox**. Pindah ke production: ganti `MIDTRANS_ENV` di compose + isi Server Key production.
