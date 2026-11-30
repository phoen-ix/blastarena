import { loadConfig } from '../../../backend/src/config';
import { createPool } from '../../../backend/src/db/connection';

/**
 * Connects the pool to the test MariaDB of the DB suites (REQUIRE_DB_TESTS=1): CI and fleet set
 * DB_*, the other settings get test values.
 */
export async function connectTestDb(): Promise<void> {
  process.env.NODE_ENV = 'test';
  process.env.DB_HOST ??= '127.0.0.1';
  process.env.DB_PASSWORD ??= 'ci_pass_pw';
  process.env.JWT_SECRET ??= 'test_jwt_secret_at_least_thirty_two_chars_long';
  process.env.EMAIL_PEPPER ??= 'test_email_pepper_at_least_thirty_two_chars_long';
  process.env.TOTP_ENCRYPTION_KEY ??= 'ab'.repeat(32);
  loadConfig();
  await createPool();
}
