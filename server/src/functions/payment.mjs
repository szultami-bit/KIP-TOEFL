// create-midtrans-transaction, midtrans-webhook, payment-status
import { config, midtransKeyLooksValid, secrets } from "../config.mjs";
import { one, query } from "../db.mjs";
import {
  applyMidtransStatus,
  createSnapTransaction,
  findTransaction,
  getMidtransStatus,
  makeOrderId,
  midtransTime,
  reconcileTransaction,
  verifyNotificationSignature,
} from "../midtrans.mjs";
import { cleanName, normalizeEmail, validEmail } from "../util.mjs";

function returnUrlFrom(body) {
  const raw = typeof body?.return_url === "string" ? body.return_url.trim() : "";
  if (!raw) return config.publicSiteUrl + "/";
  try {
    const u = new URL(raw);
    const origin = u.origin;
    if (!config.allowedReturnOrigins.includes(origin) && !config.allowedReturnPattern.test(origin)) {
      return config.publicSiteUrl + "/";
    }
    // Tanpa query/hash: Midtrans menambahkan ?order_id=..&transaction_status=.. sendiri.
    return `${origin}${u.pathname}`;
  } catch {
    return config.publicSiteUrl + "/";
  }
}

// POST /functions/v1/create-midtrans-transaction
// body: { customer_email, customer_name?, return_url? }
export async function createMidtransTransaction(body) {
  const serverKey = secrets.midtransServerKey();
  if (!serverKey) {
    return [503, { success: false, error: "Pembayaran belum aktif: kunci Midtrans belum dipasang di server." }];
  }
  if (!midtransKeyLooksValid(serverKey)) {
    return [503, { success: false, error: `Kunci Midtrans di server tidak cocok dengan mode ${config.midtransEnv}.` }];
  }

  const email = normalizeEmail(body?.customer_email);
  if (!validEmail(email)) return [400, { success: false, error: "Email wajib diisi dengan benar." }];
  const name = cleanName(body?.customer_name);

  // Jangan percaya product_code/harga dari halaman: dikunci di server.
  const productCode = config.productCode;
  const amount = config.priceIdr;

  // 1) Sudah punya akses aktif? Jangan sampai membayar dua kali.
  const active = await one(
    `select order_id, access_status, access_expires_at from public.payment_transactions
      where customer_email = $1 and product_code = $2 and status = 'paid'
        and access_status in ('unused','in_progress') and access_expires_at > now()
      order by paid_at desc limit 1`,
    [email, productCode],
  );
  if (active) {
    return [
      200,
      {
        success: true,
        already_paid: true,
        order_id: active.order_id,
        access_status: active.access_status,
        access_expires_at: active.access_expires_at,
        customer_email: email,
      },
    ];
  }

  // 2) Masih ada transaksi pending yang belum kedaluwarsa? Pakai lagi (tidak bikin transaksi ganda).
  const pending = await one(
    `select order_id, snap_token, snap_redirect_url, expires_at, customer_name from public.payment_transactions
      where customer_email = $1 and product_code = $2 and status = 'pending'
        and snap_token is not null and expires_at > now() + interval '3 minutes'
      order by created_at desc limit 1`,
    [email, productCode],
  );
  if (pending) {
    if (name && !pending.customer_name) {
      await query(`update public.payment_transactions set customer_name = $2, updated_at = now() where order_id = $1`, [
        pending.order_id,
        name,
      ]);
    }
    return [
      200,
      {
        success: true,
        reused: true,
        order_id: pending.order_id,
        amount,
        status: "pending",
        customer_email: email,
        product_code: productCode,
        token: pending.snap_token,
        redirect_url: pending.snap_redirect_url,
        expires_at: pending.expires_at,
      },
    ];
  }

  // 3) Buat transaksi baru.
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.paymentExpiryMinutes * 60 * 1000);
  const finishUrl = returnUrlFrom(body);
  let orderId = makeOrderId(now);
  for (let i = 0; i < 3; i++) {
    const exists = await one(`select 1 from public.payment_transactions where order_id = $1`, [orderId]);
    if (!exists) break;
    orderId = makeOrderId(now);
  }

  const payload = {
    transaction_details: { order_id: orderId, gross_amount: amount },
    customer_details: {
      ...(name ? { first_name: name } : {}),
      email,
    },
    item_details: [
      {
        id: productCode,
        price: amount,
        quantity: 1,
        name: config.productName.slice(0, 50),
        category: "Online Test",
        merchant_name: "Kampung Inggris Pontianak",
      },
    ],
    enabled_payments: config.enabledPayments,
    credit_card: { secure: true },
    expiry: { start_time: midtransTime(now), unit: "minute", duration: config.paymentExpiryMinutes },
    page_expiry: { duration: config.paymentExpiryMinutes, unit: "minutes" },
    callbacks: { finish: finishUrl, error: finishUrl },
    gopay: { enable_callback: true, callback_url: finishUrl },
    custom_field1: "KIP TOEFL",
  };

  const snap = await createSnapTransaction(payload);
  if (!snap.ok) {
    console.error("[midtrans] Snap ditolak:", snap.status, JSON.stringify(snap.data).slice(0, 500));
    const msg = Array.isArray(snap.data?.error_messages) ? snap.data.error_messages.join("; ") : "";
    return [
      snap.status >= 400 && snap.status < 600 ? snap.status : 502,
      { success: false, error: `Midtrans menolak transaksi${msg ? `: ${msg}` : ""}` },
    ];
  }
  if (!snap.data?.token || !snap.data?.redirect_url) {
    return [502, { success: false, error: "Midtrans tidak mengembalikan token pembayaran yang lengkap." }];
  }

  await query(
    `insert into public.payment_transactions
       (order_id, amount, status, customer_email, customer_name, product_code,
        snap_token, snap_redirect_url, expires_at, access_status, updated_at)
     values ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, 'unused', now())`,
    [orderId, amount, email, name || null, productCode, snap.data.token, snap.data.redirect_url, expiresAt.toISOString()],
  );

  return [
    200,
    {
      success: true,
      order_id: orderId,
      amount,
      status: "pending",
      customer_email: email,
      product_code: productCode,
      token: snap.data.token,
      redirect_url: snap.data.redirect_url,
      expires_at: expiresAt.toISOString(),
    },
  ];
}

// POST /functions/v1/midtrans-webhook  (dipanggil server Midtrans)
export async function midtransWebhook(body) {
  if (!secrets.midtransServerKey()) return [500, { error: "Kunci Midtrans belum tersedia" }];
  const { order_id, status_code, gross_amount, signature_key } = body || {};
  if (!order_id || !status_code || !gross_amount || !signature_key) {
    return [400, { error: "Notification Midtrans tidak lengkap" }];
  }
  // 1. Verifikasi signature.
  if (!verifyNotificationSignature(body)) {
    console.error("[webhook] signature tidak valid untuk", order_id);
    return [401, { error: "Invalid signature" }];
  }
  // 2. Cari transaksi.
  const transaction = await findTransaction(order_id);
  if (!transaction) {
    // Notifikasi uji dari dashboard memakai order_id palsu: jawab 200 supaya tidak diulang-ulang.
    console.warn("[webhook] order tidak dikenal:", order_id);
    return [200, { success: false, ignored: true, error: "Order ID tidak ditemukan" }];
  }
  // 3. Ambil status terbaru langsung dari Midtrans (jangan percaya isi notifikasi).
  const status = await getMidtransStatus(order_id);
  if (!status.ok) {
    console.error("[webhook] gagal cek status", order_id, status.status);
    return [502, { error: "Gagal memverifikasi status ke Midtrans" }];
  }
  // 4-6. Cek nominal, terjemahkan status, simpan.
  const result = await applyMidtransStatus(transaction, status.data);
  if (!result.ok) return [result.httpStatus || 400, { error: result.error }];
  return [200, { success: true, ...result }];
}

// POST /functions/v1/payment-status  body: { order_id }
// Dipakai halaman saat pembeli kembali dari Midtrans. Hanya mengembalikan status.
export async function paymentStatus(body) {
  const orderId = String(body?.order_id ?? "").trim();
  if (!/^[A-Za-z0-9._~-]{6,60}$/.test(orderId)) return [400, { success: false, error: "order_id tidak valid" }];
  let tx = await findTransaction(orderId);
  if (!tx) return [404, { success: false, error: "Transaksi tidak ditemukan" }];
  if (tx.status === "pending") {
    await reconcileTransaction(tx);
    tx = await findTransaction(orderId);
  }
  const expired = tx.status === "pending" && tx.expires_at && new Date(tx.expires_at).getTime() < Date.now();
  return [
    200,
    {
      success: true,
      order_id: tx.order_id,
      status: expired ? "expired" : tx.status,
      payment_type: tx.payment_type,
      access_status: tx.status === "paid" ? tx.access_status : null,
      access_expires_at: tx.status === "paid" ? tx.access_expires_at : null,
      // Halaman bayar dibuka lagi lewat create-midtrans-transaction (pakai email pembeli),
      // jadi tautan bayar tidak dibagikan ke siapa pun yang hanya tahu order_id.
      can_continue_payment: tx.status === "pending" && !expired && Boolean(tx.snap_redirect_url),
    },
  ];
}
