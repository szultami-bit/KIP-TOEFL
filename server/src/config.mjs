// Konfigurasi layanan. Nilai rahasia (kunci Midtrans, Resend, dsb.) dibaca dari file
// yang hanya bisa dibaca root di VPS, bukan dari kode atau repo.
import { readFileSync, statSync } from "node:fs";

const env = process.env;

function int(name, fallback) {
  const v = Number.parseInt(env[name] ?? "", 10);
  return Number.isFinite(v) ? v : fallback;
}

function list(name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export const config = {
  port: int("PORT", 8080),
  databaseUrl: env.DATABASE_URL || "postgres://postgres@localhost:5432/toefl",
  storageDir: env.STORAGE_DIR || "/data/storage",

  // Alamat publik situs & API (lewat domain toefl.kampunginggrispontianak.com).
  publicSiteUrl: (env.PUBLIC_SITE_URL || "https://toefl.kampunginggrispontianak.com").replace(/\/+$/, ""),
  publicApiUrl: (env.PUBLIC_API_URL || "https://toefl.kampunginggrispontianak.com/api").replace(/\/+$/, ""),

  // Midtrans. Default tetap SANDBOX: pindah ke production hanya dengan sengaja.
  midtransEnv: env.MIDTRANS_ENV === "production" ? "production" : "sandbox",

  // Produk (harga dikunci di server, tidak dipercaya dari halaman).
  productCode: env.PRODUCT_CODE || "TOEFL_FULL_TEST",
  productName: env.PRODUCT_NAME || "KIP TOEFL Online Assessment",
  priceIdr: int("PRICE_IDR", 39000),
  accessDays: int("ACCESS_DAYS", 30),
  paymentExpiryMinutes: int("PAYMENT_EXPIRY_MINUTES", 60),
  // Hanya metode yang ditawarkan di halaman: QRIS, BCA VA, Mandiri, BNI, GoPay.
  enabledPayments: list("ENABLED_PAYMENTS", ["other_qris", "gopay", "bca_va", "echannel", "bni_va"]),

  // Asal (origin) yang boleh dipakai sebagai alamat kembali setelah bayar.
  allowedReturnOrigins: list("ALLOWED_RETURN_ORIGINS", [
    "https://toefl.kampunginggrispontianak.com",
    "https://kip-toefl.vercel.app",
    "https://kip-toefl-kip-games.vercel.app",
  ]),
  // Preview Vercel proyek kip-toefl (mis. kip-toefl-git-xxx-kip-games.vercel.app).
  allowedReturnPattern: new RegExp(env.ALLOWED_RETURN_PATTERN || "^https://kip-toefl-[a-z0-9-]+-kip-games\\.vercel\\.app$"),

  mailFromEmail: env.MAIL_FROM_EMAIL || "assessment@kampunginggrispontianak.com",
  mailFromName: env.MAIL_FROM_NAME || "Kampung Inggris Pontianak",
};

config.midtransSnapUrl =
  env.MIDTRANS_SNAP_URL ||
  (config.midtransEnv === "production"
    ? "https://app.midtrans.com/snap/v1/transactions"
    : "https://app.sandbox.midtrans.com/snap/v1/transactions");
config.midtransApiBase =
  env.MIDTRANS_API_BASE ||
  (config.midtransEnv === "production" ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com");
config.webhookUrl = `${config.publicApiUrl}/functions/v1/midtrans-webhook`;

// ---- Rahasia: dibaca ulang dari file bila file berubah (tanpa perlu restart) ----
const cache = new Map();

function readFileCached(file) {
  try {
    const st = statSync(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = readFileSync(file, "utf8").trim();
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    return "";
  }
}

// <NAMA>_FILE boleh berisi beberapa file dipisah koma; dipakai yang pertama berisi nilai
// (atau yang lolos validasi, bila validator diberikan).
function readSecret(envName, validate) {
  const direct = env[envName];
  if (direct && direct.trim()) return direct.trim();
  const files = String(env[`${envName}_FILE`] || "").split(",").map((f) => f.trim()).filter(Boolean);
  let fallback = "";
  for (const file of files) {
    const value = readFileCached(file);
    if (!value) continue;
    if (!validate || validate(value)) return value;
    if (!fallback) fallback = value;
  }
  return fallback;
}

export const secrets = {
  midtransServerKey: () => readSecret("MIDTRANS_SERVER_KEY", (v) => midtransKeyLooksValid(v)),
  // Opsional: beberapa akun Midtrans memakai "signature key" terpisah untuk notifikasi.
  midtransSignatureKey: () => readSecret("MIDTRANS_SIGNATURE_KEY"),
  resendApiKey: () => readSecret("RESEND_API_KEY"),
  otpHmacSecret: () => readSecret("OTP_HMAC_SECRET"),
  storageSigningSecret: () => readSecret("STORAGE_SIGNING_SECRET") || readSecret("OTP_HMAC_SECRET"),
};

// Kunci sandbox Midtrans selalu diawali "SB-Mid-server-". Dipakai untuk mencegah
// salah pasang kunci (mis. kunci production di mode sandbox) tanpa membuka isinya.
export function midtransKeyLooksValid(key) {
  if (!key) return false;
  if (config.midtransEnv === "sandbox") return key.startsWith("SB-Mid-server-");
  return key.startsWith("Mid-server-");
}
