-- Automatic deletion of inactive accounts (services/inactivity.ts).
-- last_active_at: last sign-in OR session refresh; last_login only moves on a password sign-in, so a
--   player with a remembered session looked inactive.
-- inactivity_notice_at: when the account was told it will be deleted.
-- email_enc / pending_email_enc: the address, AES-256-GCM under a key derived from EMAIL_PEPPER.
--   The hash alone cannot be mailed. NULL for accounts from before this migration.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMP NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS inactivity_notice_at TIMESTAMP NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS email_enc VARCHAR(600) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS pending_email_enc VARCHAR(600) DEFAULT NULL;
-- Repeat-safe: only rows that have no value yet. updated_at keeps its value.
UPDATE users u
  LEFT JOIN (SELECT user_id, MAX(created_at) AS at FROM refresh_tokens GROUP BY user_id) rt ON rt.user_id = u.id
  SET u.last_active_at = GREATEST(u.created_at, COALESCE(u.last_login, u.created_at), COALESCE(rt.at, u.created_at)),
      u.updated_at = u.updated_at
  WHERE u.last_active_at IS NULL;
