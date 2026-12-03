// KIP TOEFL API — backend di VPS (pengganti Supabase).
import { readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { config, midtransKeyLooksValid, secrets } from "./config.mjs";
import { pool } from "./db.mjs";
import { HttpError, clientIp, readJsonBody, sendEmpty, sendJson } from "./http.mjs";
import { mailConfigured } from "./mail.mjs";
import { callRpc, insertReadingAttempt } from "./rpc.mjs";
import { createSignedUrlHandler, serveSignedObject } from "./storage.mjs";
import { checkPaymentAccess, emailOtp, startPaidTest } from "./functions/access.mjs";
import { issueCertificate } from "./functions/certificate.mjs";
import { createMidtransTransaction, midtransWebhook, paymentStatus } from "./functions/payment.mjs";

const VERSION = process.env.APP_VERSION || "dev";

const FUNCTIONS = {
  "create-midtrans-transaction": createMidtransTransaction,
  "midtrans-webhook": midtransWebhook,
  "payment-status": paymentStatus,
  "check-payment-access": checkPaymentAccess,
  "email-otp": emailOtp,
  "start-paid-test": startPaidTest,
  "issue-certificate": issueCertificate,
};

// Batas sederhana per IP untuk endpoint yang bisa disalahgunakan.
const LIMITS = { "create-midtrans-transaction": 20, "email-otp": 20, "payment-status": 120, "check-payment-access": 60, "start-paid-test": 30, "issue-certificate": 20 };
const hits = new Map();
function rateLimited(key, limitPerMinute) {
  const now = Date.now();
  const bucket = hits.get(key);
  if (!bucket || now - bucket.start > 60_000) {
    hits.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > limitPerMinute;
}
setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [k, v] of hits) if (v.start < cutoff) hits.delete(k);
}, 60_000).unref();

let lastDbErrorLog = 0;
async function health(res) {
  let db = false;
  try {
    await pool.query("select 1");
    db = true;
  } catch (err) {
    if (Date.now() - lastDbErrorLog > 60_000) {
      lastDbErrorLog = Date.now();
      console.error("[health] database tidak bisa diakses:", err.message);
    }
  }
  const key = secrets.midtransServerKey();
  sendJson(res, db ? 200 : 503, {
    ok: db,
    version: VERSION,
    db,
    midtrans_env: config.midtransEnv,
    midtrans_key: Boolean(key),
    midtrans_key_matches_env: midtransKeyLooksValid(key),
    mail_key: mailConfigured(),
    otp_secret: Boolean(secrets.otpHmacSecret()),
  });
}

async function route(req, res) {
  const url = new URL(req.url, "http://localhost");
  // Izinkan prefix /api (bila dipanggil lewat domain utama) maupun tanpa prefix.
  let pathname = url.pathname.replace(/^\/(api|toefl-api)(?=\/)/, "");

  if (req.method === "OPTIONS") return sendEmpty(res, 204, { "Access-Control-Max-Age": "86400" });
  if (pathname === "/health" || pathname === "/") return health(res);

  let m;
  if ((m = /^\/functions\/v1\/([a-z-]+)$/.exec(pathname))) {
    const fn = FUNCTIONS[m[1]];
    if (!fn) return sendJson(res, 404, { error: "Function not found" });
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST required" });
    const limit = LIMITS[m[1]];
    if (limit && rateLimited(`${m[1]}|${clientIp(req)}`, limit)) {
      return sendJson(res, 429, { success: false, ok: false, error: "Terlalu banyak permintaan. Coba lagi sebentar lagi." });
    }
    const body = await readJsonBody(req, m[1] === "midtrans-webhook" ? 200_000 : 1_000_000);
    const [status, payload] = await fn(body, req);
    return sendJson(res, status, payload);
  }

  if ((m = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(pathname))) {
    if (req.method !== "POST") return sendJson(res, 405, { message: "POST required" });
    const body = await readJsonBody(req);
    const [status, payload] = await callRpc(m[1], body);
    return sendJson(res, status, payload);
  }

  if (pathname === "/rest/v1/reading_attempts") {
    if (req.method !== "POST") return sendJson(res, 405, { message: "POST required" });
    const body = await readJsonBody(req, 2_000_000);
    const [status, payload] = await insertReadingAttempt(body);
    return status === 201 ? sendEmpty(res, 201) : sendJson(res, status, payload);
  }

  if ((m = /^\/storage\/v1\/object\/sign\/([a-z-]+)\/(.+)$/.exec(pathname))) {
    if (req.method === "GET" || req.method === "HEAD") return serveSignedObject(req, res, m[1], m[2], url.searchParams);
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      return createSignedUrlHandler(res, m[1], m[2], body);
    }
    return sendJson(res, 405, { message: "Method not allowed" });
  }

  return sendJson(res, 404, { error: "Not found" });
}

// HTTPS langsung di container (port khusus 8443) memakai sertifikat VPS yang sudah ada.
// Sertifikat dimuat ulang otomatis bila diperbarui (dicek tiap jam).
const TLS_CERT = process.env.TLS_CERT_FILE;
const TLS_KEY = process.env.TLS_KEY_FILE;
let tlsStamp = "";
function loadTls() {
  const stamp = `${statSync(TLS_CERT).mtimeMs}:${statSync(TLS_KEY).mtimeMs}`;
  const ctx = { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) };
  tlsStamp = stamp;
  return ctx;
}

async function handler(req, res) {
  const started = Date.now();
  try {
    await route(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, err.body);
    } else {
      console.error("[api] error tak terduga:", err);
      if (!res.headersSent) sendJson(res, 500, { success: false, ok: false, error: "Terjadi kesalahan pada server." });
    }
  } finally {
    const ms = Date.now() - started;
    if (!req.url.startsWith("/health")) {
      console.log(`${new Date().toISOString()} ${req.method} ${req.url.split("?")[0]} ${res.statusCode} ${ms}ms`);
    }
  }
}

const server = TLS_CERT && TLS_KEY ? https.createServer({ ...loadTls(), minVersion: "TLSv1.2" }, handler) : http.createServer(handler);

if (TLS_CERT && TLS_KEY) {
  setInterval(() => {
    try {
      const stamp = `${statSync(TLS_CERT).mtimeMs}:${statSync(TLS_KEY).mtimeMs}`;
      if (stamp !== tlsStamp) {
        server.setSecureContext(loadTls());
        console.log("[api] sertifikat TLS dimuat ulang");
      }
    } catch (err) {
      console.error("[api] gagal memuat ulang sertifikat:", err.message);
    }
  }, 60 * 60 * 1000).unref();
}

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 60_000;

server.listen(config.port, () => {
  console.log(`[api] KIP TOEFL API ${VERSION} ${TLS_CERT ? "https" : "http"} :${config.port} (midtrans ${config.midtransEnv})`);
});

function shutdown(signal) {
  console.log(`[api] ${signal} diterima, menutup server...`);
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
