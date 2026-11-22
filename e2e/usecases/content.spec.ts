import type { Page } from '@playwright/test';

import {
  THE_ADMIN,
  adminTab,
  browserOf,
  createRoom,
  expect,
  expectScene,
  file,
  gameOver,
  given,
  openView,
  selfDestruct,
  settingsTab,
  test,
  toast,
  uid,
} from './lib';

/* What an admin makes in the Admin tabs, used by players (COVERAGE.c.md, U26-U31): a season, a
 * challenge, a campaign level, an achievement, a cosmetic, a bot AI. The admin builds each in the
 * UI; the player meets it on their own screen and uses it. */

const GLOBAL = { tag: '@global' };

async function profile(page: Page) {
  await page.locator('#sidebar-user-profile').click();
  return page.locator('.profile-page');
}

test(
  "U26 a season the admin starts is the current one on a player's leaderboard, until ended and deleted",
  GLOBAL,
  async ({ browser }) => {
    const person = await given.user();
    const admin = await browserOf(browser, THE_ADMIN);
    await adminTab(admin, 'Seasons');
    const name = `Winter ${uid()}`;
    await admin.getByRole('button', { name: 'Create Season' }).click();
    await admin.getByLabel('Name', { exact: true }).fill(name);
    await admin.getByLabel('Start Date').fill('2026-11-01');
    await admin.getByLabel('End Date').fill('2036-12-31');
    await admin.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(toast(admin, 'Season created')).toBeVisible();
    const row = admin.getByRole('row').filter({ hasText: name });
    await row.getByRole('button', { name: 'Activate' }).click();
    await admin
      .getByRole('dialog', { name: 'Activate Season' })
      .getByRole('button', { name: 'Activate' })
      .click();
    await expect(toast(admin, 'Season activated')).toBeVisible();

    const page = await browserOf(browser, person);
    const seasons = page.locator('#lb-season-select');
    await openView(page, 'leaderboard');
    await expect(seasons.locator('option:checked')).toHaveText(`${name} (Current)`);

    await row.getByRole('button', { name: 'End Season' }).click();
    await admin.getByRole('button', { name: /Soft Reset/ }).click();
    await expect(toast(admin, 'Season ended (soft reset)')).toBeVisible();
    await openView(page, 'friends');
    await openView(page, 'leaderboard');
    await expect(seasons.locator('option', { hasText: name })).toHaveText(name);

    await row.getByRole('button', { name: 'Delete' }).click();
    await admin
      .getByRole('dialog', { name: 'Delete Season' })
      .getByRole('button', { name: 'Delete' })
      .click();
    await expect(toast(admin, 'Season deleted')).toBeVisible();
    await openView(page, 'friends');
    await openView(page, 'leaderboard');
    await expect(page.locator('#lb-table-container table')).toBeVisible();
    await expect(seasons.locator('option', { hasText: name })).toHaveCount(0);
  },
);

test(
  "U27 a challenge the admin puts on a player's map is the one another player plays, until deactivated",
  GLOBAL,
  async ({ browser }) => {
    const [maker, player] = [await given.user(), await given.user()];
    const mapName = `Cup map ${uid()}`;
    await given.map(maker, mapName, true);
    const admin = await browserOf(browser, THE_ADMIN);
    await adminTab(admin, 'Challenges');
    await admin.getByRole('button', { name: 'Create Challenge' }).first().click();
    const title = `Weekend Cup ${uid()}`;
    await admin.getByLabel('Title').fill(title);
    await admin.getByLabel('Description').fill('Most wins takes it.');
    const map = admin.getByLabel('Map', { exact: true });
    await map.selectOption(
      (await map.locator('option', { hasText: mapName }).getAttribute('value'))!,
    );
    await admin.getByLabel('Game Mode').selectOption('ffa');
    await admin
      .locator('#challenge-create-form')
      .getByRole('button', { name: 'Create Challenge' })
      .click();
    await expect(toast(admin, 'Challenge created')).toBeVisible();
    const row = admin.getByRole('row').filter({ hasText: title });
    await row.getByRole('button', { name: 'Activate' }).click();
    await expect(toast(admin, 'Challenge activated')).toBeVisible();

    const page = await browserOf(browser, player);
    await openView(page, 'challenge');
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(page.getByText(mapName)).toBeVisible();
    await expect(page.getByText(maker.username)).toBeVisible();
    await page.getByRole('button', { name: 'Play Challenge' }).click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(page.locator('#room-player-list')).toContainText(player.username);

    await row.getByRole('button', { name: 'Deactivate' }).click();
    await expect(toast(admin, 'Challenge deactivated')).toBeVisible();
    await page.getByRole('button', { name: '← Back' }).click();
    await openView(page, 'challenge');
    await expect(page.getByText('No active challenge right now. Check back soon!')).toBeVisible();
  },
);

test('U28 a campaign level the admin builds and publishes is one a player plays to the end', async ({
  browser,
}) => {
  const person = await given.user();
  const admin = await browserOf(browser, THE_ADMIN);
  await adminTab(admin, 'Campaign');
  const worldName = `Frost Hollow ${uid()}`;
  await admin.getByRole('button', { name: 'Create World' }).click();
  const create = admin.getByRole('dialog', { name: 'Create World' });
  await create.getByLabel('Name *').fill(worldName);
  await create.getByRole('button', { name: 'Create' }).click();
  await expect(toast(admin, 'World created')).toBeVisible();
  const world = admin.locator('.camp-world-row').filter({ hasText: worldName });
  await world.click();
  const levels = admin.locator(
    `.camp-levels-container[data-world-id="${await world.getAttribute('data-world-id')}"]`,
  );
  await levels.getByRole('button', { name: 'Add Level' }).click();
  await expect(toast(admin, 'Level created')).toBeVisible();

  // The editor: a survive-three-seconds level on the default map.
  const editor = admin.locator('#level-editor-ui');
  const levelName = `Thin Ice ${uid()}`;
  await editor.getByLabel('Name', { exact: true }).fill(levelName);
  await editor.getByLabel('Time Limit (seconds, 0=none)').fill('3');
  await editor.getByLabel('Win Condition').selectOption('survive_time');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(admin.getByText('Level saved!')).toBeVisible();
  await editor.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(
    admin.locator('#admin-tab-bar').getByRole('button', { name: 'Campaign' }),
  ).toHaveClass(/active/);
  await world.click();
  await levels
    .getByRole('row')
    .filter({ hasText: levelName })
    .getByRole('button', { name: 'Publish' })
    .click();
  await expect(toast(admin, 'Level published')).toBeVisible();
  await world.getByRole('button', { name: 'Publish' }).click();
  await expect(toast(admin, 'World published')).toBeVisible();

  const page = await browserOf(browser, person);
  await openView(page, 'campaign');
  const header = page.locator('.campaign-world-header', { hasText: worldName });
  await header.click();
  const level = page.locator('.campaign-level-card', { hasText: levelName });
  await level.click();
  await level.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('.hud-campaign')).toBeVisible();
  await expectScene(page, 'GameOverScene', 60_000);
  await gameOver.back(page);
  await expect(header).toContainText('1/1');
});

test('U29 an achievement the admin creates is one a player earns by playing; deleted, it is gone from their profile', async ({
  browser,
}) => {
  const person = await given.user();
  const admin = await browserOf(browser, THE_ADMIN);
  await adminTab(admin, 'Achievements');
  await admin.getByRole('button', { name: 'Create Achievement' }).click();
  const dialog = admin.getByRole('dialog');
  const name = `First Steps ${uid()}`;
  await dialog.getByLabel('Name *').fill(name);
  await dialog.getByLabel('Description *').fill('Finish one match');
  await dialog.getByLabel('Condition Type *').selectOption('cumulative');
  await dialog.getByLabel('Stat').selectOption('total_matches');
  await dialog.getByLabel('Threshold').fill('1');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(toast(admin, 'Achievement created')).toBeVisible();

  const page = await browserOf(browser, person);
  await profile(page);
  await expect(page.locator('.profile-page-progress-name', { hasText: name })).toBeVisible();
  await createRoom(page, `Solo ${uid()}`, async () => {
    await page.getByLabel('Bot Count').selectOption('1');
    await page.getByLabel('Bot Difficulty').selectOption('easy');
  });
  await page.getByRole('button', { name: 'Start Game' }).click();
  await selfDestruct(page);
  await expectScene(page, 'GameOverScene');
  await gameOver.back(page);
  await profile(page);
  await expect(page.locator('.profile-page-achievement-name', { hasText: name })).toBeVisible();

  const row = admin.getByRole('row').filter({ hasText: name });
  await row.getByRole('button', { name: 'Delete' }).click();
  const confirm = admin.getByRole('dialog').filter({ hasText: name });
  await confirm.getByRole('textbox').fill(name);
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect(toast(admin, 'Achievement deleted')).toBeVisible();
  await openView(page, 'rooms');
  await profile(page);
  await expect(page.locator('.profile-page')).toContainText('Statistics');
  await expect(page.getByText(name)).toHaveCount(0);
});

/** Admin > Achievements > Cosmetics: a free colour (unlock type "default"). */
async function freeColour(admin: Page, name: string): Promise<void> {
  await adminTab(admin, 'Achievements');
  await admin.getByRole('button', { name: 'Cosmetics' }).click();
  await admin.getByRole('button', { name: 'Create Cosmetic' }).click();
  const dialog = admin.getByRole('dialog');
  await dialog.getByLabel('Name *').fill(name);
  await dialog.getByLabel('Type *').selectOption('color');
  await dialog.getByLabel('Unlock Type').selectOption('default');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(toast(admin, 'Cosmetic created')).toBeVisible();
}

test('U30 a free cosmetic the admin creates is one a new player equips', async ({ browser }) => {
  const admin = await browserOf(browser, THE_ADMIN);
  const name = `Glacier Blue ${uid()}`;
  await freeColour(admin, name);

  const person = await given.user();
  const page = await browserOf(browser, person);
  await settingsTab(page, 'cosmetics');
  const item = page.locator('.cosmetic-item', { hasText: name });
  await item.click();
  await expect(toast(page, 'Cosmetic updated')).toBeVisible();
  await expect(item).toHaveClass(/equipped/);
  await expect(await profile(page)).toContainText('Equipped Cosmetics');
});

// Owner decision: a "default" cosmetic is granted to each account when it is made
// (unlockDefaultCosmetics in services/admin.ts and services/auth.ts), so one the admin creates
// later stays locked for every player who already exists. Should a new free cosmetic reach the
// existing players too (granted on create, or "default" read as owned)?
test.fixme('U30 a free cosmetic the admin creates is one an existing player equips too', async ({
  browser,
}) => {
  const person = await given.user();
  const admin = await browserOf(browser, THE_ADMIN);
  const name = `Ember Gold ${uid()}`;
  await freeColour(admin, name);
  const page = await browserOf(browser, person);
  await settingsTab(page, 'cosmetics');
  const item = page.locator('.cosmetic-item', { hasText: name });
  await item.click();
  await expect(item).toHaveClass(/equipped/);
});

const IDLE_BOT = `import { PlayerInput } from '@blast-arena/shared';

export class IdleBot {
  private seq = 0;
  constructor(_difficulty: 'easy' | 'normal' | 'hard' = 'normal') {}
  generateInput(player: { alive: boolean }, state: { tick: number }): PlayerInput | null {
    if (!player.alive) return null;
    return { seq: ++this.seq, direction: null, action: null, tick: state.tick };
  }
}
`;

test('U31 a bot AI the admin uploads is one a player picks for a room; deactivated, it is offered no more', async ({
  browser,
}) => {
  const person = await given.user();
  const admin = await browserOf(browser, THE_ADMIN);
  await adminTab(admin, 'AI');
  await admin.getByRole('button', { name: 'Upload New AI' }).click();
  const upload = admin.getByRole('dialog', { name: 'Upload New Bot AI' });
  const name = `Statue ${uid()}`;
  await upload.getByLabel('Name *').fill(name);
  await upload.getByLabel('TypeScript File (.ts) *').setInputFiles(file('IdleBot.ts', IDLE_BOT));
  await upload.getByRole('button', { name: 'Upload & Compile' }).click();
  await expect(toast(admin, 'AI uploaded and compiled successfully')).toBeVisible();

  const page = await browserOf(browser, person);
  const ai = page.getByLabel('Bot AI');
  await createRoom(page, `Bots ${uid()}`, async () => {
    await page.getByLabel('Bot Count').selectOption('1');
    await ai.selectOption({ label: name });
  });
  await expect(page.locator('#room-player-list')).toContainText('BOT');
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page.locator('#room-list')).toBeVisible();

  const row = admin.getByRole('row').filter({ hasText: name });
  await row.getByRole('button', { name: 'Deactivate', exact: true }).click();
  await expect(toast(admin, 'AI deactivated')).toBeVisible();
  await page.locator('#create-room-btn').click();
  await page.getByLabel('Bot Count').selectOption('1');
  await expect(page.getByRole('option', { name })).toHaveCount(0);
});
