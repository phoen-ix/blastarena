import type { Page } from '@playwright/test';

import {
  THE_ADMIN,
  adminTab,
  asPlayerTwo,
  browserOf,
  countdownOver,
  createRoom,
  expect,
  expectScene,
  given,
  openView,
  settingsTab,
  test,
  toast,
  uid,
} from './lib';

/* Players and staff, each in their own browser (COVERAGE.c.md, U9-U15): player 2 signing in on
 * player 1's screen, staff acting on a player's room, a block, the privacy switches, a map one
 * player publishes for the others, a friend request sent from a profile. */

const card = (page: Page, name: string) => page.locator('.friend-card', { hasText: name });

/** Friends > search: the results replace the list. */
async function search(page: Page, name: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Search by username...' });
  await box.fill(name);
  await box.press('Enter');
}

async function friendsTab(page: Page, tab: 'friends' | 'requests' | 'blocked') {
  await page.locator(`.tab-item[data-tab="${tab}"]`).click();
  await expect(page.locator(`.tab-item[data-tab="${tab}"]`)).toHaveClass(/active/);
}

/** Settings > Privacy: flip one switch and see it saved (the status clears itself after 2 s). */
async function privacy(page: Page, name: RegExp): Promise<void> {
  const status = page.locator('#privacy-status');
  await expect(status).toBeEmpty();
  await page.getByRole('checkbox', { name }).click();
  await expect(status).toContainText('Saved!');
}

const lbLink = (page: Page, name: string) =>
  page.locator('#lb-table-container').getByRole('link', { name });

test("U9 player 2 signs in on player 1's local co-op screen, and the level they finish there counts for them", async ({
  browser,
}) => {
  const [one, two] = [await given.user(), await given.user()];
  const { world, first } = await given.world();
  const page = await browserOf(browser, one);
  await openView(page, 'campaign');
  await page.locator('.campaign-world-header', { hasText: world }).click();
  const level = page.locator('.campaign-level-card', { hasText: first });
  await level.click();
  await level.getByRole('button', { name: 'Local Co-op', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Local Co-Op Setup' });
  await asPlayerTwo(dialog, two);
  await expect(dialog).toContainText(`Logged in as ${two.username}`);
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('.hud-campaign')).toBeVisible();
  // Both survive the three seconds: the level is done.
  await expectScene(page, 'GameOverScene', 60_000);

  // At home, player 2 finds that level done in their own campaign.
  const theirs = await browserOf(browser, two);
  await openView(theirs, 'campaign');
  await expect(theirs.locator('.campaign-world-header', { hasText: world })).toContainText('1/2');
});

test('U10 a player a moderator kicks is told why; a room the admin closes sends its host back to the list', async ({
  browser,
}) => {
  const [host, guest, mod] = [
    await given.user(),
    await given.user(),
    await given.user('moderator', 'm'),
  ];
  const hostPage = await browserOf(browser, host);
  const name = `Kick ${uid()}`;
  await createRoom(hostPage, name);
  const guestPage = await browserOf(browser, guest);
  await openView(guestPage, 'rooms');
  await guestPage.locator('.room-card', { hasText: name }).click();
  await expect(guestPage.getByRole('heading', { name })).toBeVisible();

  const modPage = await browserOf(browser, mod);
  await adminTab(modPage, 'Rooms');
  const row = modPage.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText(guest.username);
  await expect(row.getByRole('button', { name: 'Close' })).toHaveCount(0);
  await row.getByRole('button', { name: `Kick ${guest.username}` }).click();
  const kick = modPage.getByRole('dialog', { name: new RegExp(`^Kick ${guest.username} from`) });
  await kick.getByLabel('Reason (optional)').fill('Spamming the room');
  await kick.getByRole('button', { name: 'Kick' }).click();
  await expect(toast(guestPage, 'Spamming the room')).toBeVisible();
  await expect(guestPage.locator('#room-list')).toBeVisible();
  await expect(hostPage.locator('#room-player-list')).not.toContainText(guest.username);

  const admin = await browserOf(browser, THE_ADMIN);
  await adminTab(admin, 'Rooms');
  await admin
    .getByRole('row')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Close' })
    .click();
  await admin
    .getByRole('dialog', { name: 'Close Room' })
    .getByRole('button', { name: 'Close Room' })
    .click();
  await expect(toast(hostPage, 'Room closed by admin')).toBeVisible();
  await expect(hostPage.locator('#room-list')).toBeVisible();
  await expect(guestPage.locator('.room-card', { hasText: name })).toHaveCount(0);
});

test('U11 a blocked friend loses the friendship and cannot find the blocker, until unblocked', async ({
  browser,
}) => {
  const [blocker, blocked] = [await given.user(), await given.user()];
  await given.friends(blocker, blocked);
  const page = await browserOf(browser, blocker);
  await openView(page, 'friends');
  const theirs = await browserOf(browser, blocked);
  await openView(theirs, 'friends');
  await expect(card(theirs, blocker.username)).toBeVisible();

  await card(page, blocked.username).getByRole('button', { name: 'Block' }).click();
  await page.getByRole('dialog', { name: 'Block user' }).locator('#friend-block-confirm').click();
  await expect(toast(page, `${blocked.username} has been blocked`)).toBeVisible();

  // On the blocked player's screen the friend is gone, live, and not found again.
  const none = theirs.getByText('No friends yet — add someone!');
  await expect(none).toBeVisible();
  await search(theirs, blocker.username);
  await expect(none).toHaveCount(0);
  await expect(card(theirs, blocker.username)).toHaveCount(0);

  await friendsTab(page, 'blocked');
  await card(page, blocked.username).getByRole('button', { name: 'Unblock' }).click();
  await expect(page.getByText('No blocked users')).toBeVisible();
  await search(theirs, blocker.username);
  await card(theirs, blocker.username).getByRole('button', { name: 'Add Friend' }).click();
  await expect(toast(theirs, `Friend request sent to ${blocker.username}`)).toBeVisible();
  await expect(toast(page, `${blocked.username} sent you a friend request`)).toBeVisible();
});

test('U12 a profile its owner makes private closes for another player and leaves the leaderboard, until public again', async ({
  browser,
}) => {
  const [viewer, shy] = [await given.user(), await given.user()];
  given.ranked(shy);
  const page = await browserOf(browser, viewer);
  await openView(page, 'leaderboard');
  await expect(lbLink(page, shy.username)).toBeVisible();

  const theirs = await browserOf(browser, shy);
  await settingsTab(theirs, 'privacy');
  await privacy(theirs, /Public Profile/);
  await lbLink(page, shy.username).click();
  await expect(page.getByText('Profile is private or does not exist.')).toBeVisible();
  await openView(page, 'leaderboard');
  await expect(page.locator('#lb-table-container table')).toBeVisible();
  await expect(lbLink(page, shy.username)).toHaveCount(0);

  await privacy(theirs, /Public Profile/);
  await openView(page, 'friends');
  await openView(page, 'leaderboard');
  await lbLink(page, shy.username).click();
  await expect(page.locator('.profile-page')).toContainText(shy.username);
});

test('U13 friend requests switched off are refused for the asker, and arrive once switched on', async ({
  browser,
}) => {
  const [asker, shy] = [await given.user(), await given.user()];
  const theirs = await browserOf(browser, shy);
  await settingsTab(theirs, 'privacy');
  await privacy(theirs, /Accept Friend Requests/);

  const page = await browserOf(browser, asker);
  await openView(page, 'friends');
  await search(page, shy.username);
  const add = card(page, shy.username).getByRole('button', { name: 'Add Friend' });
  await add.click();
  await expect(toast(page, 'This user is not accepting friend requests')).toBeVisible();

  await privacy(theirs, /Accept Friend Requests/);
  await add.click();
  await expect(toast(page, `Friend request sent to ${shy.username}`)).toBeVisible();
  // Out of the Settings, the request waits on the Friends view.
  await openView(theirs, 'friends');
  await expect(theirs.locator('.tab-item[data-tab="requests"] .badge')).toHaveText('1');
  await friendsTab(theirs, 'requests');
  await expect(card(theirs, asker.username).getByRole('button', { name: 'Accept' })).toBeVisible();
});

// Owner decision 2026-11-27: a request is announced wherever the player is in the lobby, as
// party and room invites are: a toast and a count on the Friends entry until they open Friends.
// In a match only the count, waiting for them back in the lobby.
test('U13 a friend request is announced anywhere in the lobby, and in a match only counted on Friends', async ({
  browser,
}) => {
  const [asker, them] = [await given.user(), await given.user()];
  const theirs = await browserOf(browser, them);
  await openView(theirs, 'rooms');
  const page = await browserOf(browser, asker);
  await openView(page, 'friends');
  const ask = async () => {
    await search(page, them.username);
    await card(page, them.username).getByRole('button', { name: 'Add Friend' }).click();
    await expect(toast(page, `Friend request sent to ${them.username}`)).toBeVisible();
  };
  const announced = toast(theirs, `${asker.username} sent you a friend request`);
  const badge = theirs.locator('#nav-friends .nav-badge');
  await ask();
  await expect(announced).toBeVisible();
  await expect(badge).toHaveText('1');
  await openView(theirs, 'friends');
  await expect(badge).toBeHidden();
  await friendsTab(theirs, 'requests');
  await card(theirs, asker.username).getByRole('button', { name: 'Decline' }).click();
  await expect(card(theirs, asker.username)).toHaveCount(0);

  // Asked again while they play a match: no toast over the game, the count waits in the lobby.
  // A deathmatch runs until they leave it. A last-survivor match against one easy bot was often
  // decided within seconds (the bot caught in its own first bomb: 9 of 40 runs), so the request
  // came after the match, and the clock could go with the HUD before it ticked.
  await createRoom(theirs, `Solo ${uid()}`, async () => {
    await theirs.getByLabel('Game Mode').selectOption('deathmatch');
    await theirs.getByLabel('Bot Count').selectOption('1');
    await theirs.getByLabel('Bot Difficulty').selectOption('easy');
  });
  await theirs.getByRole('button', { name: 'Start Game' }).click();
  await countdownOver(theirs);
  await ask();
  // A tick sent after the request has reached their screen, so a toast would be up by now.
  const clock = theirs.locator('#hud-timer');
  await expect(clock).not.toHaveText((await clock.textContent())!);
  await expect(announced).toHaveCount(0);
  await theirs.keyboard.press('Escape');
  await theirs.getByRole('button', { name: 'Leave Game' }).click();
  await expect(badge).toHaveText('1');
  await openView(theirs, 'friends');
  await expect(badge).toBeHidden();
  await friendsTab(theirs, 'requests');
  await expect(card(theirs, asker.username).getByRole('button', { name: 'Accept' })).toBeVisible();
});

test('U14 a map its maker publishes is one another player opens a room on; deleted, it is offered no more', async ({
  browser,
}) => {
  const [maker, player] = [await given.user(), await given.user()];
  const mapName = `Arena ${uid()}`;
  await given.map(maker, mapName);
  const makers = await browserOf(browser, maker);
  await openView(makers, 'maps');
  const row = makers.locator('.view-root tr', { hasText: mapName });
  await row.getByRole('button', { name: 'Publish' }).click();
  await expect(toast(makers, 'Map published!')).toBeVisible();

  const page = await browserOf(browser, player);
  const mapSelect = page.getByLabel('Map', { exact: true });
  const option = mapSelect.locator('option', { hasText: mapName });
  await createRoom(page, `On ${uid()}`, async () => {
    await mapSelect.selectOption((await option.getAttribute('value'))!);
    await expect(page.locator('#cr-map-preview')).toBeVisible();
  });
  await expect(page.getByText(mapName)).toBeVisible();

  await row.getByRole('button', { name: 'Delete' }).click();
  await makers
    .getByRole('dialog', { name: 'Delete' })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect(toast(makers, 'Map deleted')).toBeVisible();
  await page.getByRole('button', { name: '← Back' }).click();
  await page.locator('#create-room-btn').click();
  await expect(page.getByLabel('Room Name')).toBeVisible();
  await expect(option).toHaveCount(0);
});

test("U15 a friend request sent from a player's profile reaches them, and accepted, they are friends", async ({
  browser,
}) => {
  const [me, them] = [await given.user(), await given.user()];
  given.ranked(them);
  const theirs = await browserOf(browser, them);
  await openView(theirs, 'friends');

  const page = await browserOf(browser, me);
  await openView(page, 'leaderboard');
  await lbLink(page, them.username).click();
  await expect(page.locator('.profile-page')).toContainText(them.username);
  await page.getByRole('button', { name: 'Add Friend' }).click();
  await expect(toast(page, `Friend request sent to ${them.username}`)).toBeVisible();

  await expect(toast(theirs, `${me.username} sent you a friend request`)).toBeVisible();
  await friendsTab(theirs, 'requests');
  await card(theirs, me.username).getByRole('button', { name: 'Accept' }).click();
  await expect(toast(theirs, 'Friend request accepted')).toBeVisible();
  await openView(page, 'friends');
  await expect(card(page, them.username)).toBeVisible();
});
