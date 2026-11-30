import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import { query, execute } from '../db/connection';
import { AppError } from '../middleware/errorHandler';
import {
  comparePassword,
  hashPassword,
  encryptTotpSecret,
  decryptTotpSecret,
  generateBackupCodes,
} from '../utils/crypto';
import { getConfig } from '../config';
import { getRedis } from '../db/redis';
import { UserRow } from '../db/types';
import { TotpSetupResponse } from '@blast-arena/shared';

/** Wrong codes allowed per account in the window below, across all clients. */
const MAX_CODE_FAILURES = 10;
const CODE_FAILURE_WINDOW_SECONDS = 15 * 60;

const failureKey = (userId: number) => `totp:fails:${userId}`;

async function assertAttemptsLeft(userId: number): Promise<void> {
  const failures = Number(await getRedis().get(failureKey(userId))) || 0;
  if (failures >= MAX_CODE_FAILURES) {
    throw new AppError('Too many attempts, try again later', 429, 'TOTP_RATE_LIMITED');
  }
}

async function recordFailure(userId: number): Promise<void> {
  const redis = getRedis();
  const failures = await redis.incr(failureKey(userId));
  if (failures === 1) await redis.expire(failureKey(userId), CODE_FAILURE_WINDOW_SECONDS);
}

async function clearFailures(userId: number): Promise<void> {
  await getRedis().del(failureKey(userId));
}

function getEncryptionKey(): string {
  const key = getConfig().TOTP_ENCRYPTION_KEY;
  if (!key) {
    throw new AppError(
      'Two-factor authentication is not configured on this server',
      400,
      'TOTP_NOT_CONFIGURED',
    );
  }
  return key;
}

export async function beginSetup(userId: number, username: string): Promise<TotpSetupResponse> {
  const key = getEncryptionKey();

  const rows = await query<UserRow[]>('SELECT totp_enabled FROM users WHERE id = ?', [userId]);
  if (rows.length === 0) {
    throw new AppError('User not found', 404, 'NOT_FOUND');
  }
  if (rows[0].totp_enabled) {
    throw new AppError('Two-factor authentication is already enabled', 400, 'TOTP_ALREADY_ENABLED');
  }

  const totp = new OTPAuth.TOTP({
    issuer: 'BlastArena',
    label: username,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  });

  const secret = totp.secret.base32;
  const encrypted = encryptTotpSecret(secret, key);

  // Ten password hashes at once (four run on the libuv pool, the rest queue) rather than one after
  // another — sequentially, with bcrypt, this was ~2.5–5 s of wall-clock per setup. (audit E5)
  const backupCodes = generateBackupCodes(10);
  const hashedCodes = await Promise.all(backupCodes.map((code) => hashPassword(code)));

  // A new secret starts with no used time step: the old secret's last step used to refuse a
  // correct code from the new one for up to a minute after 2FA was turned off and on again.
  await execute(
    'UPDATE users SET totp_secret = ?, totp_backup_codes = ?, totp_last_step = NULL WHERE id = ?',
    [encrypted, JSON.stringify(hashedCodes), userId],
  );

  const uri = totp.toString();
  const qrDataUri = await QRCode.toDataURL(uri);

  return { qrDataUri, secret, backupCodes };
}

export async function confirmSetup(userId: number, code: string): Promise<void> {
  const key = getEncryptionKey();

  const rows = await query<UserRow[]>(
    'SELECT totp_secret, totp_enabled, totp_backup_codes FROM users WHERE id = ?',
    [userId],
  );
  if (rows.length === 0) {
    throw new AppError('User not found', 404, 'NOT_FOUND');
  }
  if (rows[0].totp_enabled) {
    throw new AppError('Two-factor authentication is already enabled', 400, 'TOTP_ALREADY_ENABLED');
  }
  if (!rows[0].totp_secret) {
    throw new AppError('No 2FA setup in progress', 400, 'NO_TOTP_SETUP');
  }

  // Accept either a TOTP code or one of the just-issued backup codes. (audit TOTP-1)
  const verified = await verifyCodeInternal(
    rows[0].totp_secret,
    rows[0].totp_backup_codes,
    key,
    code,
    userId,
  );
  if (!verified) {
    throw new AppError('Invalid verification code', 400, 'INVALID_TOTP_CODE');
  }

  await execute('UPDATE users SET totp_enabled = TRUE WHERE id = ?', [userId]);
}

export async function disable(userId: number, password: string, code: string): Promise<void> {
  const key = getEncryptionKey();

  const rows = await query<UserRow[]>(
    'SELECT password_hash, totp_secret, totp_enabled, totp_backup_codes FROM users WHERE id = ?',
    [userId],
  );
  if (rows.length === 0) {
    throw new AppError('User not found', 404, 'NOT_FOUND');
  }
  if (!rows[0].totp_enabled) {
    throw new AppError('Two-factor authentication is not enabled', 400, 'TOTP_NOT_ENABLED');
  }

  const valid = await comparePassword(password, rows[0].password_hash);
  if (!valid) {
    throw new AppError('Password is incorrect', 401, 'INVALID_PASSWORD');
  }

  const verified = await verifyCodeInternal(
    rows[0].totp_secret!,
    rows[0].totp_backup_codes,
    key,
    code,
    userId,
  );
  if (!verified) {
    throw new AppError('Invalid verification code', 400, 'INVALID_TOTP_CODE');
  }

  await execute(
    'UPDATE users SET totp_secret = NULL, totp_enabled = FALSE, totp_backup_codes = NULL WHERE id = ?',
    [userId],
  );
}

export async function verifyCode(userId: number, code: string): Promise<boolean> {
  const key = getEncryptionKey();

  const rows = await query<UserRow[]>(
    'SELECT totp_secret, totp_backup_codes FROM users WHERE id = ?',
    [userId],
  );
  if (rows.length === 0 || !rows[0].totp_secret) {
    return false;
  }

  return verifyCodeInternal(rows[0].totp_secret, rows[0].totp_backup_codes, key, code, userId);
}

async function verifyCodeInternal(
  encryptedSecret: string,
  backupCodesJson: string | null,
  key: string,
  code: string,
  userId: number,
): Promise<boolean> {
  await assertAttemptsLeft(userId);

  // Try TOTP code first
  const secret = decryptTotpSecret(encryptedSecret, key);
  const totp = new OTPAuth.TOTP({
    secret: OTPAuth.Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  });

  const delta = totp.validate({ token: code, window: 1 });
  if (delta !== null) {
    // Each time step is accepted once.
    const step = totp.counter() + delta;
    const result = await execute(
      'UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)',
      [step, userId, step],
    );
    if (result.affectedRows === 0) {
      await recordFailure(userId);
      return false;
    }
    await clearFailures(userId);
    return true;
  }

  // Try backup codes
  if (!backupCodesJson) {
    await recordFailure(userId);
    return false;
  }

  const hashedCodes: string[] = JSON.parse(backupCodesJson);
  const normalizedCode = code.toLowerCase().trim();

  // Backup codes are `xxxx-xxxx`. Anything else — notably the 6-digit TOTP code a user mistypes —
  // cannot match, so there is no reason to compare it against all ten hashes. With bcrypt at cost 12
  // that loop was ~2.5s of CPU on the libuv pool per failed attempt, which starved every other
  // hash and gzip operation in the process. (audit TOTP-BACKUP-CPU-1)
  if (!/^[0-9a-z]{4}-[0-9a-z]{4}$/.test(normalizedCode)) {
    await recordFailure(userId);
    return false;
  }

  for (let i = 0; i < hashedCodes.length; i++) {
    const match = await comparePassword(normalizedCode, hashedCodes[i]);
    if (match) {
      // Remove used backup code, then persist with an atomic compare-and-swap: the UPDATE only
      // applies if the stored value still equals what we read. Two concurrent requests using the
      // same code cannot both succeed — the slower one sees affectedRows=0 and is rejected.
      // (audit TOTP-2)
      hashedCodes.splice(i, 1);
      const result = await execute(
        'UPDATE users SET totp_backup_codes = ? WHERE id = ? AND totp_backup_codes = ?',
        [JSON.stringify(hashedCodes), userId, backupCodesJson],
      );
      if (result.affectedRows === 0) {
        // Concurrent modification consumed a code first — treat this attempt as invalid.
        await recordFailure(userId);
        return false;
      }
      await clearFailures(userId);
      return true;
    }
  }

  await recordFailure(userId);
  return false;
}
