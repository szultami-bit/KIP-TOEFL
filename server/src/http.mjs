// Utilitas HTTP kecil tanpa framework.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, range",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "content-length, content-range, accept-ranges",
};

export function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendEmpty(res, status, extraHeaders = {}) {
  res.writeHead(status, { ...CORS_HEADERS, ...extraHeaders });
  res.end();
}

export function corsHeaders() {
  return { ...CORS_HEADERS };
}

export class HttpError extends Error {
  constructor(status, body) {
    super(typeof body === "string" ? body : body?.error || body?.message || `HTTP ${status}`);
    this.status = status;
    this.body = typeof body === "string" ? { error: body } : body;
  }
}

export async function readJsonBody(req, limitBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new HttpError(413, { error: "Request terlalu besar." });
    chunks.push(chunk);
  }
  if (!size) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, { error: "Request body tidak valid (bukan JSON)." });
  }
}

// IP asli pengunjung (Vercel meneruskan lewat x-real-ip / x-forwarded-for).
export function clientIp(req) {
  const real = String(req.headers["x-real-ip"] || "").trim();
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return real || fwd || req.socket?.remoteAddress || "";
}
