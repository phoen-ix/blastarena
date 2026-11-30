/**
 * With REQUIRE_DB_TESTS=1 the real migrations run once, before any suite: the DB suites work on
 * the real schema, and none of them holds the migration lock while migrationLock.test.ts times it.
 */
export async function setup(): Promise<void> {
  if (process.env.REQUIRE_DB_TESTS !== '1') return;
  // Set before the logger is loaded: one "applied" line per migration is noise here.
  process.env.LOG_LEVEL ??= 'warn';
  const { connectTestDb } = await import('./mariadb');
  const { getPool } = await import('../../../backend/src/db/connection');
  const { runMigrations } = await import('../../../backend/src/db/migrations/runner');
  await connectTestDb();
  await runMigrations();
  await getPool().end();
}
