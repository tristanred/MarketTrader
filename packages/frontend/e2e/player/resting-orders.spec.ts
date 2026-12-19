import type { Page } from '@playwright/test';
import { test, expect, type UserSession, type Game } from '../fixtures/base';
import { priceOf } from '../fixtures/mock-prices';
import {
  holdingRow,
  openOrderRow,
  openTrade,
  panel,
  portfolioStat,
  selectSymbol,
  toast,
} from '../fixtures/arena';

const AAPL = priceOf('AAPL');

// Orders that rest instead of filling at once. The server's worker checks them
// against the quote every PENDING_ORDERS_TICK_MS (500 ms in e2e), so a spec
// moves the mock price across the trigger and waits for the page to follow —
// the page learns of the fill over the game WebSocket, never by reloading.
test.describe('Resting orders', () => {
  let game: Game;
  let player: UserSession;
  let page: Page;

  test.beforeEach(async ({ makeGame, joinAs, playerUser, playerPage }) => {
    game = await makeGame({
      allowLimitOrders: true,
      allowStopOrders: true,
      allowBracketOrders: true,
      allowGTC: true,
    });
    player = playerUser;
    page = playerPage;
    await joinAs(player, game.id);
    await page.goto(`/games/${game.id}`);
    await selectSymbol(page, 'AAPL');
  });

  test('a limit buy rests with its cash set aside, then fills when the price comes down', async ({
    world,
  }) => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.shares.fill('5');
    await dialog.typePill('Limit').click();
    await dialog.price('Limit price').fill('170');
    await dialog.submit('Buy 5 AAPL').click();

    await expect(toast(page, 'Buy 5 AAPL placed')).toContainText(
      'Limit $170.00 · Day. Fills when the price is reached.',
    );
    await expect(panel(page, 'Open Orders · 1')).toBeVisible();
    const row = openOrderRow(page, 'AAPL');
    await expect(row).toContainText('Limit');
    await expect(row).toContainText('@ $170.00');
    await expect(row).toContainText('DAY');
    await expect(row.getByRole('button', { name: '✕ Cancel' })).toContainText('Working');

    // The order's cost has left spendable cash but is still the player's money.
    await expect(portfolioStat(page, 'Available cash')).toHaveText('$99,150.00');
    await expect(portfolioStat(page, 'Value')).toHaveText('$100,000.00');
    await expect(holdingRow(page, 'AAPL')).toHaveCount(0);

    await world.setPrice('AAPL', 169);

    await expect(holdingRow(page, 'AAPL')).toContainText('5 @', { timeout: 15_000 });
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
    await expect(panel(page, 'Activity')).toContainText('BUY 5 AAPL @');
  });

  test('a stop sell holds the shares in the position, then sells when the price falls through it', async ({
    placeOrder,
    world,
  }) => {
    await placeOrder(player, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await expect(holdingRow(page, 'AAPL')).toBeVisible();

    const dialog = await openTrade(page, 'SELL');
    await dialog.root.getByRole('button', { name: 'Max 10' }).click();
    await dialog.typePill('Stop').click();
    await dialog.price('Stop price').fill('170');
    await dialog.termPill('Good til canceled').click();
    await dialog.submit('Sell 10 AAPL').click();

    await expect(toast(page, 'Sell 10 AAPL placed')).toContainText('Stop $170.00 · Good til canceled.');
    const row = openOrderRow(page, 'AAPL');
    await expect(row).toContainText('Stop $170.00');
    await expect(row).toContainText('GTC');
    await expect(holdingRow(page, 'AAPL')).toContainText('10 @ 180.00 · 10 in orders');

    // Every share is spoken for, so a second sell has nothing to offer.
    const second = await openTrade(page, 'SELL');
    await expect(second.root.getByText('Available 0 · 10 in orders')).toBeVisible();
    await expect(second.submit('Sell 1 AAPL')).toBeDisabled();
    await page.keyboard.press('Escape');

    await world.setPrice('AAPL', 165);

    await expect(holdingRow(page, 'AAPL')).toHaveCount(0, { timeout: 15_000 });
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
    await expect(panel(page, 'Activity')).toContainText('SELL 10 AAPL @ 165.00');
    await expect(portfolioStat(page, 'Available cash')).toHaveText(
      `$${(100_000 - 10 * AAPL + 10 * 165).toLocaleString('en-US')}.00`,
    );
  });

  test('a stop-limit order shows both prices and can be cancelled from the list', async () => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.shares.fill('3');
    await dialog.typePill('Stop limit').click();
    await dialog.price('Stop price').fill('190');
    await dialog.price('Limit price').fill('192');
    await dialog.submit('Buy 3 AAPL').click();

    await expect(toast(page, 'Buy 3 AAPL placed')).toContainText('Stop $190.00, limit $192.00 · Day.');
    const row = openOrderRow(page, 'AAPL');
    await expect(row).toContainText('Stop-Limit');
    await expect(row).toContainText('Stop $190.00 → Limit $192.00');
    await expect(portfolioStat(page, 'Available cash')).toHaveText('$99,424.00');

    await row.getByRole('button', { name: '✕ Cancel' }).click();

    await expect(toast(page, 'Order cancelled')).toBeVisible();
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
    await expect(portfolioStat(page, 'Available cash')).toHaveText('$100,000.00');
  });

  test('identical orders fold into one row and cancel together', async () => {
    for (let i = 0; i < 2; i++) {
      const dialog = await openTrade(page, 'BUY');
      await dialog.shares.fill('2');
      await dialog.typePill('Limit').click();
      await dialog.price('Limit price').fill('150');
      await dialog.submit('Buy 2 AAPL').click();
      await expect(dialog.root).toBeHidden();
    }

    await expect(panel(page, 'Open Orders · 2')).toBeVisible();
    const row = openOrderRow(page, 'AAPL');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('4(2 orders)');

    await row.getByRole('button', { name: '✕ Cancel all' }).click();

    await expect(toast(page, '2 orders cancelled')).toBeVisible();
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
  });

  test('a bracket buys now and leaves a take-profit and a stop-loss; one filling cancels the other', async ({
    world,
  }) => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.shares.fill('10');
    await dialog.typePill('Bracket').click();
    await dialog.price('Take profit').fill('190');
    await dialog.price('Stop loss').fill('170');
    await dialog.submit('Buy 10 AAPL').click();

    // The entry had no limit, so it filled at the market; the two exits rest.
    await expect(holdingRow(page, 'AAPL')).toContainText('10 @ 180.00', { timeout: 15_000 });
    await expect(panel(page, 'Open Orders · 2')).toBeVisible();
    await expect(openOrderRow(page, 'AAPL')).toHaveCount(2);
    // Bracket exits rest without a share reservation of their own, unlike a
    // plain stop sell, so the position is not marked as "in orders".
    await expect(holdingRow(page, 'AAPL')).not.toContainText('in orders');

    await world.setPrice('AAPL', 191);

    await expect(holdingRow(page, 'AAPL')).toHaveCount(0, { timeout: 15_000 });
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
    await expect(panel(page, 'Activity')).toContainText('SELL 10 AAPL @');
  });

  test('a limit order priced through the market fills without waiting', async () => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.shares.fill('2');
    await dialog.typePill('Limit').click();
    // The field starts at the last price, which is already marketable.
    await expect(dialog.price('Limit price')).toHaveValue('180.00');
    await dialog.submit('Buy 2 AAPL').click();

    await expect(holdingRow(page, 'AAPL')).toContainText('2 @ 180.00', { timeout: 15_000 });
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
  });
});
