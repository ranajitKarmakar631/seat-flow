import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "../src/db/pool.js";
import { logger } from "../src/config/logger.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationDir = path.resolve(here, "../migrations");

async function main() {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const files = (await readdir(migrationDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const filename of files) {
    const exists = await pool.query(
      "SELECT filename FROM schema_migrations WHERE filename=$1",
      [filename],
    );
    if (exists.rowCount) {
      logger.info({ filename }, "Migration already applied");
      continue;
    }
    const sql = await readFile(path.join(migrationDir, filename), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (filename) VALUES ($1)",
        [filename],
      );
      await client.query("COMMIT");
      logger.info({ filename }, "Migration applied");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

main()
  .catch((error) => {
    logger.fatal({ err: error }, "Database migration failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
