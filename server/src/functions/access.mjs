// email-otp, check-payment-access, start-paid-test (port dari Supabase Edge Functions).
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { config, secrets } from "../config.mjs";
import { one, query, withTransaction } from "../db.mjs";
import { escapeHtml, sendEmail } from "../mail.mjs";
import { reconcilePendingForEmail } from "../midtrans.mjs";
import { isUuid, maskEmail, normalizeEmail, validEmail } from "../util.mjs";

// ---------------------------------------------------------------- email-otp
function hashCode(verificationId, email, code) {
  const secret = secrets.otpHmacSecret();
  if (!secret) throw new Error("OTP_HMAC_SECRET belum terpasang di server.");
  return createHmac("sha256", secret).update(`${verificationId}|${email}|${code}`).digest("hex");
}

function generateCode() {
  return String(100000 + randomInt(900000));
}

async function sendOtp(email, userAgent) {
  // Cegah klik berulang: minimal 60 detik antar pengiriman.
  const recent = await one(
    `select id from public.full_test_email_verifications
      where email = $1 and created_at >= now() - interval '60 seconds' limit 1`,
    [email],
  );
  if (recent) {
    return [429, { ok: false, error: "Tunggu sebentar sebelum meminta kode verifikasi lagi.", retry_after: 60 }];
  }
  // Maksimal 5 kode per email dalam 15 menit.
  const { count } = await one(
    `select count(*)::int as count from public.full_test_email_verifications
      where email = $1 and created_at >= now() - interval '15 minutes'`,
    [email],
  );
  if (count >= 5) {
    return [429, { ok: false, error: "Terlalu banyak permintaan kode. Coba lagi 15 menit lagi." }];
  }

  const verificationId = randomUUID();
  const code = generateCode();
  const codeHash = hashCode(verificationId, email, code);
  await query(
    `insert into public.full_test_email_verifications (id, email, code_hash, expires_at, request_user_agent)
     values ($1, $2, $3, now() + interval '10 minutes', $4)`,
    [verificationId, email, codeHash, userAgent ? String(userAgent).slice(0, 500) : null],
  );

  try {
    await sendEmail({
      to: email,
      // Teks email sama dengan sistem lama.
      subject: "Your KIP TOEFL verification code",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#17213a">
          <h2>KIP TOEFL Email Verification</h2>
          <p>Enter this verification code before starting your TOEFL diagnostic test:</p>
          <div style="font-size:34px;font-weight:800;letter-spacing:8px;padding:18px;text-align:center;background:#f3f6ff;border-radius:12px;margin:20px 0">${escapeHtml(code)}</div>
          <p>This code is valid for <strong>10 minutes</strong>.</p>
          <p style="color:#64748b;font-size:13px">If you did not request this verification code, you can ignore this email.</p>
          <p>Kampung Inggris Pontianak</p>
        </div>`,
    });
  } catch (err) {
    // Jangan tinggalkan kode yang tidak pernah terkirim.
    await query(`delete from public.full_test_email_verifications where id = $1`, [verificationId]);
    console.error("[otp] gagal kirim email:", err.message);
    const notConfigured = err.code === "MAIL_NOT_CONFIGURED";
    return [
      notConfigured ? 503 : 502,
      notConfigured
        ? { ok: false, code: "mail_not_configured", error: "Pengiriman kode lewat email belum aktif." }
        : { ok: false, error: "Email verifikasi tidak dapat dikirim." },
    ];
  }

  return [
    200,
    {
      ok: true,
      action: "send",
      verification_id: verificationId,
      masked_email: maskEmail(email),
      expires_in: 600,
      message: "Kode verifikasi terkirim.",
    },
  ];
}

async function verifyOtp(email, verificationId, code) {
  if (!isUuid(verificationId)) return [404, { ok: false, error: "Permintaan verifikasi tidak ditemukan." }];
  const v = await one(
    `select id, email, code_hash, verification_token, expires_at, verified_at, attempt_count, used_at
       from public.full_test_email_verifications where id = $1 and email = $2`,
    [verificationId, email],
  );
  if (!v) return [404, { ok: false, error: "Permintaan verifikasi tidak ditemukan." }];
  if (v.used_at) return [400, { ok: false, error: "Kode verifikasi ini sudah dipakai. Minta kode baru." }];
  if (new Date(v.expires_at).getTime() < Date.now()) {
    return [400, { ok: false, error: "Kode verifikasi sudah kedaluwarsa. Minta kode baru." }];
  }
  if (Number(v.attempt_count ?? 0) >= 5) {
    return [429, { ok: false, error: "Terlalu banyak percobaan salah. Minta kode baru." }];
  }
  if (v.verified_at) {
    return [200, { ok: true, action: "verify", verified: true, verification_id: v.id, verification_token: v.verification_token, email }];
  }
  if (hashCode(verificationId, email, code) !== v.code_hash) {
    const attempts = Number(v.attempt_count ?? 0) + 1;
    await query(`update public.full_test_email_verifications set attempt_count = $2 where id = $1`, [v.id, attempts]);
    return [400, { ok: false, error: "Kode verifikasi salah.", attempts_remaining: Math.max(0, 5 - attempts) }];
  }
  const verified = await one(
    `update public.full_test_email_verifications set verified_at = now() where id = $1 returning id, verification_token`,
    [v.id],
  );
  return [
    200,
    {
      ok: true,
      action: "verify",
      verified: true,
      verification_id: verified.id,
      verification_token: verified.verification_token,
      email,
      message: "Email berhasil diverifikasi.",
    },
  ];
}

export async function emailOtp(body, req) {
  const action = String(body?.action ?? "").trim();
  const email = normalizeEmail(body?.email);
  if (!validEmail(email)) return [400, { ok: false, error: "Masukkan alamat email yang valid." }];
  if (action === "send") return sendOtp(email, req.headers["user-agent"]);
  if (action === "verify") {
    const verificationId = String(body?.verification_id ?? "").trim();
    const code = String(body?.code ?? "").trim();
    if (!verificationId) return [400, { ok: false, error: "Verification ID wajib diisi." }];
    if (!/^\d{6}$/.test(code)) return [400, { ok: false, error: "Masukkan kode verifikasi 6 digit." }];
    return verifyOtp(email, verificationId, code);
  }
  return [400, { ok: false, error: "Aksi tidak valid." }];
}

// ------------------------------------------------------- check-payment-access
async function findVerification(email, verificationToken) {
  if (!isUuid(verificationToken)) return null;
  return one(
    `select id, email, verification_token, expires_at, verified_at, used_at, used_session_id
       from public.full_test_email_verifications where email = $1 and verification_token = $2`,
    [email, verificationToken],
  );
}

async function findActivePayment(email, productCode) {
  return one(
    `select id, order_id, amount, status, access_status, access_expires_at, paid_at
       from public.payment_transactions
      where customer_email = $1 and product_code = $2 and status = 'paid'
        and access_status in ('unused','in_progress') and access_expires_at > now()
      order by paid_at desc limit 1`,
    [email, productCode],
  );
}

export async function checkPaymentAccess(body) {
  const email = normalizeEmail(body?.email);
  const verificationToken = String(body?.verification_token ?? "").trim();
  const productCode = config.productCode;
  if (!email || !verificationToken) {
    return [400, { success: false, allowed: false, error: "Email dan verification_token wajib diisi" }];
  }

  // 1. Email harus benar-benar sudah diverifikasi.
  const v = await findVerification(email, verificationToken);
  if (!v || !v.verified_at) return [200, { success: true, allowed: false, reason: "email_not_verified" }];
  if (v.used_at) return [200, { success: true, allowed: false, reason: "verification_already_used" }];
  if (new Date(v.expires_at).getTime() < Date.now()) {
    return [200, { success: true, allowed: false, reason: "verification_expired" }];
  }

  // 2. Cari pembelian yang sudah lunas & masih aktif. Kalau belum ketemu tapi ada
  //    transaksi pending, cek langsung ke Midtrans (webhook bisa terlambat).
  let payment = await findActivePayment(email, productCode);
  if (!payment) {
    await reconcilePendingForEmail(email, productCode);
    payment = await findActivePayment(email, productCode);
  }
  if (!payment) {
    const pending = await one(
      `select order_id from public.payment_transactions
        where customer_email = $1 and product_code = $2 and status = 'pending' and expires_at > now()
        order by created_at desc limit 1`,
      [email, productCode],
    );
    return [200, { success: true, allowed: false, reason: pending ? "payment_pending" : "no_active_access" }];
  }

  // 3. Akses valid.
  return [
    200,
    {
      success: true,
      allowed: true,
      access_status: payment.access_status,
      can_start: payment.access_status === "unused",
      can_resume: payment.access_status === "in_progress",
      order_id: payment.order_id,
      paid_at: payment.paid_at,
      access_expires_at: payment.access_expires_at,
      product_code: productCode,
    },
  ];
}

// ---------------------------------------------------------- start-paid-test
export async function startPaidTest(body, req) {
  const email = normalizeEmail(body?.email);
  const verificationToken = String(body?.verification_token ?? "").trim();
  const productCode = config.productCode;
  const participantName = String(body?.participant_name ?? "").trim().slice(0, 120);
  const whatsapp = String(body?.whatsapp ?? "").trim().slice(0, 40);
  const institution = String(body?.institution ?? "").trim().slice(0, 160);

  if (!email || !verificationToken) return [400, { success: false, error: "Email dan verification_token wajib diisi" }];
  if (!participantName) return [400, { success: false, error: "Nama peserta wajib diisi" }];

  // 1. Validasi token verifikasi email.
  const v = await findVerification(email, verificationToken);
  if (!v || !v.verified_at) return [403, { success: false, reason: "email_not_verified" }];

  // Token sudah dipakai: kembalikan sesi yang sama bila masih berjalan.
  if (v.used_at && v.used_session_id) {
    const s = await one(`select id, session_token, status, current_section from public.full_test_sessions where id = $1`, [
      v.used_session_id,
    ]);
    if (s && s.status === "in_progress") {
      return [
        200,
        { success: true, action: "resume", can_start: false, can_resume: true, session_id: s.id, session_token: s.session_token, current_section: s.current_section },
      ];
    }
    return [409, { success: false, reason: "verification_already_used" }];
  }
  if (new Date(v.expires_at).getTime() < Date.now()) return [403, { success: false, reason: "verification_expired" }];

  // 2. Sudah ada tes berjalan? Jangan buat tes baru.
  const running = await one(
    `select id, order_id, test_session_id from public.payment_transactions
      where customer_email = $1 and product_code = $2 and status = 'paid'
        and access_status = 'in_progress' and test_session_id is not null
      order by paid_at desc limit 1`,
    [email, productCode],
  );
  if (running) {
    const s = await one(`select id, session_token, status, current_section from public.full_test_sessions where id = $1`, [
      running.test_session_id,
    ]);
    if (s) {
      await query(
        `update public.full_test_email_verifications set used_at = now(), used_session_id = $2, updated_at = now() where id = $1`,
        [v.id, s.id],
      );
      return [
        200,
        {
          success: true,
          action: "resume",
          can_start: false,
          can_resume: true,
          order_id: running.order_id,
          session_id: s.id,
          session_token: s.session_token,
          current_section: s.current_section,
        },
      ];
    }
  }

  // 3-6. Klaim pembelian unused yang aktif + buat sesi, dalam satu transaksi database.
  const sessionId = randomUUID();
  const sessionToken = randomUUID();
  const userAgent = req.headers["user-agent"] ? String(req.headers["user-agent"]).slice(0, 500) : null;

  const result = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `select id, order_id from public.payment_transactions
        where customer_email = $1 and product_code = $2 and status = 'paid'
          and access_status = 'unused' and test_session_id is null and access_expires_at > now()
        order by paid_at asc limit 1
        for update skip locked`,
      [email, productCode],
    );
    const payment = rows[0];
    if (!payment) return { error: [403, { success: false, reason: "no_active_access" }] };

    const claimed = await c.query(
      `update public.payment_transactions
          set access_status = 'in_progress', test_session_id = $2, updated_at = now()
        where id = $1 and access_status = 'unused' and test_session_id is null
        returning id`,
      [payment.id, sessionId],
    );
    if (!claimed.rowCount) return { error: [409, { success: false, reason: "access_already_started" }] };

    const started = await c.query(
      `insert into public.full_test_sessions
         (id, session_token, participant_name, whatsapp, institution, email, status, current_section, started_at, user_agent, updated_at)
       values ($1, $2, $3, $4, $5, $6, 'in_progress', 'listening', now(), $7, now())
       returning started_at`,
      [sessionId, sessionToken, participantName, whatsapp || null, institution || null, email, userAgent],
    );
    await c.query(
      `update public.full_test_email_verifications set used_at = now(), used_session_id = $2, updated_at = now() where id = $1`,
      [v.id, sessionId],
    );
    return { payment, startedAt: started.rows[0].started_at };
  });

  if (result.error) return result.error;
  return [
    200,
    {
      success: true,
      action: "start",
      can_start: true,
      can_resume: false,
      order_id: result.payment.order_id,
      session_id: sessionId,
      session_token: sessionToken,
      current_section: "listening",
      started_at: result.startedAt,
    },
  ];
}
