import type { Page } from '@playwright/test';
import { test as base, expect, type Game } from '../fixtures/base';
import {
  holdingRow,
  openOrderRow,
  openTrade,
  panel,
  quotePanel,
  selectSymbol,
  toast,
  tradeDialog,
} from '../fixtures/arena';

const test = base.extend<{
  /** A running game in which the player holds 10 AAPL, bought at $180. */
  arena: Game;
}>({
  arena: async ({ makeGame, joinAs, placeOrder, playerUser }, use) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await use(game);
  },
});

async function buyAtMarket(page: Page, quantity: number): Promise<void> {
  await openTrade(page, 'BUY');
  const dialog = tradeDialog(page);
  await dialog.shares.fill(String(quantity));
  await dialog.submit(`Buy ${quantity} AAPL`).click();
}

test.describe('Outside the regular session', () => {
  test('the status strip names the session that is running', async ({ playerPage, arena, world }) => {
    await world.setMarketState('POST');
    await playerPage.goto(`/games/${arena.id}`);
    await expect(playerPage.getByText('AFTER HOURS')).toBeVisible();

    await world.setMarketState('OVERNIGHT');
    await playerPage.reload();
    await expect(playerPage.getByText('NIGHT SESSION')).toBeVisible();

    await world.setMarketState('PRE');
    await playerPage.reload();
    await expect(playerPage.getByText('PRE-MARKET')).toBeVisible();
  });

  test('an after-hours order fills at the after-hours price', async ({ playerPage, arena, world, serverConfig }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);
    await world.setMarketState('POST');
    await world.setPrice('AAPL', 190, 'POST');
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, 'Bought 5 AAPL at $190.00')).toBeVisible();
    // 10 at $180 and 5 at $190.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @ 183.33');
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
  });

  test('the quote window says which session its price is from', async ({ playerPage, arena, world, serverConfig }) => {
    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);
    await world.setMarketState('POST');
    await world.setPrice('AAPL', 190, 'POST');
    await playerPage.goto(`/games/${arena.id}`);
    await selectSymbol(playerPage, 'AAPL');
    await expect(quotePanel(playerPage, 'AAPL')).toContainText('190.00');

    await playerPage.getByRole('button', { name: 'AAPL details' }).click();

    await expect(playerPage.getByRole('dialog', { name: 'Quote Information' })).toContainText('After hours price');
  });

  test('an order waits until its stock has traded in the session, then fills at that price', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);
    await world.setMarketState('POST');
    // The only price is the regular close.
    await world.setPrice('AAPL', 180, 'REGULAR');
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, /AAPL queued/)).toContainText('AAPL has not traded in this session yet');
    await expect(openOrderRow(playerPage, 'AAPL')).toHaveCount(1);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('10 @ 180.00');

    // Left alone, it is still waiting several worker ticks later.
    await playerPage.waitForTimeout(2_000);
    await expect(openOrderRow(playerPage, 'AAPL')).toHaveCount(1);

    await world.setPrice('AAPL', 186, 'POST');

    // 10 at $180 and 5 at $186.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @ 182.00', { timeout: 10_000 });
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
  });

  test('a server that queues nothing refuses the order and says the stock has not traded', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'disabled');
    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);
    await world.setMarketState('POST');
    await world.setPrice('AAPL', 180, 'REGULAR');
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, 'Trade failed')).toContainText('AAPL has not traded in the current session');
    await expect(tradeDialog(playerPage).root).toBeVisible();
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
  });

  test('the night session takes orders only once the server opens it', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);
    await world.setMarketState('OVERNIGHT');
    await world.setPrice('AAPL', 184, 'OVERNIGHT');
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, /AAPL queued for the open/)).toContainText('next market open');
    await expect(openOrderRow(playerPage, 'AAPL')).toHaveCount(1);

    await serverConfig.set('MARKET_HOURS_INCLUDE_OVERNIGHT', true);

    // 10 at $180 and 5 at $184.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @ 181.33', { timeout: 10_000 });
  });
});
