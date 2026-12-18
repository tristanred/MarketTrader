import type { Page } from '@playwright/test';
import { test, expect, uniqueName } from '../fixtures/base';
import { openOrderRow, panel } from '../fixtures/arena';

/** Events about one player's orders and fills; the server sends them to that player only. */
const PRIVATE_EVENTS = ['order_placed', 'order_cancelled', 'order_triggered', 'trade_executed', 'portfolio_changed'];

/**
 * Records the `event` of every frame the page's game socket receives from now
 * on. Call it before the page opens the game: a socket is announced once.
 */
function recordGameEvents(page: Page): string[] {
  const events: string[] = [];
  page.on('websocket', (socket) => {
    if (!/\/games\/[^/]+\/live/.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as { event?: unknown };
      if (typeof frame.event === 'string') events.push(frame.event);
    });
  });
  return events;
}

// What one player does with their orders is not the other players' business:
// rivals see it only as the standings it moves.
test.describe('Order privacy', () => {
  test("another player's orders and fills never reach this page, only the standings they move", async ({
    registerUser,
    makeGame,
    joinAs,
    pageAs,
    placeOrder,
    apiClient,
  }) => {
    const viewer = await registerUser({ username: uniqueName('viewer') });
    const rival = await registerUser({ username: uniqueName('rival') });
    const game = await makeGame({ name: uniqueName('private'), allowLimitOrders: true });
    await joinAs(viewer, game.id);
    await joinAs(rival, game.id);

    const page = await pageAs(viewer);
    const events = recordGameEvents(page);
    await page.goto(`/games/${game.id}`);
    const rivalRow = panel(page, 'Leaderboard').getByRole('listitem').filter({ hasText: rival.username });
    await expect(rivalRow).toBeVisible();

    // The rival places a resting order, cancels it, then fills a market order.
    const resting = await placeOrder(rival, game.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      limitPrice: 170,
    });
    const cancel = await apiClient.delete(`/games/${game.id}/trades/${resting.id}`, {
      headers: { Authorization: `Bearer ${rival.accessToken}` },
    });
    expect(cancel.ok(), `cancel: ${cancel.status()} ${await cancel.text()}`).toBeTruthy();
    await placeOrder(rival, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });

    // The fill's leaderboard arrives after anything else the fill sent, so
    // once it is here every frame the rival caused has been recorded.
    await expect.poll(() => events, { timeout: 10_000 }).toContain('leaderboard_update');
    expect(events.filter((event) => PRIVATE_EVENTS.includes(event))).toEqual([]);
    await expect(panel(page, /^Open Orders/)).toHaveCount(0);
    await expect(panel(page, 'Activity')).not.toContainText('AAPL');
  });

  test("the player's own order does reach their other open page", async ({
    makeGame,
    joinAs,
    playerUser,
    playerPage,
    placeOrder,
  }) => {
    const game = await makeGame({ name: uniqueName('own'), allowLimitOrders: true });
    await joinAs(playerUser, game.id);
    const events = recordGameEvents(playerPage);
    await playerPage.goto(`/games/${game.id}`);
    await expect(panel(playerPage, 'Leaderboard')).toBeVisible();

    await placeOrder(playerUser, game.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      limitPrice: 170,
    });

    await expect(openOrderRow(playerPage, 'AAPL')).toContainText('@ $170.00');
    expect(events).toContain('order_placed');
  });
});
