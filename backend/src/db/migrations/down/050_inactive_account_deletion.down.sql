ALTER TABLE users
  DROP COLUMN IF EXISTS last_active_at,
  DROP COLUMN IF EXISTS inactivity_notice_at,
  DROP COLUMN IF EXISTS email_enc,
  DROP COLUMN IF EXISTS pending_email_enc;
