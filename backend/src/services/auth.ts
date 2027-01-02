import jwt from 'jsonwebtoken';
import type { ResultSetHeader } from 'mysql2';
import { getConfig } from '../config';
import { query, execute, withTransaction, isDuplicateKeyError } from '../db/connection';
import {
  hashPassword,
  comparePassword,
  needsRehash,
  generateToken,
  hashToken,
  hashEmail,
  encryptEmail,
  generateEmailHint,
  scrubEmailError,
} from '../utils/crypto';
import { dummyHash } from '../utils/passwords';
import { sendVerificationEmail, sendPasswordResetEmail, sendEmailTakenRegistrationWarning } from './email';
import { AppError } from '../middleware/errorHandler';
import { ACCESS_TOKEN_TYPE, REVOKED_ALL_KEY, revokedAtKey } from '../middleware/auth';
import { getRedis } from '../db/redis';
import { getIO } from '../game/registry';
import {
  AuthPayload,
  PublicUser,
  AuthResponse,
  RegisterResponse,
  UserRole,
  TotpChallengeResponse,
  getErrorMessage,
} from '@blast-arena/shared';
import * as totpService from './totp';
import { logger } from '../utils/logger';
import { UserRow, RefreshTokenJoinRow, IdRow, IdWithLanguageRow } from '../db/types';
import * as cosmeticsService from './cosmetics';

function toPublicUser(row: UserRow | RefreshTokenJoinRow): PublicUser {
  return {
    id: 'user_id' in row ? row.user_id : row.id,
    username: row.username,
    role: row.role as UserRole,
    language: 'language' in row ? (row.language as string) : 'en',
    emailVerified: !!row.email_verified,
    twoFactorEnabled: !!row.totp_enabled,
  };
}

function generateAccessToken(payload: AuthPayload): string {
  const config = getConfig();
  // `iat` to the millisecond, not jsonwebtoken's whole second: a token issued in the same second
  // as a revocation, but after it, must not be taken for one from before (issuedBeforeRevocation).
  return jwt.sign({ ...payload, typ: ACCESS_TOKEN_TYPE, iat: Date.now() / 1000 }, config.JWT_SECRET, {
    expiresIn: config.JWT_EXPIRES_IN,
  } as jwt.SignOptions);
}

/** How long a revocation mark lives: as long as an access token issued before it can. */
const revocationTtlSeconds = (): number => Math.ceil(parseExpiresIn(getConfig().JWT_EXPIRES_IN) / 1000);

/**
 * End the user's access at once: every access token issued before now is refused (authMiddleware
 * and the socket handshake, issuedBeforeRevocation) and the sockets they opened are closed. For an
 * admin's deactivate, delete, role change and Revoke Sessions, and a password reset or change,
 * which used to leave the access token working for up to its lifetime.
 */
export async function revokeAccess(userId: number): Promise<void> {
  await getRedis().set(revokedAtKey(userId), Date.now(), 'EX', revocationTtlSeconds());
  try {
    getIO().in(`user:${userId}`).disconnectSockets(true);
  } catch (err) {
    // No socket server (a CLI context): the tokens are refused regardless.
    logger.warn({ err: getErrorMessage(err), userId }, 'Could not disconnect revoked user');
  }
}

/**
 * revokeAccess for every user but the admin who pressed Revoke All, in one mark instead of one per
 * user. The caller closes the sockets.
 */
export async function revokeAllAccess(exceptUserId: number): Promise<void> {
  const mark = JSON.stringify({ at: Date.now(), except: exceptUserId });
  await getRedis().set(REVOKED_ALL_KEY, mark, 'EX', revocationTtlSeconds());
}

export function generateLocalCoopToken(userId: number, username: string, durationHours: number): string {
  const config = getConfig();
  const expiresIn = durationHours > 0 ? `${durationHours}h` : '24h';
  return jwt.sign({ userId, username, purpose: 'local-coop-p2' }, config.JWT_SECRET, {
    expiresIn,
  } as jwt.SignOptions);
}

export function verifyLocalCoopToken(token: string): { userId: number; username: string } | null {
  try {
    const config = getConfig();
    const decoded = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as {
      userId: number;
      username: string;
      purpose?: string;
    };
    if (decoded.purpose !== 'local-coop-p2') return null;
    return { userId: decoded.userId, username: decoded.username };
  } catch {
    return null;
  }
}

/** Pending local co-op P2 sign-in that still needs P2's 2FA code (bound to the host account). */
export function generateLocalCoopTotpToken(userId: number, hostUserId: number, duration: number): string {
  const config = getConfig();
  return jwt.sign({ userId, hostUserId, duration, purpose: 'local-coop-totp' }, config.JWT_SECRET, {
    expiresIn: '5m',
  } as jwt.SignOptions);
}

export function verifyLocalCoopTotpToken(
  token: string,
  hostUserId: number,
): { userId: number; duration: number } | null {
  try {
    const decoded = jwt.verify(token, getConfig().JWT_SECRET, { algorithms: ['HS256'] }) as {
      userId: number;
      hostUserId: number;
      duration: number;
      purpose?: string;
    };
    if (decoded.purpose !== 'local-coop-totp' || decoded.hostUserId !== hostUserId) return null;
    return { userId: decoded.userId, duration: decoded.duration };
  } catch {
    return null;
  }
}

export function generateLocalCoopSocketToken(userId: number, username: string): string {
  const config = getConfig();
  return jwt.sign({ userId, username, purpose: 'local-coop-socket' }, config.JWT_SECRET, {
    expiresIn: '5m',
  } as jwt.SignOptions);
}

export function verifyLocalCoopSocketToken(token: string): { userId: number; username: string } | null {
  try {
    const config = getConfig();
    const decoded = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as {
      userId: number;
      username: string;
      purpose?: string;
    };
    if (decoded.purpose !== 'local-coop-socket') return null;
    return { userId: decoded.userId, username: decoded.username };
  } catch {
    return null;
  }
}

/** Lifetime of a refresh token (DB `expires_at` and the refresh cookie), in ms. */
export function refreshTokenLifetimeMs(): number {
  return parseExpiresIn(getConfig().JWT_REFRESH_EXPIRES_IN);
}

function parseExpiresIn(expiresIn: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(expiresIn);
  if (!match) return 7 * 24 * 60 * 60 * 1000; // default 7 days
  const value = parseInt(match[1]);
  const unit = match[2];
  switch (unit) {
    case 's':
      return value * 1000;
    case 'm':
      return value * 60 * 1000;
    case 'h':
      return value * 60 * 60 * 1000;
    case 'd':
      return value * 24 * 60 * 60 * 1000;
    default:
      return 7 * 24 * 60 * 60 * 1000;
  }
}

export async function register(
  username: string,
  email: string,
  password: string,
  language = 'en',
): Promise<RegisterResponse> {
  const config = getConfig();
  const normalizedEmail = email.toLowerCase();
  const emailHash = hashEmail(normalizedEmail, config.EMAIL_PEPPER);
  const emailHint = generateEmailHint(normalizedEmail);

  // Check username (public info — safe to reveal)
  const usernameExists = await query<IdRow[]>('SELECT id FROM users WHERE username = ?', [username]);
  if (usernameExists.length > 0) {
    throw new AppError('Username already taken', 409, 'CONFLICT');
  }

  // Check email — never reveal existence. If the email is already registered we warn the existing
  // owner and return the SAME response as a successful registration, so the response cannot be used
  // to tell whether an email is registered. The hashPassword call keeps the timing comparable to
  // the real-registration path below. (audit EMAIL-005)
  const emailExists = await query<IdWithLanguageRow[]>('SELECT id, language FROM users WHERE email_hash = ?', [
    emailHash,
  ]);
  if (emailExists.length > 0) {
    await hashPassword(password);
    sendEmailTakenRegistrationWarning(normalizedEmail, emailExists[0].language || 'en').catch((err) => {
      logger.error({ err: scrubEmailError(err) }, 'Failed to send email-taken registration warning');
    });
    return { emailVerificationRequired: true };
  }

  const passwordHash = await hashPassword(password);
  const verifyToken = generateToken();
  const verifyExpires = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);

  let result: ResultSetHeader;
  try {
    result = await execute(
      `INSERT INTO users (username, email_hash, email_hint, email_enc, password_hash, email_verify_token, email_verify_expires, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        username,
        emailHash,
        emailHint,
        encryptEmail(normalizedEmail, config.EMAIL_PEPPER),
        passwordHash,
        hashToken(verifyToken),
        verifyExpires,
        language,
      ],
    );
  } catch (err) {
    // A concurrent registration took the name (or the email) between the checks above and this
    // INSERT: answer as those checks would have, not with the driver's 500. (cf. audit B13)
    if (!isDuplicateKeyError(err)) throw err;
    const taken = await query<IdRow[]>('SELECT id FROM users WHERE username = ?', [username]);
    if (taken.length > 0) throw new AppError('Username already taken', 409, 'CONFLICT');
    return { emailVerificationRequired: true };
  }

  // Create user_stats row
  await execute('INSERT INTO user_stats (user_id) VALUES (?)', [result.insertId]);

  // Grant default cosmetics (non-blocking)
  cosmeticsService.unlockDefaultCosmetics(result.insertId).catch((err) => {
    logger.error({ err }, 'Failed to unlock default cosmetics');
  });

  // Send verification email (non-blocking)
  sendVerificationEmail(normalizedEmail, verifyToken, language).catch((err) => {
    logger.error({ err: scrubEmailError(err) }, 'Failed to send verification email');
  });

  // No session is issued at registration — the account must verify its email before logging in.
  return { emailVerificationRequired: true };
}

export async function verifyCredentials(username: string, password: string): Promise<PublicUser> {
  const rows = await query<UserRow[]>(
    'SELECT id, username, password_hash, role, language, is_deactivated, email_verified, totp_enabled FROM users WHERE username = ?',
    [username],
  );

  // The password is checked first, and for an unknown name against a dummy hash of the same cost,
  // so neither the answer nor its timing tells an unauthenticated caller whether a username
  // exists or is deactivated. Deactivation is revealed only to someone who knows the password.
  const user = rows[0];
  const valid = await comparePassword(password, user?.password_hash ?? (await dummyHash()));
  if (!user || !valid) {
    throw new AppError('Invalid username or password', 401, 'INVALID_CREDENTIALS');
  }

  if (user.is_deactivated) {
    throw new AppError('Account has been deactivated', 403, 'DEACTIVATED');
  }

  // A bcrypt hash (or argon2id with older parameters) becomes today's argon2id while the
  // password is at hand.
  if (needsRehash(user.password_hash)) {
    await execute('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [
      await hashPassword(password),
      user.id,
      user.password_hash,
    ]);
  }

  return toPublicUser(user);
}

export async function login(
  username: string,
  password: string,
): Promise<{ auth: AuthResponse; refreshToken: string } | TotpChallengeResponse> {
  const publicUser = await verifyCredentials(username, password);

  // Check if TOTP is enabled — return challenge instead of tokens
  if (publicUser.twoFactorEnabled) {
    const config = getConfig();
    const totpToken = jwt.sign(
      {
        userId: publicUser.id,
        username: publicUser.username,
        role: publicUser.role,
        purpose: 'totp-challenge',
      },
      config.JWT_SECRET,
      { expiresIn: '5m' } as jwt.SignOptions,
    );
    return { totpRequired: true, totpToken };
  }

  return completeLogin(publicUser);
}

/**
 * The account is in use: restarts its inactivity period and withdraws a deletion notice
 * (services/inactivity.ts). For every sign-in and session refresh: a remembered session never
 * signs in again, so last_login alone made a daily player look inactive.
 */
export async function touchActivity(userId: number): Promise<void> {
  await execute(TOUCH_ACTIVITY_SQL, [userId]);
}
const TOUCH_ACTIVITY_SQL = 'UPDATE users SET last_active_at = NOW(), inactivity_notice_at = NULL WHERE id = ?';

async function completeLogin(publicUser: PublicUser): Promise<{ auth: AuthResponse; refreshToken: string }> {
  // Update last login
  await execute('UPDATE users SET last_login = NOW() WHERE id = ?', [publicUser.id]);
  await touchActivity(publicUser.id);

  const accessToken = generateAccessToken({
    userId: publicUser.id,
    username: publicUser.username,
    role: publicUser.role,
    emailVerified: publicUser.emailVerified,
  });

  // Create refresh token
  const refreshToken = generateToken();
  const refreshHash = hashToken(refreshToken);
  const expiresMs = refreshTokenLifetimeMs();
  const expiresAt = new Date(Date.now() + expiresMs);

  await execute('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)', [
    publicUser.id,
    refreshHash,
    expiresAt,
  ]);

  return { auth: { user: publicUser, accessToken }, refreshToken };
}

export async function completeTotpLogin(
  totpToken: string,
  code: string,
): Promise<{ auth: AuthResponse; refreshToken: string }> {
  const config = getConfig();

  let decoded: { userId: number; username: string; role: string; purpose?: string };
  try {
    decoded = jwt.verify(totpToken, config.JWT_SECRET, { algorithms: ['HS256'] }) as typeof decoded;
  } catch {
    throw new AppError('Invalid or expired 2FA token', 401, 'INVALID_TOKEN');
  }

  if (decoded.purpose !== 'totp-challenge') {
    throw new AppError('Invalid token purpose', 401, 'INVALID_TOKEN');
  }

  const verified = await totpService.verifyCode(decoded.userId, code);
  if (!verified) {
    throw new AppError('Invalid verification code', 401, 'INVALID_TOTP_CODE');
  }

  // Re-query user to get current state
  const rows = await query<UserRow[]>(
    'SELECT id, username, role, language, email_verified, totp_enabled, is_deactivated FROM users WHERE id = ?',
    [decoded.userId],
  );
  if (rows.length === 0 || rows[0].is_deactivated) {
    throw new AppError('Account not found or deactivated', 401, 'INVALID_CREDENTIALS');
  }

  const publicUser = toPublicUser(rows[0]);
  return completeLogin(publicUser);
}

export async function refreshAccessToken(
  refreshTokenValue: string,
): Promise<{ auth: AuthResponse; refreshToken: string }> {
  const tokenHash = hashToken(refreshTokenValue);

  const rows = await query<RefreshTokenJoinRow[]>(
    `SELECT rt.id, rt.user_id, rt.expires_at, rt.revoked,
            u.username, u.role, u.language, u.is_deactivated, u.email_verified, u.totp_enabled
     FROM refresh_tokens rt
     JOIN users u ON u.id = rt.user_id
     WHERE rt.token_hash = ?`,
    [tokenHash],
  );

  if (rows.length === 0) {
    throw new AppError('Invalid refresh token', 401, 'INVALID_TOKEN');
  }

  const row = rows[0];

  if (row.revoked) {
    // Potential token reuse - revoke all tokens for this user
    await execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [row.user_id]);
    throw new AppError('Token reuse detected', 401, 'TOKEN_REUSE');
  }

  if (new Date(row.expires_at) < new Date()) {
    throw new AppError('Refresh token expired', 401, 'TOKEN_EXPIRED');
  }

  if (row.is_deactivated) {
    throw new AppError('Account has been deactivated', 403, 'DEACTIVATED');
  }

  // Issue new refresh token (rotation)
  const newRefreshToken = generateToken();
  const newHash = hashToken(newRefreshToken);
  const expiresMs = refreshTokenLifetimeMs();
  const expiresAt = new Date(Date.now() + expiresMs);

  // Revoke-old and insert-new in one transaction. As two statements, an INSERT failure after a
  // successful revoke left the user with no valid refresh token at all — logged out by a
  // transient DB error. The compare-and-swap on `revoked = FALSE` is unchanged: a concurrent
  // rotation of the same token still loses and is treated as reuse. (audit B12)
  let reuseDetected = false;
  await withTransaction(async (conn) => {
    const [revokeResult] = await conn.execute<ResultSetHeader>(
      'UPDATE refresh_tokens SET revoked = TRUE WHERE id = ? AND revoked = FALSE',
      [row.id],
    );
    if (revokeResult.affectedRows === 0) {
      reuseDetected = true;
      return;
    }
    await conn.execute('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)', [
      row.user_id,
      newHash,
      expiresAt,
    ]);
    await conn.execute(TOUCH_ACTIVITY_SQL, [row.user_id]);
  });
  if (reuseDetected) {
    // Another concurrent request already revoked this token — treat as reuse
    await execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [row.user_id]);
    throw new AppError('Token reuse detected', 401, 'TOKEN_REUSE');
  }

  const publicUser = toPublicUser(row);
  const accessToken = generateAccessToken({
    userId: row.user_id,
    username: row.username,
    role: row.role as UserRole,
    emailVerified: publicUser.emailVerified,
  });

  return { auth: { user: publicUser, accessToken }, refreshToken: newRefreshToken };
}

export async function logout(refreshTokenValue: string): Promise<void> {
  const tokenHash = hashToken(refreshTokenValue);
  await execute('UPDATE refresh_tokens SET revoked = TRUE WHERE token_hash = ?', [tokenHash]);
}

export async function verifyEmail(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  // Reject expired tokens. Rows predating the email_verify_expires column have NULL expiry and are
  // still accepted (legacy grace); all tokens issued after this change carry a 24h expiry. (audit EMAIL-001)
  const result = await execute(
    `UPDATE users SET email_verified = TRUE, email_verify_token = NULL, email_verify_expires = NULL, verification_resend_count = 0
     WHERE email_verify_token = ? AND (email_verify_expires IS NULL OR email_verify_expires > NOW())`,
    [tokenHash],
  );
  if (result.affectedRows === 0) {
    throw new AppError('Invalid or expired verification token', 400, 'INVALID_TOKEN');
  }
}

const MAX_VERIFICATION_RESENDS = 3;
/** Email-verification tokens expire after this window. (audit EMAIL-001) */
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

export async function resendVerificationEmail(userId: number, email: string): Promise<{ remainingResends: number }> {
  const config = getConfig();
  const normalizedEmail = email.toLowerCase().trim();
  const emailHash = hashEmail(normalizedEmail, config.EMAIL_PEPPER);

  const rows = await query<UserRow[]>(
    'SELECT id, email_hash, email_verified, language, verification_resend_count FROM users WHERE id = ? AND email_hash = ?',
    [userId, emailHash],
  );
  if (rows.length === 0) {
    // Email doesn't match — return silently to avoid enumeration
    return { remainingResends: 0 };
  }
  const user = rows[0];
  if (user.email_verified) {
    return { remainingResends: 0 };
  }

  const resendCount = user.verification_resend_count ?? 0;
  if (resendCount >= MAX_VERIFICATION_RESENDS) {
    throw new AppError('Resend limit reached', 429, 'RESEND_LIMIT_REACHED');
  }

  const newToken = generateToken();
  const verifyExpires = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
  // email_enc: fills it in for an account from before the address was kept.
  await execute('UPDATE users SET email_verify_token = ?, email_verify_expires = ?, email_enc = ? WHERE id = ?', [
    hashToken(newToken),
    verifyExpires,
    encryptEmail(normalizedEmail, config.EMAIL_PEPPER),
    userId,
  ]);

  await sendVerificationEmail(normalizedEmail, newToken, user.language || 'en');

  // Counted only once the mail has actually gone out. The increment used to be folded into the
  // token UPDATE above, so an SMTP failure (which propagates as an error) still burned one of the
  // three attempts. (audit B14)
  await execute('UPDATE users SET verification_resend_count = verification_resend_count + 1 WHERE id = ?', [userId]);

  return { remainingResends: MAX_VERIFICATION_RESENDS - resendCount - 1 };
}

export async function forgotPassword(email: string): Promise<void> {
  const config = getConfig();
  const emailHash = hashEmail(email.toLowerCase().trim(), config.EMAIL_PEPPER);

  const rows = await query<IdWithLanguageRow[]>('SELECT id, language FROM users WHERE email_hash = ?', [emailHash]);
  if (rows.length === 0) {
    // Don't reveal whether email exists
    return;
  }

  const resetToken = generateToken();
  const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  // email_enc: fills it in for an account from before the address was kept.
  await execute(
    'UPDATE users SET password_reset_token = ?, password_reset_expires = ?, email_enc = ? WHERE email_hash = ?',
    [hashToken(resetToken), expires, encryptEmail(email, config.EMAIL_PEPPER), emailHash],
  );

  // Fire and forget. Awaiting the SMTP round-trip made the response measurably slower for a
  // registered address than for an unknown one — and an SMTP outage turned a known address into a
  // 500 while an unknown one still returned 200. Either difference is an account-existence oracle,
  // which defeats the deliberate uniform-response design used in register. (audit EMAIL-TIMING-1)
  void sendPasswordResetEmail(email, resetToken, rows[0].language || 'en').catch((err) => {
    logger.warn({ err: scrubEmailError(err) }, 'Failed to send password reset email');
  });
}

/**
 * Delete refresh tokens that are expired or revoked.
 *
 * Rows were inserted on every login and every rotation and only ever flagged `revoked` — nothing
 * ever removed them, despite `idx_refresh_tokens_expires` existing for exactly this job. With a
 * 15 minute access token, one active user writes ~96 rows a day, forever, and the token_hash
 * lookup on /auth/refresh degrades along with the table. (audit REFRESH-TOKEN-REAP-1)
 */
/** Rows per DELETE in cleanupExpiredRefreshTokens — bounds the write lock per statement. */
const REFRESH_TOKEN_REAP_CHUNK = 10000;
/** Revoked tokens are kept this long so a replayed old token still trips reuse detection. */
const REVOKED_TOKEN_RETENTION = 'INTERVAL 1 DAY';

export async function cleanupExpiredRefreshTokens(): Promise<number> {
  // Two indexed predicates, each deleted in bounded chunks. The single
  // `WHERE expires_at < NOW() OR revoked = TRUE` defeated idx_refresh_tokens_expires (an OR across
  // two columns is a full scan) and took one long write lock on a table that grows by ~96 rows
  // per active user per day. Each predicate here has its own index (expires_at from 001;
  // (revoked, created_at) from 040). (audit E8)
  let total = 0;
  total += await deleteInChunks('DELETE FROM refresh_tokens WHERE expires_at < NOW() LIMIT ?');
  total += await deleteInChunks(
    `DELETE FROM refresh_tokens WHERE revoked = TRUE AND created_at < NOW() - ${REVOKED_TOKEN_RETENTION} LIMIT ?`,
  );
  return total;
}

/** Run a `DELETE … LIMIT ?` until it affects fewer rows than the chunk size. */
async function deleteInChunks(sql: string): Promise<number> {
  let total = 0;
  for (;;) {
    const result = await execute(sql, [REFRESH_TOKEN_REAP_CHUNK]);
    const affected = result.affectedRows ?? 0;
    total += affected;
    if (affected < REFRESH_TOKEN_REAP_CHUNK) return total;
  }
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const tokenHash = hashToken(token);
  const passwordHash = await hashPassword(newPassword);

  // Atomic: verify token + update password in one step (prevents TOCTOU race)
  // id = LAST_INSERT_ID(id) captures the matched row's id in result.insertId
  const result = await execute(
    `UPDATE users SET password_hash = ?, password_reset_token = NULL, password_reset_expires = NULL,
     id = LAST_INSERT_ID(id)
     WHERE password_reset_token = ? AND password_reset_expires > NOW()`,
    [passwordHash, tokenHash],
  );

  if (result.affectedRows === 0) {
    throw new AppError('Invalid or expired reset token', 400, 'INVALID_TOKEN');
  }

  const userId = result.insertId;

  // Revoke all refresh tokens for security
  await execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [userId]);
  await revokeAccess(userId);
}
