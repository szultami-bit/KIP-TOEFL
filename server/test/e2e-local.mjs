// Uji alur lengkap terhadap API lokal + database hasil migrasi + Midtrans/Resend tiruan.
// Jalankan: API di :18080, mock di :19090 (lihat README uji).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const API = process.env.API || "http://127.0.0.1:18080";
const MOCK = process.env.MOCK || "http://127.0.0.1:19090";
const SERVER_KEY = process.env.TEST_SERVER_KEY;

const post = async (path, body) => {
  const r = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
};
const mockState = async () => (await fetch(MOCK + "/__state")).json();
const setStatus = async (status) =>
  fetch(MOCK + "/__state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status }) });

const email = `uji.${Date.now()}@kampunginggrispontianak.com`;
let step = 0;
const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

// 1. health
{
  const r = await fetch(API + "/health");
  const h = await r.json();
  assert.equal(h.db, true);
  assert.equal(h.midtrans_key_matches_env, true);
  ok("health: db + kunci midtrans terbaca");
}

// 2. buat transaksi baru
let orderId;
{
  const { status, data } = await post("/functions/v1/create-midtrans-transaction", {
    customer_email: email.toUpperCase(),
    customer_name: "  Budi   <Uji>  ",
    product_code: "HACK",
    return_url: "https://toefl.kampunginggrispontianak.com/?x=1#y",
  });
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.success, true);
  assert.match(data.order_id, /^TOEFL-\d{6}-[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(data.amount, 39000);
  orderId = data.order_id;
  const st = await mockState();
  const last = st.snapRequests.at(-1);
  assert.equal(last.payload.customer_details.first_name, "Budi Uji");
  assert.equal(last.payload.customer_details.email, email);
  assert.deepEqual(last.payload.enabled_payments, ["other_qris", "gopay", "bca_va", "echannel", "bni_va"]);
  assert.equal(last.payload.callbacks.finish, "https://toefl.kampunginggrispontianak.com/");
  assert.equal(last.payload.item_details[0].id, "TOEFL_FULL_TEST");
  assert.equal(last.payload.expiry.duration, 60);
  assert.match(last.headers["x-override-notification"], /\/functions\/v1\/midtrans-webhook$/);
  ok(`transaksi baru ${orderId}: nama, email, metode bayar, finish URL, notifikasi override benar`);
}

// 3. klik bayar lagi -> transaksi yang sama dipakai ulang
{
  const before = (await mockState()).snapRequests.length;
  const { data } = await post("/functions/v1/create-midtrans-transaction", { customer_email: email });
  assert.equal(data.reused, true);
  assert.equal(data.order_id, orderId);
  assert.equal((await mockState()).snapRequests.length, before);
  ok("klik ulang tidak membuat transaksi ganda");
}

// 4. status saat belum memilih metode (Midtrans 404) -> pending
{
  const { data } = await post("/functions/v1/payment-status", { order_id: orderId });
  assert.equal(data.status, "pending");
  assert.equal(data.can_continue_payment, true);
  assert.equal(data.redirect_url, undefined);
  ok("payment-status: pending, tautan bayar tidak dibocorkan");
}

// 5. webhook dengan signature salah ditolak
{
  const { status } = await post("/functions/v1/midtrans-webhook", {
    order_id: orderId, status_code: "200", gross_amount: "39000.00", signature_key: "salah",
  });
  assert.equal(status, 401);
  ok("webhook signature palsu ditolak");
}

// 6. webhook settlement (signature benar) -> paid
{
  const statusBody = { order_id: orderId, status_code: "200", gross_amount: "39000.00", transaction_status: "settlement", payment_type: "bank_transfer", transaction_id: "trx-1", fraud_status: "accept" };
  await setStatus(statusBody);
  const signature_key = createHash("sha512").update(`${orderId}20039000.00${SERVER_KEY}`).digest("hex");
  const { status, data } = await post("/functions/v1/midtrans-webhook", { ...statusBody, signature_key });
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.status, "paid");
  assert.ok(data.access_expires_at);
  ok("webhook settlement -> lunas, masa akses 30 hari terisi");
}

// 7. mencoba bayar lagi -> diberi tahu sudah lunas
{
  const { data } = await post("/functions/v1/create-midtrans-transaction", { customer_email: email });
  assert.equal(data.already_paid, true);
  ok("pembeli yang sudah lunas tidak diminta bayar lagi");
}

// 8. OTP: kirim, salah kode, kode benar
let verificationToken;
{
  const s1 = await post("/functions/v1/email-otp", { action: "send", email });
  assert.equal(s1.status, 200, JSON.stringify(s1.data));
  const mail = (await mockState()).emails.at(-1);
  const code = /letter-spacing:8px[^>]*>(\d{6})</.exec(mail.html)[1];
  const bad = await post("/functions/v1/email-otp", { action: "verify", email, verification_id: s1.data.verification_id, code: code === "111111" ? "222222" : "111111" });
  assert.equal(bad.status, 400);
  const good = await post("/functions/v1/email-otp", { action: "verify", email, verification_id: s1.data.verification_id, code });
  assert.equal(good.data.verified, true);
  verificationToken = good.data.verification_token;
  const again = await post("/functions/v1/email-otp", { action: "send", email });
  assert.equal(again.status, 429);
  ok("OTP: email terkirim, kode salah ditolak, kode benar lolos, kirim ulang <60 detik ditahan");
}

// 9. cek akses
{
  const { data } = await post("/functions/v1/check-payment-access", { email, verification_token: verificationToken });
  assert.equal(data.allowed, true);
  assert.equal(data.can_start, true);
  ok("cek akses: diizinkan mulai");
}

// 10. mulai tes + resume lewat RPC
let session;
{
  const { status, data } = await post("/functions/v1/start-paid-test", {
    email, verification_token: verificationToken, product_code: "TOEFL_FULL_TEST", participant_name: "Budi Uji", whatsapp: "0812", institution: "KIP",
  });
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.action, "start");
  session = data;
  const again = await post("/functions/v1/start-paid-test", { email, verification_token: verificationToken, participant_name: "Budi Uji" });
  assert.equal(again.data.action, "resume");
  assert.equal(again.data.session_id, session.session_id);
  const r = await post("/rest/v1/rpc/resume_full_test_session", { p_session_id: session.session_id, p_session_token: session.session_token });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.current_section, "listening");
  ok("start-paid-test membuat sesi; klik ulang melanjutkan sesi yang sama; RPC resume jalan");
}

// 11. RPC yang tidak diizinkan & token salah
{
  const blocked = await post("/rest/v1/rpc/start_full_test_session_v3", { p_participant_name: "x" });
  assert.equal(blocked.status, 404);
  const wrong = await post("/rest/v1/rpc/resume_full_test_session", { p_session_id: session.session_id, p_session_token: "00000000-0000-0000-0000-000000000000" });
  assert.ok(wrong.status >= 400);
  ok("RPC berbahaya (mulai tes tanpa bayar) tertutup; token salah ditolak");
}

// 12. manifest listening + URL audio bertanda tangan (dengan Range)
{
  const { status, data } = await post("/rest/v1/rpc/get_listening_student_manifest", { p_slug: "complete-test-5" });
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300));
  assert.equal(data.audio_segments.length, 10);
  assert.equal(data.questions.length, 50);
  assert.equal(JSON.stringify(data).includes("correct_option"), false);
  const seg = data.audio_segments[0];
  const signed = await post(`/storage/v1/object/sign/listening-audio/${seg.storage_path}`, { expiresIn: 7200 });
  assert.equal(signed.status, 200, JSON.stringify(signed.data));
  const audio = await fetch(API + "/storage/v1" + signed.data.signedURL, { headers: { range: "bytes=0-99" } });
  assert.equal(audio.status, 206);
  assert.equal((await audio.arrayBuffer()).byteLength, 100);
  const forged = await fetch(API + "/storage/v1" + signed.data.signedURL.replace(/token=[^&]+/, "token=AAAA"));
  assert.equal(forged.status, 403);
  ok("manifest listening tanpa kunci jawaban; audio bertanda tangan bisa diputar (Range) dan tidak bisa dipalsukan");
}

// 13. simpan hasil reading
{
  const id = crypto.randomUUID();
  const rec = { id, version: "1.3", participant_name: "Budi Uji", whatsapp: "0812", institution: null, started_at: new Date(Date.now() - 600000).toISOString(), submitted_at: new Date().toISOString(), elapsed_seconds: 600, auto_submitted: false, raw_score: 30, accuracy: 60, unanswered: 2, part1_score: 6, part2_score: 6, part3_score: 6, part4_score: 6, part5_score: 6, type_stats: [], answers: [], item_results: [] };
  const r1 = await fetch(API + "/rest/v1/reading_attempts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rec) });
  assert.equal(r1.status, 201);
  const r2 = await fetch(API + "/rest/v1/reading_attempts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rec) });
  assert.equal(r2.status, 409);
  assert.match((await r2.json()).message, /duplicate/);
  ok("hasil reading tersimpan; kirim ulang dikenali sebagai duplikat");
}

// 14. rekonsiliasi: lunas tanpa webhook tetap terdeteksi saat cek akses
{
  const email2 = `uji2.${Date.now()}@kampunginggrispontianak.com`;
  const { data: tx } = await post("/functions/v1/create-midtrans-transaction", { customer_email: email2, customer_name: "Sari" });
  await setStatus({ order_id: tx.order_id, status_code: "200", gross_amount: "39000.00", transaction_status: "settlement", payment_type: "qris", fraud_status: "accept" });
  const st = await post("/functions/v1/payment-status", { order_id: tx.order_id });
  assert.equal(st.data.status, "paid");
  ok("webhook terlambat: status lunas diambil langsung dari Midtrans");
}

console.log(`\nSemua ${step} uji lolos.`);
