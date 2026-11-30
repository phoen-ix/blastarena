import type { Page } from '@playwright/test';

import {
  test,
  expect,
  befriend,
  clickCanvas,
  createRoom,
  createUser,
  expectScene,
  gameOver,
  login,
  newPage,
  openLobby,
  openView,
  PASSWORD,
  seedWorld,
  selfDestruct,
  totp,
  uniq,
  type User,
} from './lib';

/* Every action a player repeats, done twice in a row on the same page by mouse and keyboard,
 * checking that nothing is left over from the first time. The other specs mostly did each once,
 * on a fresh page (test audit 2026-11-22). */

async function settings(page: Page, u: User, password = PASSWORD): Promise<void> {
  await openLobby(page, u, password);
  await openView(page, 'settings');
  await expect(page.getByRole('heading', { name: 'Two-Factor Authentication' })).toBeVisible();
}

test('Create Room: cancelled, then opened again, starts empty', async ({ page }) => {
  const u = await createUser('rcr');
  await openLobby(page, u);
  await openView(page, 'rooms');
  const name = uniq('Gone ');
  for (const _ of [1, 2]) {
    await page.locator('#create-room-btn').click();
    await expect(page.getByLabel('Room Name')).not.toHaveValue(name);
    await page.getByLabel('Room Name').fill(name);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.locator('#room-list')).toBeVisible();
  }
  await expect(page.locator('#room-list')).not.toContainText(name);
});

test('two solo matches in a row: the second starts clean', async ({ page }) => {
  test.setTimeout(240_000);
  const u = await createUser('rsm');
  await openLobby(page, u);
  const name = uniq('Twice ');
  await createRoom(page, { name, bots: '1', difficulty: 'easy' });
  for (const _ of [1, 2]) {
    await page.getByRole('button', { name: 'Start Game' }).click();
    await expect(page.locator('.hud-players')).toContainText(u.username);
    // Nothing of the match before: no death banner, no spectator view.
    await expect(page.locator('.hud-death-banner')).toHaveCount(0);
    await expect(page.locator('#hud-spectator')).toBeHidden();
    await selfDestruct(page);
    await expectScene(page, 'GameOverScene');
    await gameOver.action(page);
    await expect(page.getByRole('heading', { name })).toBeVisible();
  }
});

test('a rematch twice: two players vote into a second match and back again', async ({
  page,
  browser,
  guard,
}) => {
  test.setTimeout(300_000);
  const [host, guest] = [await createUser('rrh'), await createUser('rrg')];
  const pageB = await newPage(browser, guard);
  await openLobby(page, host);
  await openLobby(pageB, guest);
  const name = uniq('Again ');
  await createRoom(page, { name, maxPlayers: '2' });
  await openView(pageB, 'rooms');
  await pageB.locator('.room-card', { hasText: name }).click();
  for (const _ of [1, 2]) {
    await pageB.getByRole('button', { name: 'Ready', exact: true }).click();
    await page.getByRole('button', { name: 'Start Game' }).click();
    for (const p of [page, pageB]) {
      await expect(p.locator('.hud-players')).toContainText(host.username);
      await expect(p.locator('.hud-death-banner')).toHaveCount(0);
    }
    await selfDestruct(page);
    for (const p of [page, pageB]) await expectScene(p, 'GameOverScene');
    await gameOver.action(page);
    await gameOver.action(pageB);
    for (const p of [page, pageB]) await expect(p.getByRole('heading', { name })).toBeVisible();
  }
  await pageB.context().close();
});

test('join, leave and join a room again: listed once', async ({ page, browser, guard }) => {
  const [host, guest] = [await createUser('rjh'), await createUser('rjg')];
  const pageB = await newPage(browser, guard);
  await openLobby(page, host);
  await openLobby(pageB, guest);
  const name = uniq('Door ');
  await createRoom(page, { name, maxPlayers: '4' });
  await openView(pageB, 'rooms');
  const card = pageB.locator('.room-card', { hasText: name });
  const listed = page.locator('#room-player-list > div', { hasText: guest.username });
  for (const _ of [1, 2]) {
    await expect(card).toContainText('1/4');
    await card.click();
    await expect(pageB.getByRole('heading', { name })).toBeVisible();
    await expect(listed).toHaveCount(1);
    await pageB.getByRole('button', { name: '← Back' }).click();
    await expect(listed).toHaveCount(0);
  }
  await pageB.context().close();
});

test('two direct messages in a row: each arrives once', async ({ page, browser, guard }) => {
  const [a, b] = [await createUser('rda'), await createUser('rdb')];
  await befriend(a, b);
  const pageB = await newPage(browser, guard);
  await openLobby(page, a);
  await openLobby(pageB, b);
  await openView(pageB, 'messages');
  await openView(page, 'friends');
  await page
    .locator('.friend-card', { hasText: b.username })
    .getByRole('button', { name: 'Msg' })
    .click();
  const box = page.getByRole('textbox', { name: 'Direct message' });
  const texts = [uniq('one '), uniq('two ')];
  for (const text of texts) {
    await box.fill(text);
    await box.press('Enter');
    await expect(page.locator('.messages-msg-bubble', { hasText: text })).toHaveCount(1);
    await expect(box).toHaveValue('');
  }
  const conv = pageB.locator('.messages-conv-item', { hasText: a.username });
  await expect(conv.locator('.messages-unread-badge')).toHaveText('2');
  await conv.click();
  for (const text of texts) {
    await expect(pageB.locator('.messages-msg-bubble', { hasText: text })).toHaveCount(1);
  }
  await pageB.context().close();
});

test('two lobby and two party chat messages in a row: each arrives once', async ({
  page,
  browser,
  guard,
}) => {
  const [a, b] = [await createUser('rla'), await createUser('rlb')];
  await befriend(a, b);
  const pageB = await newPage(browser, guard);
  await openLobby(page, a);
  await openLobby(pageB, b);

  for (const p of [page, pageB]) await p.locator('.lobby-chat-toggle').click();
  const lobbyBox = page.getByRole('textbox', { name: /lobby chat/i });
  for (const msg of [uniq('lobby one '), uniq('lobby two ')]) {
    await lobbyBox.fill(msg);
    await lobbyBox.press('Enter');
    await expect(pageB.locator('.lobby-chat-msg', { hasText: msg })).toHaveCount(1);
    await expect(lobbyBox).toHaveValue('');
  }

  await openView(page, 'party');
  await page.getByRole('button', { name: 'Create Party' }).click();
  await page.getByRole('button', { name: '+ Invite Friend' }).click();
  await page
    .locator('.party-invite-item', { hasText: b.username })
    .getByRole('button', { name: 'Invite Friend' })
    .click();
  await page.keyboard.press('Escape');
  await pageB.locator('.invite-toast').getByRole('button', { name: 'Accept' }).click();
  await expect(page.locator('.party-member-card')).toHaveCount(2);
  await openView(pageB, 'party');
  await expect(pageB.locator('.party-member-card')).toHaveCount(2);
  const partyBox = page.getByRole('textbox', { name: 'Party chat message' });
  for (const msg of [uniq('party one '), uniq('party two ')]) {
    await partyBox.fill(msg);
    await partyBox.press('Enter');
    await expect(pageB.getByText(msg)).toHaveCount(1);
    await expect(partyBox).toHaveValue('');
  }
  await pageB.context().close();
});

test('the results screen: Play Again, then Next Level', async ({ page }) => {
  test.setTimeout(240_000);
  const { world, first } = await seedWorld();
  const u = await createUser('rnl');
  await openLobby(page, u);
  await openView(page, 'campaign');
  await page.locator('.campaign-world-header', { hasText: world }).click();
  const level = page.locator('.campaign-level-card', { hasText: first });
  await level.click();
  await level.getByRole('button', { name: 'Start', exact: true }).click();
  // Survive 3 s: the results; Play Again (left of three) plays the level again.
  await expect(page.locator('.hud-campaign')).toBeVisible();
  await expectScene(page, 'GameOverScene', 60_000);
  await clickCanvas(page, -160, 40);
  await expect(page.locator('.hud-campaign')).toBeVisible();
  await expectScene(page, 'GameOverScene', 60_000);
  // Next Level (centre) plays the second, the last: its results offer Retry and Campaign only.
  await clickCanvas(page, 0, 40);
  await expect(page.locator('.hud-campaign')).toBeVisible();
  await expectScene(page, 'GameOverScene', 60_000);
  await clickCanvas(page, 100, 40);
  await page.locator('.campaign-world-header', { hasText: world }).click();
  await expect(page.locator('.campaign-world-header', { hasText: world })).toContainText('2/2');
});

test('two-factor on, off and on again: a new secret, no leftovers', async ({ page }) => {
  const u = await createUser('r2f');
  await settings(page, u);
  const secrets: string[] = [];
  for (const _ of [1, 2]) {
    await page.getByRole('button', { name: 'Enable 2FA' }).click();
    const setup = page.getByRole('dialog', { name: 'Set Up Two-Factor Authentication' });
    await expect(setup.getByPlaceholder('000000')).toHaveValue('');
    await expect(setup.locator('#totp-setup-status')).toBeEmpty();
    const secret = (await setup.locator('code').textContent())!.trim();
    expect(secrets).not.toContain(secret);
    secrets.push(secret);
    const backup = (await setup.locator('pre').textContent())!.trim().split('\n')[0]!;
    await setup.getByPlaceholder('000000').fill(totp(secret));
    await setup.getByRole('button', { name: 'Confirm & Enable' }).click();
    await expect(page.getByText('Two-factor authentication is enabled.')).toBeVisible();
    if (secrets.length === 2) break;

    await page.getByRole('button', { name: 'Disable 2FA' }).click();
    const off = page.getByRole('dialog', { name: 'Disable Two-Factor Authentication' });
    await off.getByPlaceholder('Password').fill(PASSWORD);
    await off.getByPlaceholder('Authenticator code or backup code').fill(backup);
    await off.getByRole('button', { name: 'Disable 2FA' }).click();
    await expect(page.getByRole('button', { name: 'Enable 2FA' })).toBeVisible();
  }
});

test('rename twice and change the password twice', async ({ page }) => {
  const u = await createUser('rrn');
  await settings(page, u);
  let name = u.username;
  for (const _ of [1, 2]) {
    name = uniq('ren');
    await page.getByLabel('Username').fill(name);
    await page.getByRole('button', { name: 'Save Username' }).click();
    await expect(page.locator('.sidebar-user-name')).toHaveText(name);
    await expect(page.getByLabel('Username')).toHaveValue(name);
  }

  // Each change signs out every session, this one too, and says why; the second is made after
  // signing in with the first new password.
  const changed = page.locator('.toast', {
    hasText: 'Password changed. Sign in with your new password.',
  });
  let current = PASSWORD;
  for (const next of ['Changed-2026a', 'Changed-2026b']) {
    if (current !== PASSWORD) await settings(page, { ...u, username: name }, current);
    for (const field of ['Current password', 'New password (min 8 characters)']) {
      await expect(page.getByLabel(field)).toHaveValue('');
    }
    await page.getByLabel('Current password').fill(current);
    await page.getByLabel('New password (min 8 characters)').fill(next);
    await page.getByLabel('Confirm new password').fill(next);
    await page.getByRole('button', { name: 'Change Password' }).click();
    await expect(changed).toBeVisible();
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
    await expect(changed).toHaveCount(0);
    current = next;
  }
  await login(name, current);
});

test('the delete-account dialog opened again shows no error from before', async ({ page }) => {
  const u = await createUser('rdl');
  await settings(page, u);
  const dialog = page.getByRole('dialog', { name: 'Delete Account' });
  for (const _ of [1, 2]) {
    await page.getByRole('button', { name: 'Delete Account' }).click();
    await expect(dialog.getByText('Please enter your password.')).toHaveCount(0);
    await expect(dialog.getByLabel('Enter your password to confirm')).toHaveValue('');
    await dialog.getByRole('button', { name: 'Delete My Account' }).click();
    await expect(dialog.getByText('Please enter your password.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  }
});
