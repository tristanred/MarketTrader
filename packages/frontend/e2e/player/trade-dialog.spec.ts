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
  tradeDialog,
} from '../fixtures/arena';

const AAPL = priceOf('AAPL');

test.describe('Trade dialog', () => {
  let game: Game;
  let player: UserSession;
  let page: Page;

  // A game with every order type on, the player seated, and the arena open on
  // AAPL. Each test starts from $100,000 and no position.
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

  test('a market buy fills at once and shows up in holdings, cash and activity', async () => {
    const dialog = await openTrade(page, 'BUY');
    await expect(dialog.root.getByText('Buying power $100,000.00')).toBeVisible();

    await dialog.shares.fill('10');
    await expect(dialog.summaryRow('Price per share')).toHaveText('$180.00');
    await expect(dialog.summaryRow('Quantity')).toHaveText('10');
    await expect(dialog.summaryRow('Total')).toHaveText('$1,800.00*');
    await dialog.submit('Buy 10 AAPL').click();

    await expect(toast(page, 'Bought 10 AAPL at $180.00')).toContainText('Total $1,800.00.');
    await expect(dialog.root).toBeHidden();

    await expect(holdingRow(page, 'AAPL')).toContainText('10 @ 180.00');
    await expect(portfolioStat(page, 'Available cash')).toHaveText('$98,200.00');
    await expect(portfolioStat(page, 'Value')).toHaveText('$100,000.00');
    await expect(panel(page, 'Activity')).toContainText(`${player.username} BUY 10 AAPL @ 180.00`);
  });

  test('selling part of a position leaves the rest, at the same cost', async ({ placeOrder }) => {
    await placeOrder(player, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await expect(holdingRow(page, 'AAPL')).toContainText('10 @ 180.00');

    const dialog = await openTrade(page, 'SELL');
    await expect(dialog.root.getByText('Held 10')).toBeVisible();
    await dialog.shares.fill('4');
    await dialog.submit('Sell 4 AAPL').click();

    await expect(toast(page, 'Sold 4 AAPL')).toBeVisible();
    await expect(holdingRow(page, 'AAPL')).toContainText('6 @ 180.00');
    await expect(portfolioStat(page, 'Available cash')).toHaveText(
      `$${(100_000 - 6 * AAPL).toLocaleString('en-US')}.00`,
    );
    await expect(panel(page, 'Activity')).toContainText('SELL 4 AAPL @ 180.00');
  });

  test('selling the whole position with Max removes it from holdings', async ({ placeOrder }) => {
    await placeOrder(player, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await expect(holdingRow(page, 'AAPL')).toBeVisible();

    const dialog = await openTrade(page, 'SELL');
    await dialog.root.getByRole('button', { name: 'Max 10' }).click();
    await dialog.submit('Sell 10 AAPL').click();

    await expect(toast(page, 'Sold 10 AAPL')).toBeVisible();
    await expect(holdingRow(page, 'AAPL')).toHaveCount(0);
    await expect(portfolioStat(page, 'Available cash')).toHaveText('$100,000.00');
  });

  test('no short selling: with nothing held, the sell side cannot be submitted', async () => {
    const dialog = await openTrade(page, 'SELL');
    await expect(dialog.root.getByText('Held 0')).toBeVisible();
    await expect(dialog.root.getByRole('button', { name: 'Max 0' })).toBeDisabled();
    await expect(dialog.submit('Sell 1 AAPL')).toBeDisabled();
    // The short-selling tabs only exist in a game that allows them.
    await expect(dialog.root.getByRole('button', { name: 'Sell short' })).toHaveCount(0);
  });

  test('the size controls never go past what the player can afford', async () => {
    const dialog = await openTrade(page, 'BUY');
    const max = Math.floor(100_000 / AAPL);
    await expect(dialog.root.getByRole('button', { name: `Max ${max}` })).toBeVisible();

    await dialog.root.getByRole('button', { name: '+10', exact: true }).click();
    await expect(dialog.shares).toHaveValue('10');
    await dialog.root.getByRole('button', { name: '+25', exact: true }).click();
    await expect(dialog.shares).toHaveValue('35');
    await dialog.root.getByRole('button', { name: '+100', exact: true }).click();
    await expect(dialog.shares).toHaveValue('135');

    await dialog.root.getByRole('button', { name: '25%', exact: true }).click();
    await expect(dialog.shares).toHaveValue(String(Math.floor(max * 0.25)));
    await dialog.root.getByRole('button', { name: '50%', exact: true }).click();
    await expect(dialog.shares).toHaveValue(String(Math.floor(max * 0.5)));

    // Typing more than cash covers is pulled back to the maximum.
    await dialog.shares.fill('999999');
    await expect(dialog.shares).toHaveValue(String(max));
    await expect(dialog.submit(`Buy ${max} AAPL`)).toBeEnabled();

    // Fractions and zero are not valid share counts.
    await dialog.shares.fill('2.7');
    await expect(dialog.submit('Buy 2 AAPL')).toBeVisible();
    await dialog.shares.fill('0');
    await expect(dialog.submit('Buy 1 AAPL')).toBeVisible();
  });

  test('Clear puts the ticket back to a one-share market buy', async () => {
    const dialog = await openTrade(page, 'SELL');
    await dialog.root.getByRole('button', { name: 'Buy', exact: true }).click();
    await dialog.shares.fill('7');
    await dialog.typePill('Limit').click();
    await expect(dialog.price('Limit price')).toHaveValue('180.00');

    await dialog.root.getByRole('button', { name: 'Clear' }).click();
    await expect(dialog.price('Limit price')).toHaveCount(0);
    await expect(dialog.submit('Buy 1 AAPL')).toBeEnabled();
  });

  test('a price field of zero is flagged and blocks the order', async () => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.typePill('Limit').click();
    await dialog.price('Limit price').fill('0');
    await expect(dialog.root.getByText('Must be greater than 0')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeDisabled();

    await dialog.price('Limit price').fill('170');
    await expect(dialog.root.getByText('Must be greater than 0')).toHaveCount(0);
    await expect(dialog.root.getByText('vs last -10.00 · -5.56%')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeEnabled();

    await dialog.typePill('Stop').click();
    await dialog.price('Stop price').fill('0');
    await expect(dialog.root.getByText('Must be greater than 0')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeDisabled();
  });

  test('a stop must sit where it can rest: above the price for a buy, below it for a sell', async ({
    placeOrder,
  }) => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.typePill('Stop').click();
    // A new stop starts 5% past the 180 quote, on the side it may rest.
    await expect(dialog.price('Stop price')).toHaveValue('189.00');
    await expect(dialog.submit('Buy 1 AAPL')).toBeEnabled();

    // Below the market a buy stop is already crossed: it would fire at once.
    await dialog.price('Stop price').fill('170');
    await expect(dialog.root.getByText('Must be above the current price')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeDisabled();
    await dialog.price('Stop price').fill('180');
    await expect(dialog.root.getByText('Must be above the current price')).toBeVisible();

    await dialog.price('Stop price').fill('190');
    await expect(dialog.root.getByText('Must be above the current price')).toHaveCount(0);
    await dialog.submit('Buy 1 AAPL').click();
    await expect(toast(page, 'Buy 1 AAPL placed')).toContainText('Stop $190.00');
    await expect(openOrderRow(page, 'AAPL')).toContainText('Stop $190.00');

    // The mirror for a sell, which needs shares to hold.
    await placeOrder(player, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 5 });
    await expect(holdingRow(page, 'AAPL')).toContainText('5 @');
    const sell = await openTrade(page, 'SELL');
    await sell.typePill('Stop').click();
    await sell.price('Stop price').fill('190');
    await expect(sell.root.getByText('Must be below the current price')).toBeVisible();
    await expect(sell.submit('Sell 1 AAPL')).toBeDisabled();
    await sell.price('Stop price').fill('170');
    await expect(sell.submit('Sell 1 AAPL')).toBeEnabled();
  });

  test('a bracket needs its take profit above the price it enters at, and its stop loss below', async () => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.typePill('Bracket').click();
    // Defaults sit 5% either side of the last price.
    await expect(dialog.price('Take profit')).toHaveValue('189.00');
    await expect(dialog.price('Stop loss')).toHaveValue('171.00');
    await expect(dialog.submit('Buy 1 AAPL')).toBeEnabled();

    await dialog.price('Take profit').fill('160');
    await expect(dialog.root.getByText('Must be above the current price')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeDisabled();

    await dialog.price('Take profit').fill('189');
    await expect(dialog.submit('Buy 1 AAPL')).toBeEnabled();
    await dialog.price('Stop loss').fill('185');
    await expect(dialog.root.getByText('Must be below the current price')).toBeVisible();
    await expect(dialog.submit('Buy 1 AAPL')).toBeDisabled();
  });

  test('the term row is off for market orders and on for resting ones', async () => {
    const dialog = await openTrade(page, 'BUY');
    await expect(dialog.root.getByText('Not used for market orders')).toBeVisible();
    await expect(dialog.termPill('Good til canceled')).toBeDisabled();

    await dialog.typePill('Limit').click();
    await expect(dialog.root.getByText('Not used for market orders')).toHaveCount(0);
    await expect(dialog.termPill('Good til canceled')).toBeEnabled();
  });

  test('See Quote opens the quote window, and Trade there comes back to the ticket', async () => {
    const dialog = await openTrade(page, 'BUY');
    await dialog.root.getByRole('button', { name: 'See Quote' }).click();

    const quote = page.getByRole('dialog', { name: /quote information/i });
    await expect(quote).toBeVisible();
    await expect(quote.getByText('MOCK · AAPL')).toBeVisible();
    await expect(quote.getByText('$180.00').first()).toBeVisible();

    await quote.getByRole('button', { name: /^Trade AAPL/ }).click();
    await expect(tradeDialog(page).submit('Buy 1 AAPL')).toBeVisible();
  });

  test('a refusal from the server is shown and the ticket stays open', async ({ world }) => {
    const dialog = await openTrade(page, 'BUY');
    const max = Math.floor(100_000 / AAPL);
    await dialog.root.getByRole('button', { name: `Max ${max}` }).click();
    // The ticket sized the order at $180; by the time it is sent the price has
    // jumped and the same share count costs more than the player has.
    await world.setPrice('AAPL', AAPL * 2);
    await dialog.submit(`Buy ${max} AAPL`).click();

    await expect(toast(page, 'Trade failed')).toContainText(/insufficient/i);
    await expect(dialog.root).toBeVisible();
    await expect(holdingRow(page, 'AAPL')).toHaveCount(0);
  });
});

test.describe('Trade dialog in a game with the defaults', () => {
  test('only market orders are offered, with no term choice', async ({
    makeGame,
    joinAs,
    playerUser,
    playerPage,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await selectSymbol(playerPage, 'AAPL');

    const dialog = await openTrade(playerPage, 'BUY');
    await expect(dialog.typePill('Market')).toBeVisible();
    for (const type of ['Limit', 'Stop', 'Stop limit', 'Bracket'] as const) {
      await expect(dialog.typePill(type)).toHaveCount(0);
    }
    await expect(dialog.termPill('Day')).toHaveCount(0);
    await expect(dialog.termPill('Good til canceled')).toHaveCount(0);
  });
});
