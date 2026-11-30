import {
  test,
  expect,
  clickCanvas,
  countdownOver,
  createRoom,
  createUser,
  expectScene,
  gameOver,
  newPage,
  openLobby,
  openView,
  selfDestruct,
  uniq,
} from './lib';
import { GAME_MODES } from '../../shared/src/constants/modes';

/* Rooms and matches: create a room, the waiting room, a match against bots (HUD, movement,
 * bombs, game over, Play Again), and two humans in two browser contexts (live room list, join,
 * ready, teams, start, rematch vote). */

test('create room form: cancel, then create a room with bots and leave it', async ({
  page,
  browser,
  guard,
}) => {
  const [u, watcher] = [await createUser('rm'), await createUser('rmw')];
  const pageB = await newPage(browser, guard);
  await openLobby(page, u);
  await openLobby(pageB, watcher);
  await openView(pageB, 'rooms');
  await openView(page, 'rooms');
  await page.locator('#create-room-btn').click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#room-list')).toBeVisible();

  const name = uniq('Room ');
  await createRoom(page, { name, bots: '2', difficulty: 'easy', mode: 'deathmatch' });
  const room = page.locator('.lobby-header');
  await expect(room).toContainText('Deathmatch');
  await expect(page.locator('#room-player-list')).toContainText(u.username);
  await expect(page.locator('#room-player-list')).toContainText('BOT');
  await expect(page.getByText('Room Code:')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Game' })).toBeEnabled();

  // Back leaves the room; it is gone from the list (the only player left), also for another
  // player who saw it listed.
  const card = pageB.locator('.room-card', { hasText: name });
  await expect(card).toBeVisible();
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page.locator('#room-list')).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(page.locator('#room-list')).not.toContainText(name);
  await pageB.context().close();
});

test('the open lobby chat leaves Create Room and Start within reach', async ({ page }) => {
  const u = await createUser('dock');
  await openLobby(page, u);
  await page.locator('.lobby-chat-toggle').click();
  await expect(page.getByRole('textbox', { name: /lobby chat/i })).toBeVisible();
  const name = uniq('Dock ');
  await createRoom(page, { name, bots: '1' });
  await page.getByRole('button', { name: 'Start Game' }).click();
  await expect(page.locator('.hud-players')).toContainText(u.username);
});

test('a solo match against a bot: HUD, bomb, game over, play again', async ({ page }) => {
  test.setTimeout(240_000);
  const u = await createUser('solo');
  await openLobby(page, u);
  const name = uniq('Solo ');
  await createRoom(page, { name, bots: '1', difficulty: 'easy' });
  await page.getByRole('button', { name: 'Start Game' }).click();

  await expect(page.locator('.hud-players')).toContainText(u.username);
  await expect(page.locator('#hud-timer')).toHaveText(/\d:\d\d/);
  await expect(page.locator('#stat-bombs')).toBeVisible();
  await expectScene(page, 'GameScene');
  await page.keyboard.press('ArrowDown');

  await selfDestruct(page);
  await expectScene(page, 'GameOverScene');
  await expect(page.locator('.hud-container')).toHaveCount(0);

  // Solo: one click on Play Again restarts without a vote and lands in the waiting room again.
  await gameOver.action(page);
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await page.getByRole('button', { name: 'Start Game' }).click();
  await expect(page.locator('.hud-players')).toBeVisible();

  // Leaving mid-match asks first, then goes to the lobby.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Leave Game' }).click();
  await expect(page.locator('#nav-rooms')).toBeVisible();

  // The finished match is in the player's history.
  await openView(page, 'matchHistory');
  await expect(page.locator('.view-root table')).toContainText(/Free for All/i);
});

test('two players: live list, join, ready, start, rematch vote', async ({
  page,
  browser,
  guard,
}) => {
  test.setTimeout(240_000);
  const [host, guest] = [await createUser('hst'), await createUser('gst')];
  const pageB = await newPage(browser, guard);
  // Emotes are drawn on the canvas: read them off the guest's socket instead.
  const frames: string[] = [];
  pageB.on('websocket', (ws) => ws.on('framereceived', (f) => frames.push(String(f.payload))));
  await openLobby(page, host);
  await openLobby(pageB, guest);
  await openView(pageB, 'rooms');

  const name = uniq('Duel ');
  await createRoom(page, { name, maxPlayers: '2' });
  await expect(page.getByRole('button', { name: 'Need Players or Bots' })).toBeDisabled();

  // The room appears on the other player's list without a reload; joining shows them both.
  const card = pageB.locator('.room-card', { hasText: name });
  await expect(card).toContainText('1/2');
  await card.click();
  await expect(pageB.getByRole('heading', { name })).toBeVisible();
  await expect(page.locator('#room-player-list')).toContainText(guest.username);
  await expect(page.getByRole('button', { name: 'Waiting for Players...' })).toBeDisabled();

  // Ready toggles; the host can start once everyone is ready.
  await pageB.getByRole('button', { name: 'Ready', exact: true }).click();
  await expect(page.locator('#room-player-list')).toContainText('READY');
  await pageB.getByRole('button', { name: 'Not Ready' }).click();
  await expect(page.getByRole('button', { name: 'Waiting for Players...' })).toBeDisabled();
  await pageB.getByRole('button', { name: 'Ready', exact: true }).click();
  await page.getByRole('button', { name: 'Start Game' }).click();

  for (const p of [page, pageB]) {
    await expect(p.locator('.hud-players')).toContainText(host.username);
    await expect(p.locator('.hud-players')).toContainText(guest.username);
  }

  // Emote wheel (backtick): pick one; it reaches the other player.
  await countdownOver(page);
  await page.keyboard.press('Backquote');
  await expect(page.locator('.emote-wheel-overlay')).toBeVisible();
  await page.locator('.emote-wheel-item').first().click();
  await expect(page.locator('.emote-wheel-overlay')).toHaveCount(0);
  await expect.poll(() => frames.some((f) => f.includes('"game:emote"'))).toBe(true);

  // The host blows themself up; the guest wins. Both see the results.
  await selfDestruct(page);
  await expectScene(page, 'GameOverScene');
  await expectScene(pageB, 'GameOverScene');

  // Rematch needs a majority: both vote, both are back in the waiting room.
  await gameOver.action(page);
  await gameOver.action(pageB);
  for (const p of [page, pageB]) {
    await expect(p.getByRole('heading', { name })).toBeVisible();
  }
  await pageB.context().close();
});

// Every other mode starts from Create Room into a match (FFA: the solo test above; the open world
// is no room mode).
const MODES = Object.values(GAME_MODES)
  .filter((m) => m.mode !== 'ffa' && m.mode !== 'open_world')
  .map((m) => [m.mode, m.name] as const);
for (const [mode, label] of MODES) {
  test(`a ${label} match starts against a bot`, async ({ page }) => {
    test.setTimeout(180_000);
    const u = await createUser('mode');
    await openLobby(page, u);
    await createRoom(page, { name: uniq('Mode '), mode, bots: '1' });
    await expect(page.locator('.lobby-header')).toContainText(label);
    await page.getByRole('button', { name: 'Start Game' }).click();
    await expect(page.locator('.hud-players')).toContainText(u.username);
    await expectScene(page, 'GameScene');
    if (mode === 'sudden_death') {
      // Everyone starts maxed out: 8 bombs, range 8, kick.
      await expect(page.locator('#stat-bombs')).toHaveText('8');
      await expect(page.locator('#stat-fire')).toHaveText('8');
      await expect(page.locator('#stat-kick')).toHaveCSS('opacity', '1');
    }
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Leave Game' }).click();
    await expect(page.locator('#nav-rooms')).toBeVisible();
  });
}

test('teams: the host assigns teams the other player sees', async ({ page, browser, guard }) => {
  const [host, guest] = [await createUser('tmh'), await createUser('tmg')];
  const pageB = await newPage(browser, guard);
  await openLobby(page, host);
  await openLobby(pageB, guest);
  const name = uniq('Teams ');
  await createRoom(page, { name, mode: 'teams', bots: '1' });
  await expect(page.locator('.lobby-header')).toContainText('Teams');
  await openView(pageB, 'rooms');
  await pageB.locator('.room-card', { hasText: name }).click();
  await expect(pageB.getByRole('heading', { name })).toBeVisible();

  const select = page.getByLabel(`Team assignment for ${guest.username}`);
  const other = (await select.inputValue()) === '0' ? '1' : '0';
  await select.selectOption(other);
  const label = other === '0' ? 'Red' : 'Blue';
  await expect(pageB.locator('#room-player-list > div', { hasText: guest.username })).toContainText(
    new RegExp(label, 'i'),
  );
  // Bots get a team too.
  const bot = page.getByLabel('Team assignment for Bot 1');
  const botOther = (await bot.inputValue()) === '0' ? '1' : '0';
  await bot.selectOption(botOther);
  await expect(pageB.locator('#room-player-list > div', { hasText: 'Bomber Bot' })).toContainText(
    new RegExp(botOther === '0' ? 'Red' : 'Blue', 'i'),
  );
  // Only the host gets the selects.
  await expect(pageB.locator('.team-select')).toHaveCount(0);
  await pageB.context().close();
});

test('spectating after death: banner, spectator chat and actions', async ({
  page,
  browser,
  guard,
}) => {
  test.setTimeout(180_000);
  // Two other humans idle at their spawns, so the match goes on after this player is out (it ends
  // at one survivor, and bots blow each other up within seconds).
  const u = await createUser('spc');
  const idle = [await createUser('spi'), await createUser('spj')];
  const others = [await newPage(browser, guard), await newPage(browser, guard)];
  await openLobby(page, u);
  for (const [i, p] of others.entries()) await openLobby(p, idle[i]!);
  const name = uniq('Spectate ');
  await openView(page, 'rooms');
  await page.locator('#create-room-btn').click();
  await page.getByLabel('Room Name').fill(name);
  await page.getByLabel('Max Players').selectOption('4');
  await page.getByLabel('Match Time').selectOption('120');
  await page.getByRole('checkbox', { name: /Spectator/i }).check();
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  for (const p of others) {
    await openView(p, 'rooms');
    await p.locator('.room-card', { hasText: name }).click();
    await p.getByRole('button', { name: 'Ready', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Start Game' }).click();
  await expect(page.locator('.hud-players')).toBeVisible();

  // Out of the game while the others are still in: the HUD turns into the spectator view.
  await selfDestruct(page);
  await expect(page.locator('#hud-spectator')).toBeVisible();

  // Two messages typed and sent with Enter, each shown once; Escape from the chat box still
  // opens the leave menu.
  await page.getByRole('button', { name: 'Spectator Chat' }).click();
  const box = page.getByPlaceholder('Type a message...');
  for (const msg of ['gg bots', 'still here']) {
    await box.fill(msg);
    await box.press('Enter');
    await expect(page.locator('#spec-chat-messages > div', { hasText: msg })).toHaveCount(1);
    await expect(box).toHaveValue('');
  }
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Leave Game' })).toHaveCount(0);

  const bar = page.locator('#spectator-action-bar');
  await expect(bar).toBeVisible();
  await bar.locator('button[data-action="place_wall"]').click();
  const hint = page.locator('#spectator-target-hint');
  await expect(hint).toBeVisible();
  // One Escape drops the pending placement and nothing else (the next one asks to leave, below).
  await page.keyboard.press('Escape');
  await expect(hint).toBeHidden();
  await expect(page.getByRole('button', { name: 'Leave Game' })).toHaveCount(0);
  // Energy refills at 20/s; a meteor (50) dropped on the arena spends it.
  await expect(bar).toContainText('100 / 100', { timeout: 15_000 });
  await bar.locator('button[data-action="trigger_meteor"]').click();
  await clickCanvas(page, 0, 400);
  await expect(bar).not.toContainText('100 / 100');

  // The next Escape asks to leave.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Leave Game' }).click();
  await expect(page.locator('#nav-rooms')).toBeVisible();
  for (const p of others) await p.context().close();
});

test('the lobby reconnects after the connection drops and stays live', async ({
  page,
  browser,
  guard,
}) => {
  // socket.io notices a dead connection by its ping (25 s interval, 60 s timeout) at the latest.
  test.setTimeout(240_000);
  const [a, b] = [await createUser('rcn'), await createUser('rco')];
  const pageB = await newPage(browser, guard);
  await openLobby(page, a);
  await openLobby(pageB, b);
  await openView(page, 'rooms');

  await page.context().setOffline(true);
  const overlay = page.getByText('Reconnecting to server...');
  await expect(overlay).toBeVisible({ timeout: 120_000 });
  await page.context().setOffline(false);
  await expect(overlay).toHaveCount(0, { timeout: 60_000 });

  // The room list is live again: a room created elsewhere shows up without a reload.
  const name = uniq('Back ');
  await createRoom(pageB, { name });
  await expect(page.locator('.room-card', { hasText: name })).toBeVisible();
  await pageB.context().close();
});
