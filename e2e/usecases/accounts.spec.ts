import {
  THE_ADMIN,
  adminTab,
  askForReset,
  authenticatorCode,
  browserOf,
  expect,
  given,
  leaveWorld,
  mailed,
  mailsTo,
  openView,
  setNewPassword,
  settingsTab,
  signIn,
  signOut,
  signedOut,
  test,
  toast,
  tryToSignIn,
  uid,
  userRow,
} from './lib';

/* Accounts, from the admin's hand (or the mailbox's) to the person's (COVERAGE.c.md, U1-U8).
 * Each test is one hand-over followed to the end: the admin acts in Admin > Users, and the person
 * the account belongs to then does what follows from it - in their own browser, through the
 * sign-in form, with the very password or link they were given. A session the change ends is
 * watched on the person's open tab: the socket is closed, and the page, finding the server up,
 * reloads onto the landing page (SocketClient's health poll). */

const WRONG = 'Invalid username or password';
const ENDED = { timeout: 60_000 };

test('U1 a forgotten password: the mailed link sets a new one, the old one and the other device are out', async ({
  browser,
}) => {
  const person = await given.user();
  const elsewhere = await browserOf(browser, person);
  const page = await browserOf(browser);

  await askForReset(page, person.email);
  const link = await mailed(person.email, /Reset your BlastArena password/);
  await page.goto(link);
  await setNewPassword(page, 'Fresh-Pass-2026');
  await expect(
    toast(page, 'Password updated! You can now log in with your new password.'),
  ).toBeVisible();

  // The device that was signed in before is signed out, with no click there.
  await expect(signedOut(elsewhere)).toBeVisible(ENDED);
  await tryToSignIn(page, person.username, person.password);
  await expect(page.locator('#login-error')).toHaveText(WRONG);
  await signIn(page, { username: person.username, password: 'Fresh-Pass-2026' });

  // The link works once.
  await signOut(page);
  await page.goto(link);
  await setNewPassword(page, 'Other-Pass-2026');
  await expect(page.locator('#reset-error')).not.toBeEmpty();
  await expect(page.getByRole('button', { name: 'Request a new reset link' })).toBeVisible();
});

test('U2 a changed address: confirmed from its own mailbox, it is where the next reset goes', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  const address = `new${uid()}@blast-e2e.example`;
  await settingsTab(page, 'account');
  await page.getByLabel('New email address').fill(address);
  await page.getByRole('button', { name: 'Send Confirmation' }).click();
  await expect(page.locator('#acct-email-status')).toHaveText(
    'Confirmation email sent to your new address. The link expires in 24 hours.',
  );
  await page.goto(await mailed(address, /Confirm your new email address/));
  await expect(toast(page, 'Email address updated!')).toBeVisible();

  // Locked out later: a reset asked for the old address reaches nobody, the new one is mailed.
  await signOut(page);
  await askForReset(page, person.email);
  await askForReset(page, address);
  await page.goto(await mailed(address, /Reset your BlastArena password/));
  expect(await mailsTo(person.email)).toBe(0);
  await setNewPassword(page, 'Moved-Pass-2026');
  await expect(
    toast(page, 'Password updated! You can now log in with your new password.'),
  ).toBeVisible();
  await signIn(page, { username: person.username, password: 'Moved-Pass-2026' });
});

test('U3 an account the admin creates signs in with the password the admin typed, and changes it', async ({
  browser,
}) => {
  const admin = await browserOf(browser, THE_ADMIN);
  await adminTab(admin, 'Users');
  const username = `c${uid()}`;
  const password = 'Given-Pass-2026';
  await admin.getByRole('button', { name: 'Create User' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Create User' });
  await dialog.getByLabel('Username').fill(username);
  await dialog.getByLabel('Email').fill(`${username}@blast-e2e.example`);
  await dialog.getByLabel('Password').fill(password);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(toast(admin, `User "${username}" created`)).toBeVisible();

  // No verification mail to wait for: the form lets the person straight into the game.
  const page = await browserOf(browser, { username, password });
  await expect(page.locator('.sidebar-user-name')).toHaveText(username);

  await settingsTab(page, 'account');
  await page.getByLabel('Current password').fill(password);
  await page.getByLabel('New password (min 8 characters)').fill('Own-Pass-2026');
  await page.getByLabel('Confirm new password').fill('Own-Pass-2026');
  await page.getByRole('button', { name: 'Change Password' }).click();
  await expect(toast(page, 'Password changed. Sign in with your new password.')).toBeVisible();
  await tryToSignIn(page, username, password);
  await expect(page.locator('#login-error')).toHaveText(WRONG);
  await signIn(page, { username, password: 'Own-Pass-2026' });
});

test('U4 a password the admin resets: the open tab is signed out, the new password signs in', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  const admin = await browserOf(browser, THE_ADMIN);
  const row = await userRow(admin, person.username);
  await row.getByRole('button', { name: 'Reset PW' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Reset Password' });
  await dialog.getByLabel('New Password').fill('Admin-Set-2026');
  await dialog.getByLabel('Confirm Password').fill('Admin-Set-2026');
  await dialog.getByRole('button', { name: 'Reset Password' }).click();
  await expect(toast(admin, `Password reset for "${person.username}"`)).toBeVisible();

  await expect(signedOut(page)).toBeVisible(ENDED);
  await tryToSignIn(page, person.username, person.password);
  await expect(page.locator('#login-error')).toHaveText(WRONG);
  await signIn(page, { username: person.username, password: 'Admin-Set-2026' });
});

test('U5 a deactivated account is signed out and refused; reactivated, it signs in', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  const admin = await browserOf(browser, THE_ADMIN);
  let row = await userRow(admin, person.username);
  await row.getByRole('button', { name: 'Deactivate' }).click();
  await admin
    .getByRole('dialog', { name: 'Deactivate User' })
    .getByRole('button', { name: 'Deactivate' })
    .click();
  await expect(toast(admin, 'User deactivated')).toBeVisible();

  await expect(signedOut(page)).toBeVisible(ENDED);
  await tryToSignIn(page, person.username, person.password);
  await expect(page.locator('#login-error')).toHaveText('Account has been deactivated');

  row = await userRow(admin, person.username);
  await row.getByRole('button', { name: 'Reactivate' }).click();
  await expect(toast(admin, 'User reactivated')).toBeVisible();
  await signIn(page, person);
});

test('U6 a role the admin changes is the one the open tab comes back with: staff tabs, then none', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  await expect(page.locator('#nav-admin')).toHaveCount(0);
  const admin = await browserOf(browser, THE_ADMIN);
  const row = await userRow(admin, person.username);
  const confirm = admin.getByRole('dialog', { name: 'Change Role' });

  await row.getByRole('combobox').selectOption('moderator');
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await expect(toast(admin, 'Role changed to moderator')).toBeVisible();
  // The tab reloads by itself and signs in again with the new role (the session is kept).
  await expect(page.locator('.hud-ow-board')).toBeVisible({ timeout: 90_000 });
  await leaveWorld(page);
  await openView(page, 'admin');
  await expect(page.locator('#admin-tab-bar').getByRole('button')).toHaveText([
    'Users',
    'Matches',
    'Rooms',
  ]);

  await row.getByRole('combobox').selectOption('user');
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await expect(toast(admin, 'Role changed to user')).toBeVisible();
  await expect(page.locator('.hud-ow-board')).toBeVisible({ timeout: 90_000 });
  await leaveWorld(page);
  await expect(page.locator('#nav-admin')).toHaveCount(0);
});

test('U7 two-factor the admin resets: the next sign-in asks for no code, and it can be set up again', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  await settingsTab(page, 'account');
  await page.getByRole('button', { name: 'Enable 2FA' }).click();
  const setup = page.getByRole('dialog', { name: 'Set Up Two-Factor Authentication' });
  const secret = (await setup.locator('code').textContent())!.trim();
  await setup.getByLabel('Verification Code').fill(authenticatorCode(secret));
  await setup.getByRole('button', { name: 'Confirm & Enable' }).click();
  await expect(page.getByText('Two-factor authentication is enabled.')).toBeVisible();
  await signOut(page);
  await tryToSignIn(page, person.username, person.password);
  const codeStep = page.locator('.auth-form').getByRole('heading', {
    name: 'Two-Factor Authentication',
  });
  await expect(codeStep).toBeVisible();
  await page.locator('.auth-form').getByRole('button', { name: 'Back to Login' }).click();

  const admin = await browserOf(browser, THE_ADMIN);
  const row = await userRow(admin, person.username);
  await expect(row).toContainText('Enabled');
  await row.getByRole('button', { name: 'Reset 2FA' }).click();
  await admin
    .getByRole('dialog', { name: 'Reset Two-Factor Authentication' })
    .getByRole('button', { name: 'Reset 2FA' })
    .click();
  await expect(toast(admin, 'Two-factor authentication reset')).toBeVisible();

  await signIn(page, person);
  await settingsTab(page, 'account');
  await expect(page.getByRole('button', { name: 'Enable 2FA' })).toBeVisible();
});

test('U8 a deleted account is signed out and its password no longer signs in', async ({
  browser,
}) => {
  const person = await given.user();
  const page = await browserOf(browser, person);
  const admin = await browserOf(browser, THE_ADMIN);
  const row = await userRow(admin, person.username);
  await row.getByRole('button', { name: 'Delete' }).click();
  await admin
    .getByRole('dialog', { name: 'Delete User' })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect(toast(admin, 'User deleted permanently')).toBeVisible();

  await expect(signedOut(page)).toBeVisible(ENDED);
  await tryToSignIn(page, person.username, person.password);
  await expect(page.locator('#login-error')).toHaveText(WRONG);
});
