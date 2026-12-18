import type { Page } from '@playwright/test';
import { test, expect, uniqueName } from '../fixtures/base';
import { panel } from '../fixtures/arena';

/**
 * E2E: placing the first trade unlocks the 'first-trade' achievement and
 * displays the unlock toast in the trader's UI. Verifies the full path:
 * server-side engine detects the unlock → broadcasts WS frame → frontend
 * filters peer unlocks → enqueues into toast store → host renders.
 */
test('first-trade unlock shows toast for the trader', async ({
  page,
  apiClient,
  loginAs,
  makeGame,
  adminUser,
}) => {
  // Materialize the worker-scoped admin first so the user we register
  // through the UI doesn't get promoted to admin.
  void adminUser;

  const username = uniqueName('e2e_ach');
  const password = 'correct-horse-battery';

  // Register via the UI (proves auth round-trip).
  await page.goto('/register');
  await page.getByLabel(/username/i).fill(username);
  await page.getByLabel(/password/i).fill(password);
  await page.getByRole('button', { name: /create account/i }).click();
  await expect(page.getByRole('heading', { name: /your games/i })).toBeVisible();

  // Create + join via API.
  const game = await makeGame({ name: `E2E_ACH_${Date.now()}` });
  const session = await loginAs({ username, password });
  const join = await apiClient.post(`/games/${game.id}/join`, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  expect(join.ok(), `join failed: ${join.status()} ${await join.text()}`).toBeTruthy();

  // Navigate to the game arena — this opens the WS connection so the
  // achievement unlock broadcast will be received while the page is live.
  await page.goto(`/games/${game.id}`);
  await expect(page.getByText(/holdings|portfolio/i).first()).toBeVisible({ timeout: 15_000 });

  // Place the first trade via API — triggers the trade.executed event,
  // which the achievement engine catches and unlocks 'first-trade'.
  const buy = await apiClient.post(`/games/${game.id}/trades`, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
    data: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
  });
  expect(buy.ok(), `buy failed: ${buy.status()} ${await buy.text()}`).toBeTruthy();

  // The toast should appear via the WS achievement.unlocked event arriving
  // on the open connection. 'First Trade' is the achievement name from the
  // committed definition (packages/server/src/achievements/definitions/first-trade.ts).
  // Scope to the toast's role="status" container: the game arena also renders
  // an achievement grid that contains "First Trade", so a page-wide exact-text
  // match resolves to two elements and trips strict mode.
  const toast = page.getByRole('status').filter({ hasText: 'First Trade' });
  await expect(toast.getByText('First Trade', { exact: true })).toBeVisible({ timeout: 8_000 });

  // The eyebrow uses uppercase rarity. first-trade is 'common', so the
  // eyebrow renders as 'COMMON · UNLOCKED' for a live (non-replayed) unlock.
  await expect(toast.getByText(/COMMON · UNLOCKED/)).toBeVisible();
});

test.describe('Achievements page', () => {
  const unlockedCount = (page: Page) => panel(page, 'Achievements').getByText(/\d+ \/ \d+ unlocked/);
  const card = (page: Page, name: string) =>
    page.getByText(name, { exact: true }).locator('xpath=ancestor::div[contains(@class,"rounded-panel")][1]');

  test('is reached from the header and starts with nothing unlocked', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);

    await playerPage.getByRole('link', { name: 'Achievements' }).click();

    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}/achievements$`));
    await expect(unlockedCount(playerPage)).toHaveText(/^0 \/ \d+ unlocked$/);
    await expect(card(playerPage, 'First Trade')).toContainText('Locked');
    await expect(card(playerPage, 'First Trade')).toContainText('0 / 1');
  });

  test('a first trade unlocks First Trade, and the Unlocked filter keeps only it', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    placeOrder,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 1 });

    await playerPage.goto(`/games/${game.id}/achievements`);

    await expect(card(playerPage, 'First Trade')).toContainText(/unlocked · (just now|\d+m ago)/);
    await expect(card(playerPage, 'First Trade')).toContainText('Common');
    const unlocked = Number((await unlockedCount(playerPage).innerText()).split(' ')[0]);
    expect(unlocked).toBeGreaterThanOrEqual(1);

    await playerPage.getByRole('button', { name: 'Unlocked', exact: true }).click();

    await expect(playerPage).toHaveURL(/[?&]state=unlocked/);
    await expect(card(playerPage, 'First Trade')).toBeVisible();
    // Every card left is an unlocked one: none shows a progress count.
    await expect(playerPage.getByText(/^\d+ \/ \d+$/)).toHaveCount(0);
  });

  test('rarity and category filters narrow the grid and live in the address', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}/achievements`);
    await expect(card(playerPage, 'First Trade')).toBeVisible();

    await playerPage.getByRole('button', { name: 'Legendary', exact: true }).click();
    await expect(playerPage).toHaveURL(/[?&]rarity=legendary/);
    await expect(playerPage.getByText('First Trade', { exact: true })).toHaveCount(0);

    // A filtered address is a link someone can be sent.
    await playerPage.reload();
    await expect(unlockedCount(playerPage)).toBeVisible();
    await expect(playerPage.getByText('First Trade', { exact: true })).toHaveCount(0);

    await playerPage.getByRole('button', { name: 'All', exact: true }).first().click();
    await expect(playerPage).not.toHaveURL(/rarity=/);
    await expect(card(playerPage, 'First Trade')).toBeVisible();

    await playerPage.getByRole('button', { name: 'Trading', exact: true }).click();
    await expect(playerPage).toHaveURL(/[?&]category=trading/);
    await expect(card(playerPage, 'First Trade')).toBeVisible();
    await playerPage.getByRole('button', { name: 'Finale', exact: true }).click();
    await playerPage.getByRole('button', { name: 'Trading', exact: true }).click();
    await expect(playerPage).toHaveURL(/[?&]category=finale$/);
    await expect(playerPage.getByText('First Trade', { exact: true })).toHaveCount(0);
  });

  test("another player's unlock shows in the activity feed, not as a toast", async ({
    playerPage,
    playerUser,
    registerUser,
    makeGame,
    joinAs,
    placeOrder,
  }) => {
    const game = await makeGame();
    const other = await registerUser({ username: uniqueName('peer') });
    await joinAs(playerUser, game.id);
    await joinAs(other, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await expect(panel(playerPage, 'Leaderboard')).toBeVisible();

    await placeOrder(other, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 1 });

    await expect(panel(playerPage, 'Activity')).toContainText(other.username);
    await expect(panel(playerPage, 'Activity')).toContainText('First Trade');
    await expect(playerPage.getByRole('status').filter({ hasText: 'First Trade' })).toHaveCount(0);
  });

  test('a game created without achievements unlocks nothing', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    placeOrder,
  }) => {
    const game = await makeGame({ achievementsEnabled: false });
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await expect(panel(playerPage, 'Leaderboard')).toBeVisible();

    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 1 });

    await expect(panel(playerPage, 'Activity')).toContainText('AAPL');
    await expect(playerPage.getByRole('status').filter({ hasText: 'First Trade' })).toHaveCount(0);
    await playerPage.goto(`/games/${game.id}/achievements`);
    await expect(unlockedCount(playerPage)).toHaveText(/^0 \/ \d+ unlocked$/);
  });
});
