// Backend KIP TOEFL sekarang di VPS (bukan Supabase lagi).
// Semua panggilan lewat /api di domain yang sama; Vercel meneruskannya ke server VPS (lihat vercel.json).
// Nama SUPABASE_* dipertahankan supaya halaman-halaman lama tetap terbaca.
window.KIP_CONFIG = {
  API_URL: location.origin + "/api",
  SUPABASE_URL: location.origin + "/api",
  SUPABASE_ANON_KEY: "kip-vps"
};
