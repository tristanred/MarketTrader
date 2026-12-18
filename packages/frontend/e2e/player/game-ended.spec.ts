import type { Page } from '@playwright/test';
import { test as base, expect, bearer, uniqueName, type Game } from '../fixtures/base';
import { holdingRow, openOrderRow, panel, portfolioStat, toast, tradeDialog } from '../fixtures/arena';

const banner = (page: Page) => page.getByRole('region', { name: 'Game ended' });
const buy = (page: Page) => page.getByRole('button', { name: 'BUY', exact: true });
const sell = (page: Page) => page.getByRole('button', { name: 'SELL', exact: true });

const test = base.extend<{ endGame: (game: Game) => Promise<void>; heldGame: Game }>({
  endGame: async ({ apiClient, adminUser }, use) => {
    await use(async (game) => {
      const res = await apiClient.post(`/admin/games/${game.id}/status`, {
        headers: bearer(adminUser),
        data: { status: 'ended' },
      });
      expect(res.ok(), `end game: ${res.status()} ${await res.text()}`).toBeTruthy();
    });
  },
  // A running game in which the player holds 10 AAPL.
  heldGame: async ({ makeGame, joinAs, placeOrder, playerUser }, use) => {
    const game = await makeGame({ name: uniqueName('finale') });
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await use(game);
  },
});

test.describe('A game that has ended', () => {
  test('says so, keeps the final portfolio on screen and closes trading', async ({
    playerPage,
    heldGame,
    endGame,
  }) => {
    await endGame(heldGame);
    await playerPage.goto(`/games/${heldGame.id}`);

    await expect(banner(playerPage)).toContainText('Game ended');
    await expect(banner(playerPage)).toContainText('Trading is closed');
    await expect(playerPage.getByText(`ENDED · ${heldGame.name}`)).toBeVisible();
    await expect(playerPage.getByText(/DAY \d+ \/ \d+/)).toHaveCount(0);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('10 @ 180.00');
    await expect(buy(playerPage)).toBeDisabled();
    await expect(sell(playerPage)).toBeDisabled();
  });

  test('keeps the quote window open for research, without its Trade button', async ({
    playerPage,
    heldGame,
    endGame,
  }) => {
    await endGame(heldGame);
    await playerPage.goto(`/games/${heldGame.id}`);

    await playerPage.getByRole('button', { name: 'AAPL details' }).click();
    const quote = playerPage.getByRole('dialog', { name: /quote information/i });
    await expect(quote).toBeVisible();
    await expect(quote.getByRole('button', { name: /^Trade AAPL/ })).toHaveCount(0);
  });

  test('the banner leads to the final standings', async ({ playerPage, heldGame, endGame }) => {
    await endGame(heldGame);
    await playerPage.goto(`/games/${heldGame.id}`);

    await banner(playerPage).getByRole('link', { name: 'Final standings' }).click();

    await expect(playerPage).toHaveURL(new RegExp(`/games/${heldGame.id}/leaderboard$`));
    await expect(playerPage.getByText(/status ended/)).toBeVisible();
  });

  test('is marked ENDED in the games list and leaves the open list', async ({
    playerPage,
    registerUser,
    pageAs,
    heldGame,
    endGame,
  }) => {
    await endGame(heldGame);

    await playerPage.goto('/');
    await expect(playerPage.getByRole('link').filter({ hasText: heldGame.name })).toContainText('ENDED');

    const visitor = await pageAs(await registerUser());
    await visitor.goto('/');
    await expect(visitor.getByRole('heading', { name: 'Open games' })).toBeVisible();
    await expect(visitor.getByTestId('browse-games').getByText(heldGame.name)).toHaveCount(0);
  });

  test('cannot be joined from its invite link', async ({
    registerUser,
    pageAs,
    adminUser,
    heldGame,
    endGame,
    inviteCodeOf,
  }) => {
    const code = await inviteCodeOf(adminUser, heldGame.id);
    await endGame(heldGame);
    const visitor: Page = await pageAs(await registerUser());

    await visitor.goto(`/join/${code}`);

    await expect(visitor.getByText('ENDED', { exact: true })).toBeVisible();
    await expect(visitor.getByRole('button', { name: 'Game has ended' })).toBeDisabled();
    await visitor.getByRole('button', { name: 'Find an open game' }).click();
    await expect(visitor.getByRole('heading', { name: 'Your games' })).toBeVisible();
  });

  test('an order sent from a page opened before the end is refused', async ({
    playerPage,
    heldGame,
    endGame,
  }) => {
    await playerPage.goto(`/games/${heldGame.id}`);
    await expect(buy(playerPage)).toBeEnabled();
    await endGame(heldGame);

    await buy(playerPage).click();
    const dialog = tradeDialog(playerPage);
    await dialog.shares.fill('1');
    await dialog.submit('Buy 1 AAPL').click();

    await expect(toast(playerPage, 'Trade failed')).toContainText('Game is ended');
  });

  test('closes the orders still open and gives their cash back, on a page left open', async ({
    playerPage,
    makeGame,
    joinAs,
    placeOrder,
    playerUser,
    endGame,
  }) => {
    const game = await makeGame({ name: uniqueName('finale'), allowLimitOrders: true });
    await joinAs(playerUser, game.id);
    // 5 AAPL at 170 rests under the 180 quote and holds $850.
    await placeOrder(playerUser, game.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      limitPrice: 170,
    });
    await playerPage.goto(`/games/${game.id}`);
    await expect(openOrderRow(playerPage, 'AAPL')).toContainText('@ $170.00');
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$99,150.00');

    await endGame(game);

    // The cancel reaches the owner over the game socket, so nothing is reloaded.
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$100,000.00');
    await expect(banner(playerPage)).toContainText('Trading is closed');
  });
});

