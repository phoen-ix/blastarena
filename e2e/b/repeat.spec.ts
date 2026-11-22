import type { Browser, Page } from '@playwright/test';

import { adminTab, createUser, expect, lobby, nav, test, uid, type Account } from './support';

/* Admin actions repeated in a row on the same page, by mouse and keyboard, checking that nothing
 * is left over from the first time (test audit 2026-11-22). */

async function playerPage(browser: Browser, who: Account): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await lobby(page, who);
  await nav(page, 'Rooms').click();
  return page;
}

test('the Create User dialog opened again shows no error from before', async ({ page }) => {
  await lobby(page, await createUser('admin', 'a'));
  await adminTab(page, 'Users');
  const dialog = page.getByRole('dialog', { name: 'Create User' });
  for (const _ of [1, 2]) {
    await page.getByRole('button', { name: 'Create User' }).click();
    await expect(dialog.locator('#cu-error')).toBeEmpty();
    await expect(dialog.getByLabel('Username')).toHaveValue('');
    await dialog.getByLabel('Username').fill(`c${uid()}`);
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(dialog.locator('#cu-error')).toHaveText(
      'Username, email, and password are required',
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  }
});

test('two room messages and two kicks in a row reach the player each time', async ({
  page,
  browser,
}) => {
  const [host, guest] = [await createUser('user', 'rh'), await createUser('user', 'rg')];
  const [hostPage, guestPage] = [await playerPage(browser, host), await playerPage(browser, guest)];
  const name = `Twice ${uid()}`;
  await hostPage.locator('#create-room-btn').click();
  await hostPage.getByLabel('Room Name').fill(name);
  await hostPage.getByRole('button', { name: 'Create Room', exact: true }).click();
  await expect(hostPage.getByRole('heading', { name })).toBeVisible();

  await lobby(page, await createUser('admin', 'a'));
  await adminTab(page, 'Rooms');
  const row = page.getByRole('row').filter({ hasText: name });
  const msgDialog = page.getByRole('dialog', { name: 'Send Message to Room' });
  const banner = hostPage.locator('.room-admin-banner');
  for (const text of [`First ${uid()}`, `Second ${uid()}`]) {
    await row.getByRole('button', { name: 'Message' }).click();
    await expect(msgDialog.getByRole('textbox', { name: 'Room message' })).toHaveValue('');
    await msgDialog.getByRole('textbox', { name: 'Room message' }).fill(text);
    await msgDialog.getByRole('button', { name: 'Send' }).click();
    await expect(msgDialog).toHaveCount(0);
    // The newer message replaces the older one.
    await expect(banner).toHaveCount(1);
    await expect(banner).toContainText(text);
  }

  for (const reason of ['AFK', 'AFK again']) {
    await guestPage.locator('.room-card', { hasText: name }).click();
    await expect(guestPage.getByRole('heading', { name })).toBeVisible();
    await expect(row).toContainText(guest.username);
    await row.getByRole('button', { name: `Kick ${guest.username}` }).click();
    const kick = page.getByRole('dialog', { name: new RegExp(`^Kick ${guest.username} from`) });
    await expect(kick.getByLabel('Reason (optional)')).toHaveValue('');
    await kick.getByLabel('Reason (optional)').fill(reason);
    await kick.getByRole('button', { name: 'Kick' }).click();
    await expect(guestPage.locator('.toast', { hasText: reason })).toBeVisible();
    await expect(guestPage.locator('#room-list')).toBeVisible();
    await expect(row).not.toContainText(guest.username);
  }
  await hostPage.context().close();
  await guestPage.context().close();
});
