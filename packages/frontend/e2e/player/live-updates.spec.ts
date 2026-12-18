import type { Page, WebSocketRoute } from '@playwright/test';
import { test, expect, bearer } from '../fixtures/base';
import { holdingRow, panel, portfolioStat } from '../fixtures/arena';

/** Both live sockets: the per-game one and the app-wide indices one. */
const LIVE_SOCKETS = /\/api\/(games\/[^/]+|ws)\/live$/;

const pill = (page: Page, label: 'LIVE' | 'RECONNECTING' | 'OFFLINE · RECONNECT') =>
  page.getByText(label, { exact: true });

/**
 * Puts the test between the page and the server's sockets. While `down`, a
 * new socket is closed as soon as it opens, as a dead proxy would; `drop`
 * closes the ones already open.
 */
async function controlSockets(page: Page) {
  const open = new Set<WebSocketRoute>();
  const link = { down: false };
  await page.routeWebSocket(LIVE_SOCKETS, (ws) => {
    if (link.down) {
      void ws.close({ code: 1011, reason: 'e2e: link down' });
      return;
    }
    ws.connectToServer();
    open.add(ws);
    ws.onClose(() => {
      open.delete(ws);
    });
  });
  return {
    link,
    drop: async () => {
      await Promise.all([...open].map((ws) => ws.close({ code: 1011, reason: 'e2e: dropped' })));
      open.clear();
    },
  };
}

test.describe('Live updates', () => {
  test('a price move reaches the open page without a reload', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    placeOrder,
    world,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });

    await playerPage.goto(`/games/${game.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('$1,800.00');
    await expect(pill(playerPage, 'LIVE')).toBeVisible();

    await world.setPrice('AAPL', 189);

    // The server pushes prices every 5 s.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('$1,890.00', { timeout: 12_000 });
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('5.00%');
    await expect(portfolioStat(playerPage, 'Value')).toHaveText('$100,090.00');
  });

  test('an order the admin fills leaves the open-orders list and becomes a holding', async ({
    playerPage,
    playerUser,
    adminUser,
    apiClient,
    makeGame,
    joinAs,
    placeOrder,
  }) => {
    const game = await makeGame({ allowLimitOrders: true });
    await joinAs(playerUser, game.id);
    const order = await placeOrder(playerUser, game.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      limitPrice: 50,
    });

    await playerPage.goto(`/games/${game.id}`);
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();
    await expect(holdingRow(playerPage, 'AAPL')).toHaveCount(0);

    const forced = await apiClient.post(`/admin/trades/${order.id}/force-execute`, {
      headers: bearer(adminUser),
      data: {},
    });
    expect(forced.ok(), `force-execute: ${forced.status()} ${await forced.text()}`).toBeTruthy();

    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
    await expect(holdingRow(playerPage, 'AAPL')).toBeVisible();
  });

  test('a dropped socket reconnects by itself and prices keep arriving', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    placeOrder,
    world,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    const sockets = await controlSockets(playerPage);

    await playerPage.goto(`/games/${game.id}`);
    await expect(pill(playerPage, 'LIVE')).toBeVisible();

    await sockets.drop();

    await expect(pill(playerPage, 'RECONNECTING')).toBeVisible();
    await expect(pill(playerPage, 'LIVE')).toBeVisible({ timeout: 10_000 });
    // The new socket has to subscribe again, or it is live in name only.
    await world.setPrice('AAPL', 189);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('$1,890.00', { timeout: 12_000 });
  });

  test('after ten failed attempts the pill becomes a retry button, and retrying reconnects', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    const sockets = await controlSockets(playerPage);
    await playerPage.clock.install();

    await playerPage.goto(`/games/${game.id}`);
    await expect(pill(playerPage, 'LIVE')).toBeVisible();

    sockets.link.down = true;
    await sockets.drop();
    await expect(pill(playerPage, 'RECONNECTING')).toBeVisible();

    // Ten attempts with a backoff that tops out at 30 s: minutes of waiting,
    // walked through on the page's clock.
    const retry = playerPage.getByRole('button', { name: 'OFFLINE · RECONNECT' });
    await expect(async () => {
      await playerPage.clock.runFor(31_000);
      await expect(retry).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 30_000 });

    sockets.link.down = false;
    await retry.click();

    await expect(pill(playerPage, 'LIVE')).toBeVisible({ timeout: 10_000 });
  });

  test('the games list keeps its indices socket open without errors', async ({ playerPage }) => {
    const socketErrors: string[] = [];
    playerPage.on('console', (message) => {
      if (message.type() === 'error' && /websocket/i.test(message.text())) {
        socketErrors.push(message.text());
      }
    });

    await playerPage.goto('/');

    await expect(pill(playerPage, 'LIVE')).toBeVisible();
    expect(socketErrors).toEqual([]);
  });
});
