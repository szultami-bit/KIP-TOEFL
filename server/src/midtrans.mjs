// Integrasi Midtrans Snap + logika status pembayaran (dipakai webhook & rekonsiliasi).
import { createHash, randomInt } from "node:crypto";
import { config, secrets } from "./config.mjs";
import { one, query } from "./db.mjs";

function authHeader(serverKey) {
  return `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;
}

// Order ID rapi & mudah dibaca: TOEFL-YYMMDD-XXXXXX (tanggal WIB + 6 karakter acak).
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // tanpa 0/O/1/I yang mudah tertukar
export function makeOrderId(now = new Date()) {
  const wib = new Date(now.getTime() + 7 * 3600 * 1000);
  const yymmdd = wib.toISOString().slice(2, 10).replaceAll("-", "");
  let code = "";
  for (let i = 0; i < 6; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `TOEFL-${yymmdd}-${code}`;
}

// Format waktu untuk parameter expiry Midtrans: "yyyy-MM-dd HH:mm:ss +0700".
export function midtransTime(date) {
  const wib = new Date(date.getTime() + 7 * 3600 * 1000);
  return `${wib.toISOString().slice(0, 19).replace("T", " ")} +0700`;
}

export async function createSnapTransaction(payload) {
  const serverKey = secrets.midtransServerKey();
  const res = await fetch(config.midtransSnapUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: authHeader(serverKey),
      // Notifikasi transaksi ini langsung ke backend VPS (mengganti URL lama di dashboard).
      "X-Override-Notification": config.webhookUrl,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  return { ok: res.ok, status: res.status, data };
}

export async function getMidtransStatus(orderId) {
  const serverKey = secrets.midtransServerKey();
  const res = await fetch(`${config.midtransApiBase}/v2/${encodeURIComponent(orderId)}/status`, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: authHeader(serverKey) },
    signal: AbortSignal.timeout(15_000),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  return { ok: res.ok, status: res.status, data };
}

export function sha512Hex(input) {
  return createHash("sha512").update(input).digest("hex");
}

// Verifikasi signature notifikasi: SHA512(order_id + status_code + gross_amount + kunci).
export function verifyNotificationSignature({ order_id, status_code, gross_amount, signature_key }) {
  const candidates = [secrets.midtransServerKey(), secrets.midtransSignatureKey()].filter(Boolean);
  const sig = String(signature_key || "").toLowerCase();
  return candidates.some((key) => sha512Hex(`${order_id}${status_code}${gross_amount}${key}`) === sig);
}

// Terjemahkan status Midtrans -> status di database, lalu simpan.
// Dipakai oleh webhook dan oleh pengecekan langsung (rekonsiliasi) bila webhook terlambat.
export async function applyMidtransStatus(transaction, midtransStatus) {
  const midtransAmount = Math.round(Number(midtransStatus.gross_amount));
  if (Number(transaction.amount) !== midtransAmount) {
    return { ok: false, httpStatus: 400, error: "Nominal transaksi tidak sesuai" };
  }

  const transactionStatus = String(midtransStatus.transaction_status || "");
  const fraudStatus = midtransStatus.fraud_status;

  let newStatus = transaction.status === "paid" ? "paid" : "pending";
  let paidAt = transaction.paid_at ?? null;
  let accessStatus = transaction.access_status ?? null;
  let accessExpiresAt = transaction.access_expires_at ?? null;

  const isPaid =
    transactionStatus === "settlement" ||
    (transactionStatus === "capture" && (!fraudStatus || String(fraudStatus).toLowerCase() === "accept"));

  if (isPaid) {
    newStatus = "paid";
    if (!paidAt) paidAt = new Date().toISOString();
    // Jangan reset peserta yang sudah mulai / selesai.
    if (accessStatus !== "in_progress" && accessStatus !== "completed") accessStatus = "unused";
    // Masa akses dihitung sejak pembayaran, hanya dibuat sekali.
    if (!accessExpiresAt) {
      const d = new Date(paidAt);
      d.setDate(d.getDate() + config.accessDays);
      accessExpiresAt = d.toISOString();
    }
  } else if (transaction.status !== "paid") {
    // Status gagal/kedaluwarsa tidak boleh menimpa transaksi yang sudah lunas.
    if (transactionStatus === "expire") newStatus = "expired";
    else if (["deny", "cancel", "failure"].includes(transactionStatus)) newStatus = "failed";
    else if (["refund", "partial_refund"].includes(transactionStatus)) newStatus = "refunded";
  } else if (["refund", "partial_refund"].includes(transactionStatus)) {
    newStatus = "refunded";
  }

  await query(
    `update public.payment_transactions
        set status = $2,
            midtrans_status = $3,
            midtrans_transaction_id = coalesce($4, midtrans_transaction_id),
            payment_type = coalesce($5, payment_type),
            paid_at = $6,
            access_status = $7,
            access_expires_at = $8,
            updated_at = now()
      where order_id = $1`,
    [
      transaction.order_id,
      newStatus,
      transactionStatus || null,
      midtransStatus.transaction_id ?? null,
      midtransStatus.payment_type ?? null,
      paidAt,
      accessStatus,
      accessExpiresAt,
    ],
  );

  return {
    ok: true,
    order_id: transaction.order_id,
    status: newStatus,
    transaction_status: transactionStatus,
    payment_type: midtransStatus.payment_type ?? transaction.payment_type ?? null,
    access_status: accessStatus,
    access_expires_at: accessExpiresAt,
  };
}

const TX_COLUMNS =
  "id, order_id, amount, status, customer_email, customer_name, product_code, payment_type, paid_at, access_status, access_expires_at, test_session_id, snap_token, snap_redirect_url, expires_at, created_at";

export async function findTransaction(orderId) {
  return one(`select ${TX_COLUMNS} from public.payment_transactions where order_id = $1`, [orderId]);
}

// Cek langsung ke Midtrans untuk transaksi yang masih pending (bila webhook belum datang).
export async function reconcileTransaction(transaction) {
  if (!transaction || transaction.status !== "pending") return null;
  if (!secrets.midtransServerKey()) return null;
  try {
    const { ok, status, data } = await getMidtransStatus(transaction.order_id);
    if (!ok || !data?.transaction_status) {
      // 404 = pembeli belum memilih metode bayar; biarkan pending.
      if (status !== 404) console.warn("[midtrans] status check gagal", transaction.order_id, status);
      return null;
    }
    const result = await applyMidtransStatus(transaction, data);
    return result.ok ? result : null;
  } catch (err) {
    console.warn("[midtrans] rekonsiliasi error", transaction.order_id, err.message);
    return null;
  }
}

export async function reconcilePendingForEmail(email, productCode) {
  const { rows } = await query(
    `select ${TX_COLUMNS} from public.payment_transactions
      where customer_email = $1 and product_code = $2 and status = 'pending'
        and created_at > now() - interval '3 days'
      order by created_at desc limit 3`,
    [email, productCode],
  );
  for (const tx of rows) await reconcileTransaction(tx);
}
