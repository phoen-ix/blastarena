// fleet-copy: reclaim@0716910 backend/src/db/connection.ts
import mysql from 'mysql2/promise';
import { getConfig } from '../config';
import { logger } from '../utils/logger';

let pool: mysql.Pool | undefined;

export async function createPool(): Promise<mysql.Pool> {
  const config = getConfig();

  pool = mysql.createPool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    waitForConnections: true,
    // app-specific: sized for blastarena's concurrent game traffic (raised from 20/50 in an audit)
    connectionLimit: 50,
    queueLimit: 100,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
  });

  let retries = 10;
  while (retries > 0) {
    try {
      const conn = await pool.getConnection();
      conn.release();
      logger.info('Database connection established');
      return pool;
    } catch (err) {
      retries--;
      if (retries === 0) throw err;
      logger.warn(`Database connection failed, retrying... (${retries} attempts left)`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  return pool;
}

export function getPool(): mysql.Pool {
  if (!pool) {
    throw new Error('Database pool not initialized. Call createPool() first.');
  }
  return pool;
}

/** Gracefully drain and close the pool on shutdown. Safe to call when uninitialized. */
export async function closePool(): Promise<void> {
  if (!pool) return;
  await pool.end();
}

/**
 * Statement parameter values accepted by mysql2's execute(), taken from the driver's signature
 * (mysql2 does not re-export its ExecuteValues type). Callers pass `unknown[]` at this boundary;
 * the one assertion below converts to the driver type, and mysql2 checks the values at runtime.
 */
type SqlParams = Parameters<mysql.Pool['execute']>[1];

export async function query<T extends mysql.RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await getPool().execute<T>(sql, params as SqlParams);
  return rows;
}

/**
 * Like `query`, but over the text protocol with client-side escaping — for statements
 * whose shape varies per call, such as `WHERE id IN (?)` with an array parameter (mysql2
 * expands it to a list). `query` uses `execute`, which prepares one server-side statement
 * per distinct SQL text on every pooled connection; a placeholder list whose length
 * follows the number of online users minted a new one for each length until MariaDB's
 * `max_prepared_stmt_count` was the limit.
 */
export async function queryIn<T extends mysql.RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await getPool().query<T>(sql, params);
  return rows;
}

export async function execute(sql: string, params?: unknown[]): Promise<mysql.ResultSetHeader> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(sql, params as SqlParams);
  return result;
}

/**
 * True when `err` is a unique-key violation (ER_DUP_ENTRY, errno 1062). A check-then-write on a
 * unique column leaves a window in which a concurrent duplicate reaches the INSERT/UPDATE and
 * surfaces as a driver error (a 500) instead of the 409 the preceding SELECT was meant to give:
 * callers catch it and throw the AppError they would have thrown had the SELECT seen the row.
 */
export function isDuplicateKeyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; errno?: unknown };
  return e.code === 'ER_DUP_ENTRY' || e.errno === 1062;
}

/**
 * InnoDB aborted the transaction, and running it again from the start is the answer:
 * - 1213 ER_LOCK_DEADLOCK: it was picked as a deadlock victim, which InnoDB may do by design
 *   when two requests race to create the same row;
 * - 1020 ER_CHECKREAD: a row it read was changed by a transaction that committed meanwhile.
 *   MariaDB raises it under snapshot isolation (`innodb_snapshot_isolation`, on by default
 *   since 11.6).
 */
export function isRetryable(err: unknown): boolean {
  const errno = (err as { errno?: number } | null)?.errno;
  return errno === 1213 || errno === 1020;
}

/** Runs `fn` in a transaction: commits on success, rolls back on error. */
export async function withTransaction<T>(fn: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * `withTransaction`, retried from the start when InnoDB aborts it (`isRetryable`). `fn` must be
 * safe to run again (no side effects outside the transaction).
 */
export async function withRetryingTransaction<T>(
  fn: (conn: mysql.PoolConnection) => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await withTransaction(fn);
    } catch (err) {
      if (i >= attempts || !isRetryable(err)) throw err;
    }
  }
}
