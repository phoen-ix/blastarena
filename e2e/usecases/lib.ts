import {
  test as base,
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import {
  ADMIN_NAME,
  adminSession,
  createUser,
  firstLink,
  mailCount,
  mailTo,
  ok,
  PASSWORD,
  resetRateLimits,
  sql,
  token,
  totp,
  uid,
  type Account,
} from '../b/support';
import {
  befriend,
  clickCanvas,
  countdownOver,
  expectScene,
  gameOver,
  seedWorld,
  selfDestruct,
} from '../player/lib';

/* Use cases: a chain in which one person hands something to another - an account, a mailed link,
 * a setting, a piece of content, a room - and the second person USES it (COVERAGE.c.md).
 *
 * The feature specs set their preconditions up through the API and often read the outcome
 * through it too, so what one page produced was rarely what the next one used: an account the
 * admin created in the UI was "signed in" with an API call, a deactivation ended at a 403 from
 * POST /auth/login, a setting was read back with GET (test audit 2026-11-22). No admin spec used
 * the sign-in form.
 *
 * The rules here, pinned by backend/tests/utils/testHygiene.test.ts:
 * - Every person acts in their own browser and signs in through the FORM, admins too
 *   (`browserOf(browser, THE_ADMIN)`).
 * - What is handed over is the SAME thing that is used: the password the admin typed, the link in
 *   the mail to that address (`mailed`), the code the person's authenticator shows.
 * - The outcome is read on the affected person's screen.
 * - A use-case spec calls no API and imports only `./lib`. Facts a use case needs but is not about
 *   (a second account, a friendship, a map, a setting put back afterwards) come from `given`
 *   below, the one place that does. */

export { clickCanvas, countdownOver, expect, expectScene, gameOver, PASSWORD, selfDestruct, uid };
export type { Account };

/** The stack's admin. Signs in through the form like everyone else. */
export const THE_ADMIN = { username: ADMIN_NAME, password: PASSWORD };

let problems: string[] = [];
let opened: BrowserContext[] = [];

/** Each person's browser is watched: a page error or a 5xx answer fails the test. Every browser a
 * test opened is closed after it (a signed-in page keeps rendering the open world). */
export const test = base.extend<{ guard: void }>({
  guard: [
    async ({}, use, testInfo) => {
      // Several people sign in, render a live arena and wait on mail: 2 min is tight.
      testInfo.setTimeout(Math.max(testInfo.timeout, 240_000));
      problems = [];
      opened = [];
      await use();
      await Promise.all(opened.map((c) => c.close()));
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

/** A person's own browser - their own cookies - signed in through the form when `who` is
 * given, and then in the lobby. */
export async function browserOf(
  browser: Browser,
  who?: { username: string; password: string },
): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-GB',
    timezoneId: 'Europe/Vienna',
    reducedMotion: 'reduce',
  });
  opened.push(context);
  // Low graphics quality: the live arena behind the landing and the open world render in
  // software WebGL here, and at High several of them starve a loaded machine.
  await context.addInitScript(() => {
    if (!localStorage.getItem('blast-arena-settings')) {
      localStorage.setItem('blast-arena-settings', JSON.stringify({ quality: 'low' }));
    }
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });
  if (who) await signIn(page, who);
  return page;
}

/** Fill in the sign-in form and submit; what happens next is the test's to say. */
export async function tryToSignIn(page: Page, username: string, password: string): Promise<void> {
  // The stack's admin is registered and promoted on first use.
  if (username === THE_ADMIN.username) await adminSession();
  // Login allows 10 tries per 15 min per address; the whole suite signs in from one.
  resetRateLimits();
  await page.goto('/');
  await page.getByRole('button', { name: 'Login' }).click();
  const form = page.locator('.auth-form');
  await form.getByLabel('Username').fill(username);
  await form.getByLabel('Password').fill(password);
  await form.getByRole('button', { name: 'Login', exact: true }).click();
}

/** Signed in through the form, out of the open world (where every sign-in lands), in the lobby. */
export async function signIn(page: Page, who: { username: string; password: string }) {
  await tryToSignIn(page, who.username, who.password);
  await leaveWorld(page);
}

/** From the open world to the lobby. */
export async function leaveWorld(page: Page): Promise<void> {
  // Boot, textures, socket and the join: slow on a loaded host.
  await expect(page.locator('.hud-ow-board')).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await page.locator('#leave-confirm').click();
  await expect(page.locator('.sidebar')).toBeVisible();
}

export async function signOut(page: Page): Promise<void> {
  await page.locator('#nav-logout').click();
  await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
}

/** The landing page: someone signed out, or never signed in. */
export const signedOut = (page: Page) => page.getByRole('button', { name: 'Login' });

/** Opens a lobby view by its sidebar entry (`rooms`, `friends`, `settings`, `admin`, ...). */
export async function openView(page: Page, id: string): Promise<void> {
  await page.locator(`#nav-${id}`).click();
  await expect(page.locator(`#nav-${id}`)).toHaveClass(/active/);
}

export async function adminTab(page: Page, tab: string): Promise<void> {
  if (!(await page.locator('#admin-tab-bar').isVisible())) await openView(page, 'admin');
  const btn = page.locator('#admin-tab-bar').getByRole('button', { name: tab, exact: true });
  await btn.click();
  await expect(btn).toHaveClass(/active/);
}

export async function settingsTab(page: Page, tab: string): Promise<void> {
  await openView(page, 'settings');
  const btn = page.locator(`#settings-tab-bar [data-tab="${tab}"]`);
  await btn.click();
  await expect(btn).toHaveClass(/active/);
}

/** The admin finds a user in Admin > Users. */
export async function userRow(adminPage: Page, username: string) {
  await adminTab(adminPage, 'Users');
  await adminPage.getByRole('textbox', { name: 'Search by username or email' }).fill(username);
  const row = adminPage.getByRole('row').filter({ hasText: username });
  await expect(row).toHaveCount(1);
  return row;
}

export const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast').filter({ hasText: text }).first();

/** The Dashboard: Admin > Dashboard with its settings loaded. */
export async function dashboard(adminPage: Page): Promise<void> {
  await adminTab(adminPage, 'Dashboard');
  await expect(adminPage.getByRole('heading', { name: 'Server Settings' })).toBeVisible();
}

/** "Forgot password?" on the sign-in form. */
export async function askForReset(page: Page, email: string): Promise<void> {
  resetRateLimits();
  await page.goto('/');
  await page.getByRole('button', { name: 'Login' }).click();
  await page.locator('.auth-form').getByRole('button', { name: 'Forgot password?' }).click();
  await page.locator('.auth-form').getByLabel('Email').fill(email);
  await page.locator('.auth-form').getByRole('button', { name: 'Send Reset Link' }).click();
  await expect(toast(page, 'If the email exists, a reset link has been sent')).toBeVisible();
}

/** The new-password form a reset link opened. */
export async function setNewPassword(page: Page, password: string): Promise<void> {
  const form = page.locator('.auth-form');
  await form.getByLabel('New Password').fill(password);
  await form.getByLabel('Confirm Password').fill(password);
  resetRateLimits();
  await form.getByRole('button', { name: 'Set New Password' }).click();
}

/** The code step of the sign-in form. */
export async function enterCode(page: Page, code: string): Promise<void> {
  const form = page.locator('.auth-form');
  await form.getByLabel('Verification Code').fill(code);
  resetRateLimits();
  await form.getByRole('button', { name: 'Verify' }).click();
}

/** The app link in the newest mail to `to` whose subject matches: what the person clicks. */
export async function mailed(to: string, subject: RegExp): Promise<string> {
  return firstLink((await mailTo(to, subject)).html);
}

/** How many mails `to` has received. */
export const mailsTo = mailCount;

/** The six digits a person's authenticator app shows for `secret` (`step` time steps later). */
export const authenticatorCode = totp;

/** Player 2 signs in on player 1's Local Co-Op Setup dialog. */
export async function asPlayerTwo(dialog: Locator, who: Account): Promise<void> {
  await dialog.getByText('Log In', { exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Player 2 Username' }).fill(who.username);
  await dialog.getByRole('textbox', { name: 'Player 2 Password' }).fill(who.password);
  resetRateLimits();
  await dialog.getByRole('button', { name: 'Log In', exact: true }).click();
}

/** Rooms > Create Room, filled in; ends in the waiting room. */
export async function createRoom(page: Page, name: string, fill?: () => Promise<void>) {
  await openView(page, 'rooms');
  await page.locator('#create-room-btn').click();
  await page.getByLabel('Room Name').fill(name);
  await fill?.();
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

/** A text file for an upload field. */
export const file = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

/** Background facts, made through the API (and SQL where there is none): what a use case needs
 * but is not about. Never the act under test, and never the check of its outcome. */
export const given = {
  /** An account that already exists (made by an admin, verified). */
  user: (role: Account['role'] = 'user', prefix = 'u'): Promise<Account> =>
    createUser(role, prefix),
  /** Two players who are already friends. */
  friends: async (a: Account, b: Account) => {
    const user = async (x: Account) => ({ ...x, token: await token(x.username) });
    await befriend(await user(a), await user(b));
  },
  /** A player with a rating far above the rest, so the leaderboard's first page lists them. */
  ranked: (who: Account) => {
    const elo = 9000 + Math.floor(Math.random() * 900);
    sql(
      `INSERT INTO user_stats (user_id, total_matches, total_wins, total_kills, total_deaths,
         total_bombs, total_powerups, total_playtime, win_streak, best_win_streak, elo_rating,
         peak_elo, total_xp, level)
       VALUES (${who.id}, 12, 7, 30, 9, 80, 20, 1800, 2, 4, ${elo}, ${elo}, 4000, 7)
       ON DUPLICATE KEY UPDATE elo_rating = VALUES(elo_rating)`,
    );
  },
  /** A map `owner` made in the editor: an open 11x11 arena with two spawns. */
  map: async (owner: Account, name: string, isPublished = false) => {
    const n = 11;
    const spawns = [
      { x: 1, y: 1 },
      { x: n - 2, y: n - 2 },
    ];
    const tiles = Array.from({ length: n }, (_, y) =>
      Array.from({ length: n }, (_, x) => {
        if (x === 0 || y === 0 || x === n - 1 || y === n - 1 || (x % 2 === 0 && y % 2 === 0)) {
          return 'wall';
        }
        return spawns.some((s) => s.x === x && s.y === y) ? 'spawn' : 'empty';
      }),
    );
    await ok('POST', '/maps', await token(owner.username), {
      name,
      description: 'e2e map',
      mapWidth: n,
      mapHeight: n,
      tiles,
      spawnPoints: spawns,
      isPublished,
    });
  },
  /** A published campaign world of two "survive 3 seconds" levels. */
  world: seedWorld,
  /** A server setting as it should stand: puts back what a use case changed. */
  setting: async (key: string, body: Record<string, unknown>) => {
    await ok('PUT', `/admin/settings/${key}`, (await adminSession()).token, body);
  },
  /** A setting as it stands now; call what this returns to put it back. */
  kept: async (key: string): Promise<() => Promise<void>> => {
    const path = `/admin/settings/${key}`;
    const before = await ok('GET', path, (await adminSession()).token);
    return async () => {
      await ok('PUT', path, (await adminSession()).token, before);
    };
  },
};
