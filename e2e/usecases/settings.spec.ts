import type { Page } from '@playwright/test';

import {
  THE_ADMIN,
  adminTab,
  browserOf,
  countdownOver,
  createRoom,
  dashboard,
  expect,
  expectScene,
  gameOver,
  given,
  openView,
  selfDestruct,
  settingsTab,
  signedOut,
  test,
  toast,
  tryToSignIn,
  uid,
} from './lib';

/* Server settings, from the admin's Dashboard to the players they apply to (COVERAGE.c.md,
 * U16-U25). The admin changes each setting in the UI and the outcome is read in a player's
 * browser; `given.setting` only puts the server back afterwards. All change server-wide state,
 * so all are @global (scripts/e2e.sh runs them alone, after the rest). */

const GLOBAL = { tag: '@global' };

/** A solo match against an easy bot, lost on purpose, back in the lobby. */
async function playAndLose(page: Page): Promise<void> {
  await createRoom(page, `Solo ${uid()}`, async () => {
    await page.getByLabel('Bot Count').selectOption('1');
    await page.getByLabel('Bot Difficulty').selectOption('easy');
  });
  await page.getByRole('button', { name: 'Start Game' }).click();
  await selfDestruct(page);
  await expectScene(page, 'GameOverScene');
  await gameOver.back(page);
  await expect(page.locator('#nav-rooms')).toBeVisible();
}

/** The player's own profile. */
async function profile(page: Page) {
  await page.locator('#sidebar-user-profile').click();
  return page.locator('.profile-page');
}

/** Rooms > Create Room, the form loaded. */
async function roomForm(page: Page): Promise<void> {
  await openView(page, 'rooms');
  await page.locator('#create-room-btn').click();
  await expect(page.getByLabel('Room Name')).toBeVisible();
}

test(
  'U16 registration the admin switches off is gone for a visitor, and back when switched on',
  GLOBAL,
  async ({ browser }) => {
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const visitor = await browserOf(browser);
    try {
      await admin.getByLabel('User Registration').uncheck();
      await expect(toast(admin, 'User registration disabled')).toBeVisible();
      await visitor.goto('/');
      await expect(signedOut(visitor)).toBeVisible();
      await expect(visitor.getByRole('button', { name: 'Register' })).toHaveCount(0);
      await visitor.getByRole('button', { name: 'Play as Guest' }).click();
      const bar = visitor.locator('.hud-auth-bar');
      await expect(bar.getByRole('button', { name: 'Login' })).toBeVisible();
      await expect(bar.getByRole('button', { name: 'Register' })).toHaveCount(0);

      await admin.getByLabel('User Registration').check();
      await expect(toast(admin, 'User registration enabled')).toBeVisible();
      await visitor.goto('/');
      await visitor.getByRole('button', { name: 'Register' }).click();
      await expect(
        visitor.locator('.auth-form').getByRole('heading', { name: /CREATE/ }),
      ).toBeVisible();
    } finally {
      await given.setting('registration_enabled', { enabled: true });
    }
  },
);

test(
  'U17 chat modes: lobby chat for staff, direct messages off, party chat for admins only',
  GLOBAL,
  async ({ browser }) => {
    const [mod, player, friend] = [
      await given.user('moderator', 'm'),
      await given.user(),
      await given.user(),
    ];
    await given.friends(player, friend);
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const page = await browserOf(browser, player);
    const modPage = await browserOf(browser, mod);
    try {
      // Lobby chat for staff: the player reads what the moderator writes, and cannot write.
      await admin.getByRole('combobox', { name: 'Lobby Chat' }).selectOption('staff');
      await expect(toast(admin, 'Lobby chat set to: Staff Only')).toBeVisible();
      for (const p of [page, modPage]) await p.locator('.lobby-chat-toggle').click();
      const line = `Server restart at noon ${uid()}`;
      const modBox = modPage.getByRole('textbox', { name: /lobby chat/i });
      await modBox.fill(line);
      await modBox.press('Enter');
      await expect(page.locator('.lobby-chat-msg', { hasText: line })).toContainText(mod.username);
      await expect(page.getByRole('textbox', { name: /lobby chat/i })).toHaveCount(0);

      // Direct messages off: the conversation says so and takes nothing; on again, it sends.
      await openView(page, 'friends');
      await page
        .locator('.friend-card', { hasText: friend.username })
        .getByRole('button', { name: 'Msg' })
        .click();
      const dm = page.getByRole('textbox', { name: 'Direct message' });
      await expect(dm).toBeVisible();
      await admin.getByRole('combobox', { name: 'Direct Messages' }).selectOption('disabled');
      await expect(toast(admin, 'Direct messages set to: Disabled')).toBeVisible();
      await expect(page.getByText('Direct messages are currently disabled')).toBeVisible();
      await expect(dm).toHaveCount(0);
      await admin.getByRole('combobox', { name: 'Direct Messages' }).selectOption('everyone');
      await expect(toast(admin, 'Direct messages set to: Everyone')).toBeVisible();
      const text = `still there? ${uid()}`;
      await dm.fill(text);
      await dm.press('Enter');
      const theirs = await browserOf(browser, friend);
      await openView(theirs, 'messages');
      await expect(
        theirs.locator('.messages-conv-item', { hasText: player.username }),
      ).toContainText(text);

      // Party chat for admins only: the player's party loses its chat box, and gets it back.
      await openView(page, 'party');
      await page.getByRole('button', { name: 'Create Party' }).click();
      const partyBox = page.getByRole('textbox', { name: 'Party chat message' });
      await expect(partyBox).toBeVisible();
      await admin.getByRole('combobox', { name: 'Party Chat' }).selectOption('admin_only');
      await expect(toast(admin, 'Party chat set to: Admin Only')).toBeVisible();
      await expect(partyBox).toHaveCount(0);
      await admin.getByRole('combobox', { name: 'Party Chat' }).selectOption('everyone');
      await expect(toast(admin, 'Party chat set to: Everyone')).toBeVisible();
      await expect(partyBox).toBeVisible();
    } finally {
      for (const key of ['lobby_chat_mode', 'dm_mode', 'party_chat_mode']) {
        await given.setting(key, { mode: 'everyone' });
      }
    }
  },
);

test(
  'U18 in a match: emotes for staff only, the spectator chat for staff read by every dead player, no game master',
  GLOBAL,
  async ({ browser }) => {
    test.setTimeout(420_000);
    const [mod, host, idleA, idleB] = [
      await given.user('moderator', 'm'),
      await given.user(),
      await given.user(),
      await given.user(),
    ];
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    try {
      await admin.getByRole('combobox', { name: 'In-Game Emotes' }).selectOption('staff');
      await expect(toast(admin, 'In-game emotes set to: Staff Only')).toBeVisible();
      await admin.getByRole('combobox', { name: 'Spectator Chat' }).selectOption('staff');
      await expect(toast(admin, 'Spectator chat set to: Staff Only')).toBeVisible();
      await admin.getByLabel('Spectator Game Master (global)').uncheck();
      await expect(toast(admin, 'Spectator Game Master disabled')).toBeVisible();
      await admin.context().close();

      // Four players; two idle at their spawns so the match goes on after the other two are out.
      const page = await browserOf(browser, host);
      const name = `Arena ${uid()}`;
      await createRoom(page, name, async () => {
        await page.getByLabel('Max Players').selectOption('4');
        await page.getByLabel('Match Time').selectOption('120');
        await page.getByRole('checkbox', { name: /Spectator/i }).check();
      });
      const others: Page[] = [];
      for (const who of [mod, idleA, idleB]) {
        const p = await browserOf(browser, who);
        await openView(p, 'rooms');
        await p.locator('.room-card', { hasText: name }).click();
        await p.getByRole('button', { name: 'Ready', exact: true }).click();
        others.push(p);
      }
      const modPage = others[0]!;
      await page.getByRole('button', { name: 'Start Game' }).click();
      for (const p of [page, modPage]) await countdownOver(p);

      // The emote wheel opens for the moderator and not for the player.
      await modPage.keyboard.press('Backquote');
      await expect(modPage.locator('.emote-wheel-overlay')).toBeVisible();
      await modPage.keyboard.press('Backquote');
      await expect(modPage.locator('.emote-wheel-overlay')).toHaveCount(0);
      await page.keyboard.press('Backquote');
      await expect(page.locator('.emote-wheel-overlay')).toHaveCount(0);

      // Both out: the moderator writes in the spectator chat; the player reads it and cannot write.
      await selfDestruct(page);
      await expect(page.locator('#hud-spectator')).toBeVisible();
      const chat = page.getByRole('button', { name: 'Spectator Chat' });
      await expect(chat).toBeVisible();
      await selfDestruct(modPage);
      await modPage.getByRole('button', { name: 'Spectator Chat' }).click();
      const said = `gg ${uid()}`;
      await modPage.getByPlaceholder('Type a message...').fill(said);
      await modPage.getByPlaceholder('Type a message...').press('Enter');
      await chat.click();
      await expect(page.locator('#spec-chat-messages')).toContainText(said);
      await expect(page.getByPlaceholder('Type a message...')).toHaveCount(0);
      // The room offered the game master; the admin's switch wins: no action bar for the dead.
      for (const p of [page, modPage]) {
        await expect(p.locator('#spectator-action-bar')).toHaveCount(0);
      }
    } finally {
      await given.setting('emote_mode', { mode: 'everyone' });
      await given.setting('spectator_chat_mode', { mode: 'everyone' });
      await given.setting('spectator_actions_enabled', { enabled: true });
    }
  },
);

test(
  "U19 the admin's default art style is the one a player who never picked one gets; a player's own pick stays",
  GLOBAL,
  async ({ browser }) => {
    const person = await given.user();
    const page = await browserOf(browser, person);
    const style = (id: string) => page.locator(`.art-style-card[data-art-style="${id}"]`);
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const pick = admin.getByRole('combobox', { name: 'Default Art Style' });
    try {
      await pick.selectOption('neon');
      await expect(toast(admin, 'Default art style set to Neon Arena')).toBeVisible();
      await settingsTab(page, 'preferences');
      await expect(style('neon')).toHaveAttribute('aria-pressed', 'true');

      await style('pixel').click();
      await expect(style('pixel')).toHaveAttribute('aria-pressed', 'true');
      await pick.selectOption('toy');
      await expect(toast(admin, 'Default art style set to Toy Diorama')).toBeVisible();
      await settingsTab(page, 'account');
      await settingsTab(page, 'preferences');
      await expect(style('pixel')).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await given.setting('default_art_style', { style: 'classic' });
    }
  },
);

test(
  'U20 an XP multiplier of 0 earns a player no XP for a match; back at 1, the next one does',
  GLOBAL,
  async ({ browser }) => {
    test.setTimeout(360_000);
    const person = await given.user();
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const xp = admin.getByRole('spinbutton', { name: 'XP Multiplier' });
    const save = xp.locator('xpath=following-sibling::button[1]');
    const page = await browserOf(browser, person);
    const matches = (n: string) =>
      page.locator('.profile-page-stat').filter({ hasText: 'Matches' }).filter({ hasText: n });
    try {
      await xp.fill('0');
      await save.click();
      await expect(toast(admin, 'XP multiplier set to 0')).toBeVisible();
      await playAndLose(page);
      await expect(await profile(page)).toContainText('XP: 0/100');
      await expect(matches('1')).toHaveCount(1);

      await xp.fill('1');
      await save.click();
      await expect(toast(admin, 'XP multiplier set to 1')).toBeVisible();
      await playAndLose(page);
      const mine = await profile(page);
      await expect(matches('2')).toHaveCount(1);
      await expect(mine).not.toContainText('XP: 0/100');
    } finally {
      await given.setting('xp_multiplier', { multiplier: 1 });
    }
  },
);

test(
  'U21 match recordings switched off: a player can no longer record a room; on again, they can',
  GLOBAL,
  async ({ browser }) => {
    const person = await given.user();
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const page = await browserOf(browser, person);
    const record = page.getByRole('checkbox', { name: 'Record Game' });
    try {
      await roomForm(page);
      await expect(record).toBeChecked();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await admin.getByLabel('Match Recordings').uncheck();
      await expect(toast(admin, 'Match recordings disabled')).toBeVisible();
      await roomForm(page);
      await expect(record).toHaveCount(0);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();

      await admin.getByLabel('Match Recordings').check();
      await expect(toast(admin, 'Match recordings enabled')).toBeVisible();
      await roomForm(page);
      await expect(record).toBeChecked();
    } finally {
      await given.setting('recordings_enabled', { enabled: true });
    }
  },
);

test(
  "U22 game creation defaults are what a player's Create Room form starts with, until reset",
  GLOBAL,
  async ({ browser }) => {
    const person = await given.user();
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const section = admin.getByRole('button', { name: 'Game Creation Defaults' });
    const body = admin.locator('#gd-body');
    const page = await browserOf(browser, person);
    try {
      await section.click();
      await body.getByRole('combobox', { name: 'Game Mode', exact: true }).selectOption('teams');
      await body.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(toast(admin, 'Game defaults saved')).toBeVisible();
      await roomForm(page);
      await expect(page.getByLabel('Game Mode')).toHaveValue('teams');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();

      await section.click();
      await body.getByRole('button', { name: 'Reset to Defaults' }).click();
      await expect(toast(admin, 'Game defaults reset')).toBeVisible();
      await roomForm(page);
      await expect(page.getByLabel('Game Mode')).toHaveValue('ffa');
    } finally {
      await given.setting('game_defaults', { defaults: {} });
    }
  },
);

test(
  "U23 simulation defaults are what another admin's New Simulation form starts with, until reset",
  GLOBAL,
  async ({ browser }) => {
    const colleague = await given.user('admin', 'a');
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const section = admin.getByRole('button', { name: 'Simulation Defaults' });
    const body = admin.locator('#sd-body');
    const page = await browserOf(browser, colleague);
    await adminTab(page, 'Simulations');
    const modal = page.getByRole('dialog', { name: 'New Simulation Batch' });
    try {
      await section.click();
      await body.getByRole('combobox', { name: 'Speed', exact: true }).selectOption('realtime');
      await body.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(toast(admin, 'Simulation defaults saved')).toBeVisible();
      await page.getByRole('button', { name: 'New Simulation' }).click();
      await expect(modal.getByLabel('Speed', { exact: true })).toHaveValue('realtime');
      await modal.getByRole('button', { name: 'Cancel' }).click();
      await expect(modal).toHaveCount(0);

      await section.click();
      await body.getByRole('button', { name: 'Reset to Defaults' }).click();
      await expect(toast(admin, 'Simulation defaults reset')).toBeVisible();
      await page.getByRole('button', { name: 'New Simulation' }).click();
      await expect(modal.getByLabel('Speed', { exact: true })).toHaveValue('fast');
    } finally {
      await given.setting('simulation_defaults', { defaults: {} });
    }
  },
);

/** Dashboard > Open World: change some fields and save. */
async function openWorldSettings(admin: Page, fields: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(fields)) {
    await admin.getByRole('spinbutton', { name }).fill(value);
  }
  await admin.getByRole('button', { name: 'Save Open World Settings' }).click();
  await expect(toast(admin, 'Open World settings saved')).toBeVisible();
}

test(
  'U24 an AFK timeout the admin sets sends an idle player out of the open world',
  GLOBAL,
  async ({ browser }) => {
    const person = await given.user();
    const back = await given.kept('open_world');
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    try {
      await openWorldSettings(admin, { 'AFK Timeout (s)': '10' });
      const page = await browserOf(browser);
      await tryToSignIn(page, person.username, person.password);
      await expect(page.locator('.hud-ow-board')).toBeVisible({ timeout: 60_000 });
      // Checked every 5 s; a new round restarts the idle clock, so allow one round boundary.
      await expect(page.getByRole('button', { name: 'Join World' })).toBeVisible({
        timeout: 60_000,
      });
      await expect(page.locator('.hud-ow-board')).toHaveCount(0);
    } finally {
      await back();
    }
  },
);

test(
  'U25 a round time the admin sets ends the round a player is in, and the next one starts',
  GLOBAL,
  async ({ browser }) => {
    test.setTimeout(300_000);
    const person = await given.user();
    const back = await given.kept('open_world');
    const admin = await browserOf(browser, THE_ADMIN);
    await dashboard(admin);
    const page = await browserOf(browser);
    await tryToSignIn(page, person.username, person.password);
    await expect(page.locator('.hud-ow-board')).toBeVisible({ timeout: 60_000 });
    try {
      // The shortest round the form takes; AFK off, so the idle watcher stays in until it ends.
      await openWorldSettings(admin, { 'Round Time (s)': '60', 'AFK Timeout (s)': '0' });
      const overlay = page.locator('.hud-ow-roundend');
      await expect(overlay).toBeVisible({ timeout: 90_000 });
      await expect(overlay.locator('.hud-ow-roundend-title')).toHaveText('Round Over');
      await expect(overlay.locator('.hud-ow-roundend-table')).toContainText(person.username);
      await expect(overlay).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator('.hud-ow-board')).toBeVisible();
    } finally {
      await back();
    }
  },
);
