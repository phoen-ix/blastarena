/**
 * The inactive-account job (services/inactivity.ts) and migration 050 against the real schema: who
 * is warned and who is deleted is decided in SQL, so a mocked database would prove nothing.
 * REQUIRE_DB_TESTS=1, like defaultCosmetics.test.ts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { RowDataPacket } from 'mysql2';

vi.mock('../../../backend/src/utils/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const redisSet = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<string>>());
vi.mock('../../../backend/src/db/redis', () => ({ getRedis: () => ({ set: redisSet }) }));
vi.mock('../../../backend/src/game/registry', () => ({
  getIO: () => ({ in: () => ({ disconnectSockets: vi.fn() }) }),
}));
const sendInactivityWarning = vi.hoisted(() =>
  vi.fn<(email: string, username: string, deleteAt: Date, language: string) => Promise<void>>(),
);
vi.mock('../../../backend/src/services/email', () => ({ sendInactivityWarning }));

import { getConfig } from '../../../backend/src/config';
import { execute, getPool, query } from '../../../backend/src/db/connection';
import { parseSqlStatements } from '../../../backend/src/db/migrations/runner';
import { login, refreshAccessToken } from '../../../backend/src/services/auth';
import { executeCleanup, previewCleanup } from '../../../backend/src/services/admin';
import { runInactivityJob } from '../../../backend/src/services/inactivity';
import { setSetting } from '../../../backend/src/services/settings';
import { encryptEmail, hashPassword } from '../../../backend/src/utils/crypto';
import { connectTestDb } from './mariadb';

const describeDb = process.env.REQUIRE_DB_TESTS === '1' ? describe : describe.skip;

const TAG = randomBytes(4).toString('hex');
const DAY_MS = 24 * 60 * 60 * 1000;
let serial = 0;

interface Account {
  role?: 'user' | 'moderator' | 'admin';
  /** Days since the last activity */
  idle: number;
  /** Days since the notice; none when omitted */
  notice?: number;
  email?: boolean;
  deactivated?: boolean;
  passwordHash?: string;
}

describeDb('inactive accounts (MariaDB)', () => {
  const nameOf = (n: number) => `ia${TAG}${String(n)}`;
  const mailOf = (username: string) => `${username}@player.test`;

  async function account(a: Account): Promise<{ id: number; username: string }> {
    const username = nameOf(++serial);
    const made = await execute(
      `INSERT INTO users (username, email_hash, email_hint, email_enc, password_hash, email_verified, role, language,
                          is_deactivated, created_at, last_login, last_active_at, inactivity_notice_at)
       VALUES (?, ?, 'x***@test', ?, ?, TRUE, ?, 'de', ?, NOW() - INTERVAL 900 DAY, NOW() - INTERVAL 800 DAY,
               NOW() - INTERVAL ? DAY, NOW() - INTERVAL ? DAY)`,
      [
        username,
        username,
        a.email === false ? null : encryptEmail(mailOf(username), getConfig().EMAIL_PEPPER),
        a.passwordHash ?? 'not-a-hash',
        a.role ?? 'user',
        a.deactivated ?? false,
        a.idle,
        a.notice ?? null,
      ],
    );
    return { id: made.insertId, username };
  }

  /** 'gone', 'noticed' or 'untouched' */
  async function stateOf(id: number): Promise<string> {
    const rows = await query<RowDataPacket[]>('SELECT inactivity_notice_at AS n FROM users WHERE id = ?', [id]);
    if (rows.length === 0) return 'gone';
    return rows[0].n ? 'noticed' : 'untouched';
  }

  const mailedTo = () => sendInactivityWarning.mock.calls.map(([email]) => email);

  beforeAll(connectTestDb);
  beforeEach(async () => {
    await execute('DELETE FROM users WHERE username LIKE ?', [`ia${TAG}%`]);
    await setSetting('inactive_account_days', '30');
    sendInactivityWarning.mockReset().mockResolvedValue(undefined);
    redisSet.mockReset().mockResolvedValue('OK');
  });
  afterAll(async () => {
    await execute('DELETE FROM users WHERE username LIKE ?', [`ia${TAG}%`]);
    await execute('DELETE FROM admin_actions WHERE details LIKE ?', [`%ia${TAG}%`]);
    await execute("DELETE FROM server_settings WHERE setting_key = 'inactive_account_days'");
    await getPool().end();
  });

  it('never touches admins and moderators, not even with an old notice on them', async () => {
    const staff = [
      await account({ role: 'admin', idle: 800 }),
      await account({ role: 'moderator', idle: 800 }),
      await account({ role: 'admin', idle: 800, notice: 100 }),
      await account({ role: 'moderator', idle: 800, notice: 100 }),
      await account({ role: 'admin', idle: 800, email: false }),
    ];
    await runInactivityJob();
    await runInactivityJob();
    for (const s of staff) expect(await stateOf(s.id)).toBe('untouched');
    expect(sendInactivityWarning).not.toHaveBeenCalled();
  });

  it('warns 14 days ahead, once, in the account language and with the day of the deletion', async () => {
    const active = await account({ idle: 15 });
    const due = await account({ idle: 16 });
    await runInactivityJob();
    await runInactivityJob();
    expect(await stateOf(active.id)).toBe('untouched');
    expect(await stateOf(due.id)).toBe('noticed');
    expect(sendInactivityWarning).toHaveBeenCalledTimes(1);
    const [email, username, deleteAt, language] = sendInactivityWarning.mock.calls[0];
    expect([email, username, language]).toEqual([mailOf(due.username), due.username, 'de']);
    expect(Math.abs(deleteAt.getTime() - Date.now() - 14 * DAY_MS)).toBeLessThan(60_000);
  });

  it('gives an account that is long overdue the full 14 days too', async () => {
    const old = await account({ idle: 700 });
    await runInactivityJob();
    expect(await stateOf(old.id)).toBe('noticed');
    expect(Math.abs(sendInactivityWarning.mock.calls[0][2].getTime() - Date.now() - 14 * DAY_MS)).toBeLessThan(60_000);
  });

  it('deletes 14 days after the notice, not on day 13, and leaves an audit entry', async () => {
    const day13 = await account({ idle: 40, notice: 13 });
    const day14 = await account({ idle: 40, notice: 14 });
    await runInactivityJob();
    expect(await stateOf(day13.id)).toBe('noticed');
    expect(await stateOf(day14.id)).toBe('gone');
    const audit = await query<RowDataPacket[]>(
      "SELECT admin_id, target_id, details FROM admin_actions WHERE action = 'auto_delete_inactive' AND target_id = ?",
      [day14.id],
    );
    expect(audit).toEqual([{ admin_id: null, target_id: day14.id, details: day14.username }]);
    expect(redisSet).toHaveBeenCalledWith(
      `auth:revokedAt:${String(day14.id)}`,
      expect.any(Number),
      'EX',
      expect.any(Number),
    );
  });

  it('keeps the account when the session is renewed or the player signs in', async () => {
    const remembered = await account({ idle: 40, notice: 20 });
    await execute(
      'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, SHA2(?, 256), NOW() + INTERVAL 1 DAY)',
      [remembered.id, `rt-${TAG}`],
    );
    const returning = await account({ idle: 40, notice: 20, passwordHash: await hashPassword('correct horse') });
    await refreshAccessToken(`rt-${TAG}`);
    await login(returning.username, 'correct horse');
    await runInactivityJob();
    expect(await stateOf(remembered.id)).toBe('untouched');
    expect(await stateOf(returning.id)).toBe('untouched');
    expect(sendInactivityWarning).not.toHaveBeenCalled();
  });

  it('sets no notice for a player who signs in while the mail is on its way', async () => {
    const due = await account({ idle: 20 });
    sendInactivityWarning.mockImplementationOnce(async () => {
      await execute('UPDATE users SET last_active_at = NOW() WHERE id = ?', [due.id]);
    });
    await runInactivityJob();
    expect(await stateOf(due.id)).toBe('untouched');
  });

  it('an account without a stored address waits the same 14 days, without a mail', async () => {
    const fresh = await account({ idle: 700, email: false });
    const waited = await account({ idle: 40, notice: 14, email: false });
    await runInactivityJob();
    expect(await stateOf(fresh.id)).toBe('noticed');
    expect(await stateOf(waited.id)).toBe('gone');
    expect(sendInactivityWarning).not.toHaveBeenCalled();
  });

  it('a warning that fails keeps the account, tries again, and does not stop the others', async () => {
    const failing = await account({ idle: 700 });
    const corrupt = await account({ idle: 700 });
    await execute("UPDATE users SET email_enc = '00:00:00' WHERE id = ?", [corrupt.id]);
    const fine = await account({ idle: 700 });
    sendInactivityWarning.mockRejectedValueOnce(new Error('SMTP not configured'));
    await runInactivityJob();
    expect(await stateOf(failing.id)).toBe('untouched');
    expect(await stateOf(corrupt.id)).toBe('untouched');
    expect(await stateOf(fine.id)).toBe('noticed');
    await runInactivityJob();
    expect(await stateOf(failing.id)).toBe('noticed');
    expect(mailedTo()).toEqual([failing, fine, failing].map((a) => mailOf(a.username)));
  });

  it('withdraws the notice when the timeout is raised, the account is deactivated or the setting is off', async () => {
    const raised = await account({ idle: 40, notice: 20 });
    await setSetting('inactive_account_days', '365');
    await runInactivityJob();
    expect(await stateOf(raised.id)).toBe('untouched');

    await setSetting('inactive_account_days', '30');
    const deactivated = await account({ idle: 800, notice: 20, deactivated: true });
    await runInactivityJob();
    expect(await stateOf(deactivated.id)).toBe('untouched');

    await setSetting('inactive_account_days', '0');
    const off = await account({ idle: 800, notice: 20 });
    await runInactivityJob();
    expect(await stateOf(off.id)).toBe('untouched');
  });

  it('waits for the timeout too when the notice is old enough', async () => {
    const early = await account({ idle: 29, notice: 14 });
    await runInactivityJob();
    expect(await stateOf(early.id)).toBe('noticed');
  });

  it('uses 365 days when the setting was never saved', async () => {
    await execute("DELETE FROM server_settings WHERE setting_key = 'inactive_account_days'");
    const { clearSettingCache } = await import('../../../backend/src/services/settings');
    clearSettingCache();
    const before = await account({ idle: 350 });
    const due = await account({ idle: 351 });
    await runInactivityJob();
    expect([await stateOf(before.id), await stateOf(due.id)]).toEqual(['untouched', 'noticed']);
  });

  it('Account Cleanup "inactive" spares a player who never signs in again but keeps playing', async () => {
    const playing = await account({ idle: 1 }); // last_login is 800 days ago
    const gone = await account({ idle: 700 });
    expect((await previewCleanup('inactive', 600)).count).toBe(1);
    await executeCleanup(playing.id, 'inactive', 600);
    expect([await stateOf(playing.id), await stateOf(gone.id)]).toEqual(['untouched', 'gone']);
  });

  it('050 takes the latest known activity, keeps updated_at and can run again', async () => {
    const login800 = await account({ idle: 5 });
    const token3 = await account({ idle: 5 });
    await execute(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, NOW() + INTERVAL 1 DAY, NOW() - INTERVAL 3 DAY)`,
      [token3.id, `mig-${TAG}`],
    );
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../../../backend/src/db/migrations/050_inactive_account_deletion.sql'),
      'utf-8',
    );
    const read = () =>
      query<RowDataPacket[]>(
        `SELECT DATEDIFF(NOW(), last_active_at) AS idle, DATEDIFF(NOW(), updated_at) AS updated
         FROM users WHERE id IN (?, ?) ORDER BY id`,
        [login800.id, token3.id],
      );
    await execute(`UPDATE users SET last_active_at = NULL, updated_at = NOW() - INTERVAL 50 DAY WHERE id IN (?, ?)`, [
      login800.id,
      token3.id,
    ]);
    for (const run of [1, 2]) {
      for (const statement of parseSqlStatements(sql)) await execute(statement);
      expect(await read(), `run ${String(run)}`).toEqual([
        { idle: 800, updated: 50 },
        { idle: 3, updated: 50 },
      ]);
    }
  });
});
