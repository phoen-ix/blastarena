import type { ResultSetHeader } from 'mysql2';
import { INACTIVITY_NOTICE_DAYS, getErrorMessage } from '@blast-arena/shared';
import { getConfig } from '../config';
import { execute, query } from '../db/connection';
import type { InactiveUserRow, UserRow } from '../db/types';
import { decryptEmail, scrubEmailError } from '../utils/crypto';
import { logger } from '../utils/logger';
import { logAdminAction } from './admin-audit';
import { revokeAccess } from './auth';
import { sendInactivityWarning } from './email';
import { getInactiveAccountDays } from './settings';

/**
 * Only players: admins and moderators are never deleted, however long they stay away. Deactivated
 * accounts are left to Account Cleanup, because their owners cannot sign in to keep them.
 */
const ELIGIBLE = "role = 'user' AND is_deactivated = FALSE";
/** One parameter: days. */
const IDLE = 'COALESCE(last_active_at, created_at) <= NOW() - INTERVAL ? DAY';

/**
 * Deletes the accounts nobody has used for `inactive_account_days`, INACTIVITY_NOTICE_DAYS after
 * warning them by email. Runs at startup and daily (index.ts).
 *
 * `inactivity_notice_at` is the warning. An account is deleted only once its notice is that old, so
 * neither an update nor a lowered timeout deletes anyone at once, and a warning that could not be
 * sent leaves no notice and is tried again the next day. Accounts from before migration 050 have no
 * readable address: they get the notice, and the same wait, without a mail (owner decision 2027-01-02).
 */
export async function runInactivityJob(): Promise<void> {
  const days = await getInactiveAccountDays();
  if (days === 0) {
    await execute('UPDATE users SET inactivity_notice_at = NULL WHERE inactivity_notice_at IS NOT NULL');
    return;
  }
  const warnDays = days - INACTIVITY_NOTICE_DAYS;

  // A notice that no longer applies: role or status changed, or the timeout was raised. (Activity
  // withdraws it at once, touchActivity.)
  await execute(
    `UPDATE users SET inactivity_notice_at = NULL
     WHERE inactivity_notice_at IS NOT NULL AND NOT (${ELIGIBLE} AND ${IDLE})`,
    [warnDays],
  );

  const due = await query<InactiveUserRow[]>(
    `SELECT id, username, language, email_enc,
            GREATEST(COALESCE(last_active_at, created_at) + INTERVAL ? DAY, NOW() + INTERVAL ? DAY) AS delete_at
     FROM users WHERE inactivity_notice_at IS NULL AND ${ELIGIBLE} AND ${IDLE}`,
    [days, INACTIVITY_NOTICE_DAYS, warnDays],
  );
  let warned = 0;
  for (const user of due) {
    try {
      if (user.email_enc) {
        const email = decryptEmail(user.email_enc, getConfig().EMAIL_PEPPER);
        await sendInactivityWarning(email, user.username, user.delete_at, user.language || 'en');
      }
    } catch (err) {
      logger.warn({ err: scrubEmailError(err), userId: user.id }, 'Inactivity warning not sent, account kept');
      continue;
    }
    // The conditions again: the player may have signed in while the mail was on its way.
    await execute(`UPDATE users SET inactivity_notice_at = NOW() WHERE id = ? AND ${ELIGIBLE} AND ${IDLE}`, [
      user.id,
      warnDays,
    ]);
    warned++;
  }

  const expired = `${ELIGIBLE} AND ${IDLE} AND inactivity_notice_at <= NOW() - INTERVAL ? DAY`;
  const expiredParams = [days, INACTIVITY_NOTICE_DAYS];
  const doomed = await query<UserRow[]>(`SELECT id, username FROM users WHERE ${expired}`, expiredParams);
  let deleted = 0;
  for (const user of doomed) {
    // The conditions again: a sign-in or a promotion since the SELECT keeps the account.
    const result: ResultSetHeader = await execute(`DELETE FROM users WHERE id = ? AND ${expired}`, [
      user.id,
      ...expiredParams,
    ]);
    if (result.affectedRows === 0) continue;
    deleted++;
    await logAdminAction(null, 'auto_delete_inactive', 'user', user.id, user.username);
    await revokeAccess(user.id).catch((err: unknown) => {
      logger.warn({ err: getErrorMessage(err), userId: user.id }, 'Could not revoke access of a deleted account');
    });
  }

  if (due.length > 0 || deleted > 0) {
    logger.info({ days, warned, notWarned: due.length - warned, deleted }, 'Inactive account job finished');
  }
}
