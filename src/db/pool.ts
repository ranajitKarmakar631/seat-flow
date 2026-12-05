import pg from "pg";
import { env } from "../config/env.js";

const { Pool } = pg;
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 15_000,
});

pool.on("error", (error) => {
  // An idle client can emit errors outside a request lifecycle.
  console.error("Unexpected PostgreSQL pool error", error);
});

export async function closePool(): Promise<void> {
  await pool.end();
}
