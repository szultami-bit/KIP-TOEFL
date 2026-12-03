// Pengganti PostgREST /rest/v1/rpc/<fungsi>: hanya fungsi yang dipakai halaman tes yang boleh dipanggil.
// Fungsi lama yang bisa membuka tes tanpa bayar (start_full_test_session*, create_certificate_test_session)
// sengaja TIDAK dibuka.
import { pool } from "./db.mjs";

const RPC = {
  get_listening_student_manifest: { p_slug: "text" },
  start_listening_attempt: {
    p_slug: "text",
    p_participant_name: "text",
    p_whatsapp: "text",
    p_institution: "text",
    p_client_attempt_id: "uuid",
    p_user_agent: "text",
  },
  resume_listening_attempt: { p_attempt_id: "uuid", p_session_token: "uuid" },
  save_listening_progress: { p_attempt_id: "uuid", p_session_token: "uuid", p_answers: "jsonb", p_position_seconds: "numeric" },
  submit_listening_attempt: { p_attempt_id: "uuid", p_session_token: "uuid", p_answers: "jsonb", p_auto_submitted: "boolean" },
  resume_full_test_session: { p_session_id: "uuid", p_session_token: "uuid" },
  save_full_test_section: { p_session_id: "uuid", p_session_token: "uuid", p_section: "text", p_result: "jsonb" },
  record_full_test_security_violation: {
    p_session_id: "uuid",
    p_session_token: "uuid",
    p_event_type: "text",
    p_section: "text",
    p_client_ts: "timestamptz",
    p_details: "jsonb",
  },
  finalize_full_test_security_disqualification: { p_session_id: "uuid", p_session_token: "uuid" },
};

export function isAllowedRpc(name) {
  return Object.prototype.hasOwnProperty.call(RPC, name);
}

// Jawaban dalam format seperti PostgREST: [status, body].
export async function callRpc(name, args) {
  const signature = RPC[name];
  if (!signature) {
    return [404, { code: "PGRST202", message: `Function ${name} tidak tersedia`, details: null, hint: null }];
  }
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const parts = [];
  const values = [];
  for (const [key, value] of Object.entries(input)) {
    const type = signature[key];
    if (!type) {
      return [400, { code: "PGRST203", message: `Parameter ${key} tidak dikenal untuk ${name}`, details: null, hint: null }];
    }
    if (value === undefined) continue;
    let v = value;
    if (type === "jsonb") v = value === null ? null : JSON.stringify(value);
    values.push(v);
    parts.push(`${key} => $${values.length}::${type}`);
  }
  try {
    const { rows } = await pool.query(`select public.${name}(${parts.join(", ")}) as result`, values);
    return [200, rows[0]?.result ?? null];
  } catch (err) {
    // RAISE EXCEPTION di PL/pgSQL -> 400 dengan pesan aslinya (seperti PostgREST).
    const status = err.code === "P0001" || (err.code && err.code.startsWith("22")) || err.code === "23514" ? 400 : 500;
    if (status === 500) console.error(`[rpc] ${name} error:`, err.code, err.message);
    return [status, { code: err.code || null, message: err.message, details: err.detail || null, hint: err.hint || null }];
  }
}

// Insert hasil reading (dipakai halaman reading lama): kolom dibatasi sesuai tabel.
const READING_COLUMNS = {
  id: "uuid",
  version: "text",
  participant_name: "text",
  whatsapp: "text",
  institution: "text",
  started_at: "timestamptz",
  submitted_at: "timestamptz",
  elapsed_seconds: "integer",
  auto_submitted: "boolean",
  raw_score: "integer",
  accuracy: "integer",
  unanswered: "integer",
  part1_score: "integer",
  part2_score: "integer",
  part3_score: "integer",
  part4_score: "integer",
  part5_score: "integer",
  type_stats: "jsonb",
  answers: "jsonb",
  item_results: "jsonb",
  user_agent: "text",
};

export async function insertReadingAttempt(record) {
  const row = Array.isArray(record) ? record[0] : record;
  if (!row || typeof row !== "object") return [400, { message: "Data tidak valid" }];
  const cols = [];
  const values = [];
  const placeholders = [];
  for (const [key, type] of Object.entries(READING_COLUMNS)) {
    if (row[key] === undefined) continue;
    cols.push(key);
    values.push(type === "jsonb" ? JSON.stringify(row[key]) : row[key]);
    placeholders.push(`$${values.length}::${type}`);
  }
  if (!cols.length) return [400, { message: "Data tidak valid" }];
  try {
    await pool.query(`insert into public.reading_attempts (${cols.join(", ")}) values (${placeholders.join(", ")})`, values);
    return [201, null];
  } catch (err) {
    const status = err.code === "23505" ? 409 : err.code && (err.code.startsWith("22") || err.code.startsWith("23")) ? 400 : 500;
    if (status === 500) console.error("[reading] insert error:", err.message);
    return [status, { code: err.code || null, message: err.message, details: err.detail || null, hint: null }];
  }
}
