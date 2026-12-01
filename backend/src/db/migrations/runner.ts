// fleet-copy: reclaim@16044e8 backend/src/db/migrations/runner.ts
import fs from 'fs';
import path from 'path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { getPool } from '../connection';
import { getConfig } from '../../config';
import { logger } from '../../utils/logger';

/**
 * How long to wait for another process to finish migrating before giving up. Generous:
 * a full set of schema migrations applies in well under a second on an empty database, so
 * anything approaching this means the other side is wedged, not slow.
 */
const MIGRATION_LOCK_TIMEOUT_SEC = 60;

/**
 * MariaDB advisory locks are namespaced per *server*, not per database, so include the
 * database name — otherwise two schemas on one server (say a dev stack and a test
 * database) would serialise against each other for no reason. Lock names are capped at
 * 64 characters.
 */
function migrationLockName(): string {
  // app-specific: the app's own lock name (advisory locks are per server, not per database)
  return `blast_arena_migrations_${getConfig().DB_NAME}`.slice(0, 64);
}

function getMigrationsDir(): string {
  // SQL files aren't compiled — resolve to the source directory for both dev and prod.
  return path.resolve(__dirname, '..', '..', '..', 'src', 'db', 'migrations');
}

/**
 * Split a migration file into individual statements. A small character scanner (not a
 * naive `split(';')`) so a `;` inside a comment or string literal can't fragment a
 * statement — a naive split breaks on a `;` in a `--` comment. Line (`-- …`, `# …`) and
 * block (`/* … *​/`) comments are stripped (each leaves whitespace behind, as the server reads
 * it), EXCEPT MySQL executable comments (`/*! … *​/`), which are kept whole. String/identifier
 * quoting (`'`, `"`, backtick) is respected, including `''`/`""` doubling and backslash escapes
 * inside `'`/`"`.
 */
export function parseSqlStatements(sql: string): string[] {
  // No DELIMITER support: a stored procedure or trigger body (`;` inside BEGIN … END) would
  // be split apart. Upgrade the scanner before writing one.
  const statements: string[] = [];
  let buf = '';
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment: `#`, or `--` followed by whitespace or end-of-input (MySQL rule). Strip to
    // EOL; the newline stays.
    if (ch === '#' || (ch === '-' && next === '-' && (i + 2 >= n || /\s/.test(sql[i + 2])))) {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? n : nl;
      continue;
    }
    // Block comment `/* … */`: a space in its place. An executable `/*! … */` (a server
    // directive) is copied whole, so a `;` inside it does not split the statement.
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      buf += sql[i + 2] === '!' ? sql.slice(i, stop) : ' ';
      i = stop;
      continue;
    }
    // String literal / quoted identifier: copy through to the matching close quote.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      buf += ch;
      i++;
      while (i < n) {
        const c = sql[i];
        if (c === '\\' && quote !== '`') {
          buf += c + (i + 1 < n ? sql[i + 1] : '');
          i += 2;
          continue;
        }
        if (c === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            buf += c + quote; // doubled quote = escaped quote, stay in the string
            i += 2;
            continue;
          }
          buf += c;
          i++;
          break; // closing quote
        }
        buf += c;
        i++;
      }
      continue;
    }
    // Statement separator.
    if (ch === ';') {
      const t = buf.trim();
      if (t.length > 0) statements.push(t);
      buf = '';
      i++;
      continue;
    }

    buf += ch;
    i++;
  }

  const tail = buf.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

/**
 * Apply every migration that has not been recorded in `_migrations` yet.
 *
 * Serialised across processes by a MariaDB advisory lock. Without it, two processes that
 * start together — parallel test workers, or two backend containers in a rolling restart —
 * both read the applied-set below, both conclude the same file is pending, and both run it.
 * The visible symptom is one of them dying on `Duplicate entry '00X_….sql' for key 'name'`,
 * but the real damage is the migration BODY executing twice: the schema DDL is idempotent
 * and survives it, a data migration (an UPDATE or a backfill) generally does not.
 *
 * The applied-set is deliberately read INSIDE the lock. Reading it outside would hand the
 * waiter a snapshot taken before the holder's work, so it would wake up and redo everything
 * it just waited for — the same race with extra steps.
 */
export async function runMigrations(): Promise<void> {
  const pool = getPool();
  const lockName = migrationLockName();
  const lock = await pool.getConnection();

  try {
    const [rows] = await lock.query<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [
      lockName,
      MIGRATION_LOCK_TIMEOUT_SEC,
    ]);
    // GET_LOCK: 1 = acquired, 0 = timed out, NULL = error (e.g. killed session).
    const acquired: unknown = rows[0]?.acquired;
    if (acquired === null || acquired === undefined) {
      throw new Error(`Could not acquire migration lock "${lockName}": GET_LOCK returned an error`);
    }
    if (Number(acquired) !== 1) {
      throw new Error(
        `Timed out after ${MIGRATION_LOCK_TIMEOUT_SEC}s waiting for migration lock "${lockName}" — ` +
          'another process is still migrating, or one died holding it.',
      );
    }

    await applyPendingMigrations(pool);
  } finally {
    // Release BEFORE returning the connection to the pool. A pooled connection that goes
    // back still holding the lock would block every later migration run in this process.
    try {
      await lock.query('SELECT RELEASE_LOCK(?)', [lockName]);
      lock.release();
    } catch (err) {
      logger.error({ err, lockName }, 'Failed to release migration lock; discarding the connection');
      lock.destroy();
    }
  }
}

async function applyPendingMigrations(pool: Pool): Promise<void> {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL UNIQUE,
      executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const [executed] = await pool.execute<RowDataPacket[]>('SELECT name FROM _migrations ORDER BY name');
  const executedNames = new Set(executed.map((r) => (r as { name: string }).name));

  const migrationsDir = getMigrationsDir();
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (executedNames.has(file)) {
      logger.debug(`Migration ${file} already applied, skipping`);
      continue;
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    const statements = parseSqlStatements(sql);
    const conn = await pool.getConnection();

    let stmtIndex = 0;
    try {
      // NOTE: the transaction only protects DML. MariaDB implicitly COMMITs on DDL, so a
      // CREATE/ALTER that already ran is NOT undone by the rollback below — while the
      // _migrations row is never written, meaning the next boot re-runs the file from
      // statement 1. That is why migrations must use idempotent DDL
      // (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / INSERT IGNORE).
      await conn.beginTransaction();
      for (const statement of statements) {
        stmtIndex++;
        await conn.execute(statement);
      }
      await conn.execute('INSERT INTO _migrations (name) VALUES (?)', [file]);
      await conn.commit();
      logger.info(`Migration ${file} applied successfully`);
    } catch (err) {
      await conn.rollback();
      logger.error(
        {
          err,
          file,
          failedStatement: stmtIndex,
          totalStatements: statements.length,
          hint:
            stmtIndex > 1
              ? 'Earlier DDL in this file may already be applied (DDL auto-commits in MariaDB) and was NOT rolled back. Make the statements idempotent or repair the schema by hand before restarting.'
              : undefined,
        },
        `Migration ${file} failed at statement ${stmtIndex}/${statements.length}`,
      );
      throw err;
    } finally {
      conn.release();
    }
  }
}
