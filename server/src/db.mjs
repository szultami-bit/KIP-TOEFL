import { readFileSync } from "node:fs";
import pg from "pg";
import { config } from "./config.mjs";

// timestamptz dikembalikan sebagai string ISO (seperti PostgREST/Supabase), bukan objek Date.
pg.types.setTypeParser(1184, (v) => (v === null ? null : new Date(v).toISOString()));
pg.types.setTypeParser(1114, (v) => v);
// bigint (int8) -> number bila aman.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : v;
});
// numeric -> number (dipakai untuk akurasi/skor).
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

// Kata sandi database boleh dibaca dari file (tidak ditaruh di environment container).
function dbPassword() {
  const file = process.env.DATABASE_PASSWORD_FILE;
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
}

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ...(dbPassword() ? { password: dbPassword() } : {}),
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on("error", (err) => {
  console.error("[db] idle client error:", err.message);
});

export async function query(text, params = []) {
  return pool.query(text, params);
}

export async function one(text, params = []) {
  const { rows } = await pool.query(text, params);
  return rows[0] ?? null;
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    client.release();
  }
}
