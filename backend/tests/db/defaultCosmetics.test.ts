/**
 * Unlock type 'default' means every player has the cosmetic (owner decision, 2026-11-27). Each
 * account got the 'default' ones when it was made (unlockDefaultCosmetics), so one the admin added
 * later, or switched to 'default', stayed locked for every account that already existed; 049
 * gives them those. Against the real schema (REQUIRE_DB_TESTS=1, migrated by globalSetup.ts), like
 * migrationLock.test.ts.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { RowDataPacket } from 'mysql2';

vi.mock('../../../backend/src/utils/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { execute, getPool, query, withTransaction } from '../../../backend/src/db/connection';
import { parseSqlStatements } from '../../../backend/src/db/migrations/runner';
import { createCosmetic, updateCosmetic } from '../../../backend/src/services/cosmetics';
import { connectTestDb } from './mariadb';

const describeDb = process.env.REQUIRE_DB_TESTS === '1' ? describe : describe.skip;

const TAG = randomBytes(4).toString('hex');

describeDb('default cosmetics reach the accounts that already exist (MariaDB)', () => {
  const players: number[] = [];

  beforeAll(async () => {
    await connectTestDb();
    for (const n of [1, 2]) {
      const made = await execute(
        `INSERT INTO users (username, email_hash, email_hint, password_hash, email_verified)
         VALUES (?, ?, 'x***@test', 'not-a-hash', TRUE)`,
        [`dc${TAG}${n}`, `dc-${TAG}-${n}`],
      );
      players.push(made.insertId);
    }
  });
  afterAll(async () => {
    await execute(`DELETE FROM cosmetics WHERE name LIKE ?`, [`% ${TAG}`]);
    await execute(`DELETE FROM users WHERE username LIKE ?`, [`dc${TAG}%`]);
    await getPool().end();
  });

  /** Which of the two players own the cosmetic. */
  async function owners(cosmeticId: number): Promise<number[]> {
    const rows = await query<RowDataPacket[]>(
      'SELECT user_id FROM user_cosmetics WHERE cosmetic_id = ? AND user_id IN (?, ?) ORDER BY user_id',
      [cosmeticId, ...players],
    );
    return rows.map((r) => r.user_id as number);
  }

  const colour = (name: string, unlockType: string) => ({
    name: `${name} ${TAG}`,
    type: 'color' as const,
    config: { hex: '#ffaa00' },
    unlockType,
  });

  it('one the admin creates as default is unlocked for every account', async () => {
    const created = await createCosmetic(colour('Ember', 'default'));
    expect(await owners(created.id)).toEqual(players);
  });

  it('one switched to default is unlocked for every account', async () => {
    const created = await createCosmetic(colour('Glacier', 'achievement'));
    expect(await owners(created.id)).toEqual([]);
    await updateCosmetic(created.id, { unlockType: 'default' });
    expect(await owners(created.id)).toEqual(players);
  });

  it('one an import creates as default is unlocked for every account', async () => {
    const created = await withTransaction((conn) =>
      createCosmetic(colour('Moss', 'default'), conn),
    );
    expect(await owners(created.id)).toEqual(players);
  });

  it('049 unlocks the default cosmetics the accounts were missing, and can run again', async () => {
    const made = await execute(
      `INSERT INTO cosmetics (name, type, config, unlock_type) VALUES (?, 'color', '{}', 'default')`,
      [`Rust ${TAG}`],
    );
    expect(await owners(made.insertId)).toEqual([]);
    const sql = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../backend/src/db/migrations/049_default_cosmetics_for_every_account.sql',
      ),
      'utf-8',
    );
    for (const run of [1, 2]) {
      for (const statement of parseSqlStatements(sql)) await execute(statement);
      expect(await owners(made.insertId), `run ${run}`).toEqual(players);
    }
  });
});
