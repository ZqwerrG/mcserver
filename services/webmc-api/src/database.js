import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { migratePostgres } from './postgres-migrations.js';

// Only application-owned SQL uses this function; user values always stay bound parameters.
function positional(sql, params) {
  const values = [];
  return {
    sql: sql.replace(/\$(\d+)/g, (_, index) => { values.push(params[Number(index) - 1]); return '?'; }),
    values,
  };
}

export function isUnique(error) {
  return error.code === '23505' || error.code === 'ER_DUP_ENTRY'
    || (error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(error.message));
}

async function externalTransaction(connect, fn) {
  const client = await connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

export async function openDatabase(url = 'sqlite:./data/webmc.sqlite') {
  if (url.startsWith('sqlite:')) {
    const { DatabaseSync } = await import('node:sqlite');
    const location = url.slice('sqlite:'.length);
    if (!location || location.startsWith('//')) throw new Error('Use sqlite:./data/webmc.sqlite or sqlite::memory:');
    if (location !== ':memory:') await mkdir(dirname(resolve(location)), { recursive: true });
    const sqlite = new DatabaseSync(location);
    sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
    let pending = Promise.resolve();
    const serialize = (fn) => {
      const result = pending.then(fn);
      pending = result.catch(() => {});
      return result;
    };
    const query = async (sql, params = []) => {
      const bound = positional(sql, params);
      const statement = sqlite.prepare(bound.sql);
      const values = bound.values.map((value) => typeof value === 'boolean' ? Number(value) : value);
      if (statement.columns().length) return { rows: statement.all(...values), rowCount: 0 };
      return { rows: [], rowCount: Number(statement.run(...values).changes) };
    };
    return {
      dialect: 'sqlite',
      date: (ms = Date.now()) => new Date(ms).toISOString().slice(0, 23).replace('T', ' '),
      query: (sql, params) => serialize(() => query(sql, params)),
      transaction: (fn) => serialize(async () => {
        await query('BEGIN IMMEDIATE');
        try {
          const result = await fn({ query });
          await query('COMMIT');
          return result;
        } catch (error) {
          await query('ROLLBACK');
          throw error;
        }
      }),
      close: () => serialize(() => sqlite.close()),
    };
  }
  if (/^postgres(?:ql)?:/.test(url)) {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 5000, query_timeout: 5000 });
    pool.on('error', (error) => console.error('Database connection error:', error.code ?? 'unknown'));
    return {
      dialect: 'postgres',
      date: (ms = Date.now()) => new Date(ms),
      query: (sql, params) => pool.query(sql, params),
      transaction: (fn) => externalTransaction(() => pool.connect(), fn),
      migrate: () => migratePostgres(pool),
      close: () => pool.end(),
    };
  }
  if (/^(mysql|mariadb):/.test(url)) {
    const { createPool } = await import('mysql2/promise');
    const pool = createPool({ uri: url.replace(/^mariadb:/, 'mysql:'), connectionLimit: 3,
      connectTimeout: 5000, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true,
      charset: 'utf8mb4_bin' });
    pool.on('connection', (connection) => {
      connection.query("SET time_zone = '+00:00'", (error) => { if (error) connection.destroy(); });
    });
    const wrap = (connection, release = () => {}) => ({
      async query(sql, params = []) {
        const bound = positional(sql, params);
        const [rows] = await connection.query({ sql: bound.sql, values: bound.values, timeout: 5000 });
        return Array.isArray(rows) ? { rows, rowCount: rows.length } : { rows: [], rowCount: rows.affectedRows };
      },
      release,
    });
    return {
      dialect: 'mysql',
      date: (ms = Date.now()) => new Date(ms),
      query: wrap(pool).query,
      transaction: (fn) => externalTransaction(async () => {
        const connection = await pool.getConnection();
        return wrap(connection, () => connection.release());
      }, fn),
      async migrate() {
        const connection = await pool.getConnection();
        const client = wrap(connection);
        try {
          const { rows } = await client.query("SELECT GET_LOCK('webmc_migrations', 30) AS acquired");
          if (Number(rows[0].acquired) !== 1) throw new Error('Database migration lock timeout');
          await migrateSchema(client, 'mysql');
        } finally {
          await client.query("SELECT RELEASE_LOCK('webmc_migrations')").catch(() => {});
          connection.release();
        }
      },
      close: () => pool.end(),
    };
  }
  throw new Error('Unsupported database URL');
}

async function migrateSchema(client, dialect) {
  await client.query(`CREATE TABLE IF NOT EXISTS _webmc_migrations (
    version INTEGER PRIMARY KEY, checksum CHAR(96) NOT NULL)`);
  const sql = (await readFile(new URL(`../migrations/${dialect}/0001_initial.sql`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const checksum = createHash('sha384').update(sql).digest('hex');
  const { rows } = await client.query('SELECT version,checksum FROM _webmc_migrations ORDER BY version');
  const applied = new Map(rows.map((row) => [Number(row.version), row.checksum]));
  if ([...applied.keys()].some((version) => version !== 1 && version !== 2)
    || (applied.has(1) && applied.get(1) !== checksum)) {
    throw new Error('Database migration version or checksum mismatch');
  }
  if (!applied.has(1)) {
    for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await client.query(statement);
    await client.query('INSERT INTO _webmc_migrations(version,checksum) VALUES($1,$2)', [1, checksum]);
  }
  const setupSql = (await readFile(new URL('../migrations/' + dialect + '/0002_initial_setup.sql', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const setupChecksum = createHash('sha384').update(setupSql).digest('hex');
  if (applied.has(2) && applied.get(2) !== setupChecksum) throw new Error('Database migration version or checksum mismatch');
  if (!applied.has(2)) {
    for (const statement of setupSql.split(';').map((s) => s.trim()).filter(Boolean)) {
      try {
        await client.query(statement);
      } catch (error) {
        // MySQL commits DDL immediately. If startup stopped after this ALTER but before
        // recording the migration, allow the next startup to resume safely.
        if (dialect !== 'mysql' || statement !== 'ALTER TABLE accounts ADD COLUMN is_admin BOOLEAN NOT NULL DEFAULT FALSE'
          || error.code !== 'ER_DUP_FIELDNAME') throw error;
      }
    }
    await client.query('INSERT INTO _webmc_migrations(version,checksum) VALUES($1,$2)', [2, setupChecksum]);
  }
}

export async function migrate(database) {
  if (database.migrate) await database.migrate();
  else await database.transaction((client) => migrateSchema(client, database.dialect));
}
