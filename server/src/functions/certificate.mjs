// issue-certificate: membuat PDF sertifikat, menyimpannya di VPS, mengirim via email (Resend),
// dan mengembalikan tautan unduh bertanda tangan. Desain PDF sama persis dengan versi lama.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { one, query } from "../db.mjs";
import { escapeHtml, sendEmail } from "../mail.mjs";
import { objectExists, putObject, signedUrl } from "../storage.mjs";
import { isUuid } from "../util.mjs";

const LOGO = readFileSync(new URL("../../assets/kip-logo-cert.jpg", import.meta.url));

function safeText(value) {
  return String(value ?? "").replace(/[–—]/g, "-");
}

function fitFontSize(text, font, maxWidth, startSize, minSize = 16) {
  let size = startSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) size -= 1;
  return size;
}

export async function buildCertificatePdf(row) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([841.89, 595.28]); // A4 landscape
  const { width, height } = page.getSize();
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  const logo = await pdf.embedJpg(LOGO);
  const navy = rgb(0.025, 0.086, 0.2);
  const red = rgb(0.8, 0.03, 0.13);
  const slate = rgb(0.34, 0.41, 0.5);
  const line = rgb(0.82, 0.86, 0.91);
  const pale = rgb(0.965, 0.977, 0.995);
  const gold = rgb(0.86, 0.63, 0.16);
  const green = rgb(0.08, 0.5, 0.24);
  const paleGreen = rgb(0.93, 0.99, 0.95);

  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  page.drawRectangle({ x: 16, y: 16, width: width - 32, height: height - 32, borderColor: navy, borderWidth: 3 });
  page.drawRectangle({ x: 25, y: 25, width: width - 50, height: height - 50, borderColor: gold, borderWidth: 1 });
  page.drawImage(logo, { x: 49, y: height - 119, width: 74, height: 74 });
  page.drawText("KAMPUNG INGGRIS PONTIANAK", { x: 145, y: height - 67, size: 15.5, font: bold, color: navy });
  page.drawText("Independent English Education & Assessment", { x: 145, y: height - 87, size: 9, font: helv, color: slate });
  page.drawRectangle({ x: width - 224, y: height - 91, width: 164, height: 28, color: pale, borderColor: line, borderWidth: 1 });
  page.drawText("DIGITAL CERTIFICATE - VERIFIED", { x: width - 210, y: height - 81, size: 8.3, font: bold, color: navy });

  const title = "CERTIFICATE OF COMPLETION";
  const tw = bold.widthOfTextAtSize(title, 29);
  page.drawText(title, { x: (width - tw) / 2, y: height - 151, size: 29, font: bold, color: navy });
  const sub = "TOEFL ITP-STYLE DIAGNOSTIC TEST";
  const sw = bold.widthOfTextAtSize(sub, 12.2);
  page.drawText(sub, { x: (width - sw) / 2, y: height - 174, size: 12.2, font: bold, color: red });
  const certifies = "This certifies that";
  const cw = italic.widthOfTextAtSize(certifies, 11.5);
  page.drawText(certifies, { x: (width - cw) / 2, y: height - 212, size: 11.5, font: italic, color: slate });

  const name = safeText(row.participant_name);
  const nameSize = fitFontSize(name, bold, width - 180, 30, 20);
  const nw = bold.widthOfTextAtSize(name, nameSize);
  page.drawText(name, { x: (width - nw) / 2, y: height - 251, size: nameSize, font: bold, color: navy });
  page.drawLine({ start: { x: 145, y: height - 263 }, end: { x: width - 145, y: height - 263 }, thickness: 1, color: line });
  const body = "has completed the KIP TOEFL ITP-style diagnostic full test.";
  const bw = helv.widthOfTextAtSize(body, 11);
  page.drawText(body, { x: (width - bw) / 2, y: height - 286, size: 11, font: helv, color: slate });

  const totalX = 58, totalY = 151, totalW = 196, totalH = 123;
  page.drawRectangle({ x: totalX, y: totalY, width: totalW, height: totalH, color: rgb(0.995, 0.995, 0.985), borderColor: gold, borderWidth: 1.5 });
  page.drawText("ESTIMATED TOEFL ITP", { x: totalX + 24, y: totalY + 93, size: 10.2, font: bold, color: navy });
  page.drawText("PRACTICE SCORE", { x: totalX + 42, y: totalY + 76, size: 10.2, font: bold, color: navy });
  const total = String(row.estimated_toefl_score ?? "-");
  const totalTextW = bold.widthOfTextAtSize(total, 41);
  page.drawText(total, { x: totalX + (totalW - totalTextW) / 2, y: totalY + 27, size: 41, font: bold, color: navy });

  const cards = [
    ["LISTENING", "COMPREHENSION", String(row.listening_scaled ?? "-")],
    ["STRUCTURE &", "WRITTEN EXPRESSION", String(row.structure_scaled ?? "-")],
    ["READING", "COMPREHENSION", String(row.reading_scaled ?? "-")],
  ];
  const cardW = 158, cardH = 110, gap = 13, cardY = 163;
  let x = 278;
  for (const [line1, line2, score] of cards) {
    page.drawRectangle({ x, y: cardY, width: cardW, height: cardH, color: pale, borderColor: line, borderWidth: 1 });
    const l1w = bold.widthOfTextAtSize(line1, 8.8);
    page.drawText(line1, { x: x + (cardW - l1w) / 2, y: cardY + 82, size: 8.8, font: bold, color: slate });
    const l2w = bold.widthOfTextAtSize(line2, 8.8);
    page.drawText(line2, { x: x + (cardW - l2w) / 2, y: cardY + 66, size: 8.8, font: bold, color: slate });
    const scoreW = bold.widthOfTextAtSize(score, 32);
    page.drawText(score, { x: x + (cardW - scoreW) / 2, y: cardY + 22, size: 32, font: bold, color: navy });
    x += cardW + gap;
  }

  page.drawLine({ start: { x: 55, y: 126 }, end: { x: width - 55, y: 126 }, thickness: 1, color: line });
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", day: "2-digit", month: "long", year: "numeric" });
  const completed = fmt.format(row.completed_at ? new Date(row.completed_at) : new Date());
  page.drawText("Certificate ID", { x: 60, y: 99, size: 8.4, font: bold, color: navy });
  page.drawText(safeText(row.certificate_id), { x: 125, y: 99, size: 8.4, font: helv, color: navy });
  page.drawText("Assessment Date", { x: 332, y: 99, size: 8.4, font: bold, color: navy });
  page.drawText(completed, { x: 412, y: 99, size: 8.4, font: helv, color: navy });
  page.drawText("Issued by", { x: 590, y: 99, size: 8.4, font: bold, color: navy });
  page.drawText("KIP Assessment System", { x: 638, y: 99, size: 8.4, font: helv, color: navy });
  page.drawRectangle({ x: 60, y: 64, width: 190, height: 25, color: paleGreen, borderColor: green, borderWidth: 0.8 });
  page.drawText("COMPLETED - VERIFIED", { x: 91, y: 72, size: 8.5, font: bold, color: green });
  page.drawRectangle({ x: 283, y: 64, width: width - 343, height: 25, color: pale, borderColor: line, borderWidth: 0.8 });
  page.drawText("DIGITAL AUTHENTICITY", { x: 295, y: 72, size: 7.8, font: bold, color: navy });
  page.drawText("Certificate ID can be used for verification in the KIP assessment system.", { x: 391, y: 72, size: 7.6, font: helv, color: slate });
  const disclaimer = "This is an independent KIP diagnostic certificate and is not an official ETS TOEFL ITP score report.";
  const dw = helv.widthOfTextAtSize(disclaimer, 7.4);
  page.drawText(disclaimer, { x: Math.max(42, (width - dw) / 2), y: 39, size: 7.4, font: helv, color: slate });
  return pdf.save();
}

const WEEK = 60 * 60 * 24 * 7;

export async function issueCertificate(body) {
  const sessionId = String(body?.session_id || "");
  const sessionToken = String(body?.session_token || "");
  if (!sessionId || !sessionToken) return [400, { error: "session_id and session_token are required" }];
  if (!isUuid(sessionId) || !isUuid(sessionToken)) return [404, { error: "Full-test session not found." }];

  try {
    const row = await one(`select * from public.full_test_sessions where id = $1 and session_token = $2`, [sessionId, sessionToken]);
    if (!row) return [404, { error: "Full-test session not found." }];

    // Gerbang keamanan: pelanggaran ke-3 = diskualifikasi = sertifikat diblokir permanen.
    if (row.security_status === "disqualified" || Number(row.security_violations || 0) >= 3 || row.certificate_status === "blocked") {
      await query(
        `update public.full_test_sessions
            set certificate_status = 'blocked', certificate_id = null, certificate_url = null, certificate_path = null,
                certificate_generated_at = null, certificate_sent_at = null, certificate_email_id = null,
                certificate_error = 'Certificate not issued: test was automatically submitted after the third security violation.'
          where id = $1`,
        [row.id],
      );
      return [
        403,
        {
          ok: false,
          status: "blocked",
          certificate_blocked: true,
          error: "Certificate not issued because this test was disqualified after the third security violation.",
        },
      ];
    }
    if (row.status !== "submitted" || row.current_section !== "complete") return [409, { error: "The full test is not complete yet." }];
    if (!row.email) return [409, { error: "Participant email is missing." }];

    // Idempoten: sudah terkirim -> berikan tautan unduh baru.
    if (row.certificate_status === "sent" && row.certificate_path && (await objectExists("certificates", row.certificate_path))) {
      return [
        200,
        {
          ok: true,
          status: "sent",
          certificate_id: row.certificate_id,
          email: row.email,
          download_url: signedUrl("certificates", row.certificate_path, WEEK),
          sent_at: row.certificate_sent_at,
        },
      ];
    }

    const certificateId =
      row.certificate_id ||
      `KIP-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await query(
      `update public.full_test_sessions set certificate_id = $2, certificate_status = 'generating', certificate_error = null where id = $1`,
      [row.id, certificateId],
    );

    const pdfBytes = await buildCertificatePdf({ ...row, certificate_id: certificateId });
    const fileName = `${certificateId}.pdf`;
    const path = `${new Date().getUTCFullYear()}/${fileName}`;
    await putObject("certificates", path, pdfBytes);
    await query(
      `update public.full_test_sessions
          set certificate_id = $2, certificate_path = $3, certificate_status = 'generated',
              certificate_generated_at = now(), certificate_error = null
        where id = $1`,
      [row.id, certificateId, path],
    );

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;color:#17213a">
        <h2 style="color:#071633">Your KIP TOEFL ITP-Style Diagnostic Certificate</h2>
        <p>Hello ${escapeHtml(safeText(row.participant_name))},</p>
        <p>Thank you for completing the <b>KIP TOEFL ITP-Style Diagnostic Full Test</b>.</p>
        <table style="border-collapse:collapse;width:100%;margin:18px 0">
          <tr><td style="padding:8px;border:1px solid #d9e1ec">Listening Comprehension</td><td style="padding:8px;border:1px solid #d9e1ec"><b>${row.listening_scaled ?? "-"}</b></td></tr>
          <tr><td style="padding:8px;border:1px solid #d9e1ec">Structure &amp; Written Expression</td><td style="padding:8px;border:1px solid #d9e1ec"><b>${row.structure_scaled ?? "-"}</b></td></tr>
          <tr><td style="padding:8px;border:1px solid #d9e1ec">Reading Comprehension</td><td style="padding:8px;border:1px solid #d9e1ec"><b>${row.reading_scaled ?? "-"}</b></td></tr>
          <tr><td style="padding:8px;border:1px solid #d9e1ec">Estimated TOEFL ITP practice score</td><td style="padding:8px;border:1px solid #d9e1ec"><b>${row.estimated_toefl_score ?? "-"}</b></td></tr>
        </table>
        <p>Your certificate is attached as a PDF.</p>
        <p><b>Certificate ID:</b> ${escapeHtml(certificateId)}</p>
        <p style="font-size:12px;color:#64748b">This is an independent KIP diagnostic certificate and is not an official ETS TOEFL ITP score report.</p>
      </div>`;

    const mail = await sendEmail({
      to: row.email,
      subject: `KIP Diagnostic Certificate - ${safeText(row.participant_name)}`,
      html,
      attachments: [{ filename: fileName, content: Buffer.from(pdfBytes).toString("base64") }],
    });

    const downloadUrl = signedUrl("certificates", path, WEEK);
    const sent = await one(
      `update public.full_test_sessions
          set certificate_status = 'sent', certificate_path = $2, certificate_url = $3,
              certificate_email_id = $4, certificate_sent_at = now(), certificate_error = null
        where id = $1 returning certificate_sent_at`,
      [row.id, path, downloadUrl, mail?.id || null],
    );
    return [
      200,
      {
        ok: true,
        status: "sent",
        certificate_id: certificateId,
        email: row.email,
        email_id: mail?.id || null,
        download_url: downloadUrl,
        sent_at: sent?.certificate_sent_at ?? new Date().toISOString(),
      },
    ];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[certificate] gagal:", message);
    try {
      await query(`update public.full_test_sessions set certificate_status = 'failed', certificate_error = $2 where id = $1`, [
        sessionId,
        message.slice(0, 1500),
      ]);
    } catch {}
    return [500, { ok: false, error: message }];
  }
}
