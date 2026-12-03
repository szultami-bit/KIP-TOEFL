// Pengiriman email lewat Resend (sama seperti sistem lama).
import { config, secrets } from "./config.mjs";

export function mailConfigured() {
  return Boolean(secrets.resendApiKey());
}

export async function sendEmail({ to, subject, html, attachments }) {
  const apiKey = secrets.resendApiKey();
  if (!apiKey) {
    const err = new Error("Kunci email (RESEND_API_KEY) belum terpasang di server.");
    err.code = "MAIL_NOT_CONFIGURED";
    throw err;
  }
  const res = await fetch(process.env.RESEND_API_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `${config.mailFromName} <${config.mailFromEmail}>`,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      ...(attachments ? { attachments } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const err = new Error(`Email gagal dikirim: ${data?.message || res.status}`);
    err.details = data;
    throw err;
  }
  return data;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
