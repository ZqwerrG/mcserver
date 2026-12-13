import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
const migrationsDir = new URL('../migrations/', import.meta.url);

export async function migratePostgres(pool) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(1941263382)');
    // Keep SQLx's schema and SHA-384 checksums so existing Rust databases upgrade in place.
    await client.query(`CREATE TABLE IF NOT EXISTS _sqlx_migrations (
      version BIGINT PRIMARY KEY,
      description TEXT NOT NULL,
      installed_on TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      success BOOLEAN NOT NULL,
      checksum BYTEA NOT NULL,
      execution_time BIGINT NOT NULL
    )`);
    const files = (await readdir(migrationsDir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
    const applied = (await client.query('SELECT version, success, checksum FROM _sqlx_migrations')).rows;
    const versions = new Set(files.map((file) => String(Number(file.split('_')[0]))));
    for (const row of applied) {
      if (!row.success || !versions.has(String(row.version))) throw new Error('Unrecognized database migration');
    }
    for (const file of files) {
      const [prefix] = file.split('_');
      const version = String(Number(prefix));
      const sql = (await readFile(new URL(file, migrationsDir), 'utf8')).replace(/\r\n/g, '\n');
      const checksum = createHash('sha384').update(sql).digest();
      const existing = applied.find((row) => String(row.version) === version);
      if (existing) {
        const previous = Buffer.from(existing.checksum);
        const windowsChecksum = createHash('sha384').update(sql.replace(/\n/g, '\r\n')).digest();
        if (!previous.equals(checksum) && !previous.equals(windowsChecksum)) throw new Error(`Migration ${version} checksum mismatch`);
        continue;
      }
      const start = process.hrtime.bigint();
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(`INSERT INTO _sqlx_migrations
          (version, description, success, checksum, execution_time) VALUES ($1, $2, TRUE, $3, $4)`,
        [version, file.slice(prefix.length + 1, -4).replaceAll('_', ' '), checksum,
          (process.hrtime.bigint() - start).toString()]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(1941263382)').catch(() => {});
    client.release();
  }
}
