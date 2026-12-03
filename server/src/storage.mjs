// Penyimpanan file (audio listening, sertifikat PDF) di disk VPS dengan URL bertanda tangan
// berbatas waktu, meniru createSignedUrl Supabase Storage.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config, secrets } from "./config.mjs";
import { corsHeaders, sendJson } from "./http.mjs";

const BUCKETS = new Set(["listening-audio", "certificates"]);
const MIME = { ".mp3": "audio/mpeg", ".pdf": "application/pdf", ".m4a": "audio/mp4", ".wav": "audio/wav" };

export function isBucket(name) {
  return BUCKETS.has(name);
}

// Cegah path traversal: hanya karakter aman, tanpa "..".
export function safeObjectPath(p) {
  const clean = String(p || "").replace(/^\/+/, "");
  if (!clean || clean.length > 300) return null;
  if (!/^[A-Za-z0-9._\-/]+$/.test(clean)) return null;
  if (clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return clean;
}

function absolutePath(bucket, objectPath) {
  return path.join(config.storageDir, bucket, objectPath);
}

function sign(bucket, objectPath, exp) {
  const secret = secrets.storageSigningSecret();
  if (!secret) throw new Error("STORAGE_SIGNING_SECRET belum terpasang.");
  return createHmac("sha256", secret).update(`${bucket}/${objectPath}|${exp}`).digest("base64url");
}

// Path relatif seperti Supabase: "/object/sign/<bucket>/<path>?token=..&exp=.."
export function signedPath(bucket, objectPath, expiresInSeconds) {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(Number(expiresInSeconds) || 3600, 60 * 60 * 24 * 7));
  const token = sign(bucket, objectPath, exp);
  const encoded = objectPath.split("/").map(encodeURIComponent).join("/");
  return `/object/sign/${bucket}/${encoded}?token=${token}&exp=${exp}`;
}

export function signedUrl(bucket, objectPath, expiresInSeconds) {
  return `${config.publicApiUrl}/storage/v1${signedPath(bucket, objectPath, expiresInSeconds)}`;
}

function verify(bucket, objectPath, token, exp) {
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return false;
  let expected;
  try {
    expected = Buffer.from(sign(bucket, objectPath, expNum));
  } catch {
    return false;
  }
  const given = Buffer.from(String(token || ""));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function putObject(bucket, objectPath, bytes) {
  const abs = absolutePath(bucket, objectPath);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
}

export async function objectExists(bucket, objectPath) {
  try {
    const st = await stat(absolutePath(bucket, objectPath));
    return st.isFile();
  } catch {
    return false;
  }
}

// GET /storage/v1/object/sign/<bucket>/<path>?token=..&exp=..  (mendukung Range untuk audio)
export async function serveSignedObject(req, res, bucket, rawPath, searchParams) {
  const objectPath = safeObjectPath(decodeURIComponent(rawPath));
  if (!isBucket(bucket) || !objectPath) return sendJson(res, 400, { message: "Path tidak valid" });
  if (!verify(bucket, objectPath, searchParams.get("token"), searchParams.get("exp"))) {
    return sendJson(res, 403, { message: "Tautan tidak valid atau sudah kedaluwarsa" });
  }
  const abs = absolutePath(bucket, objectPath);
  let st;
  try {
    st = await stat(abs);
    if (!st.isFile()) throw new Error("not file");
  } catch {
    return sendJson(res, 404, { message: "File tidak ditemukan" });
  }
  const type = MIME[path.extname(abs).toLowerCase()] || "application/octet-stream";
  const headers = {
    ...corsHeaders(),
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };
  if (bucket === "certificates") headers["Content-Disposition"] = `inline; filename="${path.basename(abs)}"`;

  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && (m[1] !== "" || m[2] !== "")) {
    let start = m[1] === "" ? st.size - Number(m[2]) : Number(m[1]);
    let end = m[1] !== "" && m[2] !== "" ? Number(m[2]) : st.size - 1;
    if (start < 0) start = 0;
    if (end >= st.size) end = st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    return createReadStream(abs, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, "Content-Length": st.size });
  if (req.method === "HEAD") return res.end();
  createReadStream(abs).pipe(res);
}

// POST /storage/v1/object/sign/<bucket>/<path>  body {expiresIn}
// Hanya bucket audio yang boleh ditandatangani dari halaman (sertifikat lewat issue-certificate).
export async function createSignedUrlHandler(res, bucket, rawPath, body) {
  const objectPath = safeObjectPath(decodeURIComponent(rawPath));
  if (bucket !== "listening-audio" || !objectPath) return sendJson(res, 400, { message: "Bucket/path tidak diizinkan" });
  if (!(await objectExists(bucket, objectPath))) return sendJson(res, 404, { message: "Object not found" });
  return sendJson(res, 200, { signedURL: signedPath(bucket, objectPath, body?.expiresIn ?? 7200) });
}
