/** Automatic deletion of inactive players (admin setting `inactive_account_days`, 0 = never). */
export const INACTIVE_ACCOUNT_DAYS_DEFAULT = 365;
/** Leaves the player over two weeks before the warning, which goes out INACTIVITY_NOTICE_DAYS ahead. */
export const INACTIVE_ACCOUNT_DAYS_MIN = 30;
export const INACTIVE_ACCOUNT_DAYS_MAX = 3650;
/** Days between the warning email and the deletion. The `inactiveDaysDesc` texts say 14. */
export const INACTIVITY_NOTICE_DAYS = 14;
