import type { Page } from '@playwright/test';
import { test as base, expect, uniqueName, type Game } from '../fixtures/base';
import { holdingRow, openOrderRow, openTrade, panel, portfolioStat, toast, tradeDialog } from '../fixtures/arena';

const test = base.extend<{
  /** A running game with limit orders, in which the player holds 10 AAPL. */
  arena: Game;
}>({
  arena: async ({ makeGame, joinAs, placeOrder, playerUser }, use) => {
    const game = await makeGame({ allowLimitOrders: true });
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

test.describe('While the market is closed', () => {
  test('an order is queued with its cash set aside, and fills when the market opens', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await world.setMarketState('CLOSED');
    await playerPage.goto(`/games/${arena.id}`);
    await expect(playerPage.getByText('MARKET CLOSED')).toBeVisible();

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, /AAPL queued/)).toContainText('next market open');
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();
    await expect(openOrderRow(playerPage, 'AAPL')).toHaveCount(1);
    // 10 shares bought earlier, and 5 more paid for but not delivered.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('10 @ 180.00');
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$97,300.00');
    await expect(portfolioStat(playerPage, 'Value')).toHaveText('$100,000.00');

    await world.setMarketState('REGULAR');

    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @ 180.00', { timeout: 10_000 });
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$97,300.00');
  });

  test('a queued order fills at the opening price, not the one it was placed at', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await world.setMarketState('CLOSED');
    await playerPage.goto(`/games/${arena.id}`);
    await buyAtMarket(playerPage, 5);
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();

    await world.setPrice('AAPL', 170);
    await world.setMarketState('REGULAR');

    // 10 at 180 and 5 at 170 average 176.67; the 50 saved comes back as cash.
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @ 176.67', { timeout: 10_000 });
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$97,350.00');
  });

  test('a queued order can be cancelled, and its cash comes back', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await world.setMarketState('CLOSED');
    await playerPage.goto(`/games/${arena.id}`);
    await buyAtMarket(playerPage, 5);
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$97,300.00');

    await openOrderRow(playerPage, 'AAPL').getByRole('button', { name: '✕ Cancel' }).click();

    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
    await expect(portfolioStat(playerPage, 'Available cash')).toHaveText('$98,200.00');
    // Opening the market now has nothing left to fill.
    await world.setMarketState('REGULAR');
    await playerPage.waitForTimeout(1_500);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('10 @ 180.00');
  });

  test('a resting limit order waits for the open even when its price is met', async ({
    playerPage,
    playerUser,
    arena,
    world,
    serverConfig,
    placeOrder,
  }) => {
    await placeOrder(playerUser, arena.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      limitPrice: 170,
    });
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await world.setMarketState('CLOSED');
    await playerPage.goto(`/games/${arena.id}`);
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();

    await world.setPrice('AAPL', 165);
    // Several worker ticks pass with the limit met and the market shut.
    await playerPage.waitForTimeout(2_000);
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('10 @');

    await world.setMarketState('REGULAR');

    await expect(holdingRow(playerPage, 'AAPL')).toContainText('15 @', { timeout: 10_000 });
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
  });

  test('a server that takes no orders after hours says so', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'disabled');
    await world.setMarketState('CLOSED');
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 5);

    await expect(toast(playerPage, 'Trade failed')).toContainText('Market is closed');
    await expect(tradeDialog(playerPage).root).toBeVisible();
    await expect(panel(playerPage, /^Open Orders/)).toHaveCount(0);
  });

  test('extended hours count as closed unless the server includes them', async ({
    playerPage,
    arena,
    world,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    await world.setMarketState('PRE');
    await playerPage.goto(`/games/${arena.id}`);
    await buyAtMarket(playerPage, 1);
    await expect(toast(playerPage, /AAPL queued/)).toBeVisible();
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();

    await serverConfig.set('MARKET_HOURS_INCLUDE_EXTENDED', true);

    await expect(holdingRow(playerPage, 'AAPL')).toContainText('11 @ 180.00', { timeout: 10_000 });
  });
});

test.describe('Limits, as the player meets them', () => {
  test('one order past the open-order cap is refused with the reason', async ({
    playerPage,
    playerUser,
    arena,
    serverConfig,
    placeOrder,
  }) => {
    await placeOrder(playerUser, arena.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      limitPrice: 100,
    });
    await serverConfig.set('LIMIT_OPEN_ORDERS_PER_PLAYER', 1);
    await serverConfig.set('LIMITS_ENABLED', true);
    await playerPage.goto(`/games/${arena.id}`);

    await openTrade(playerPage, 'BUY');
    const dialog = tradeDialog(playerPage);
    await dialog.typePill('Limit').click();
    await dialog.shares.fill('1');
    await dialog.price('Limit price').fill('90');
    await dialog.submit('Buy 1 AAPL').click();

    await expect(toast(playerPage, 'Trade failed')).toContainText(/open orders?.*limit|limit.*open orders?/i);
    await expect(panel(playerPage, 'Open Orders · 1')).toBeVisible();
  });

  test('a market order still goes through at the open-order cap', async ({
    playerPage,
    playerUser,
    arena,
    serverConfig,
    placeOrder,
  }) => {
    await placeOrder(playerUser, arena.id, {
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      limitPrice: 100,
    });
    await serverConfig.set('LIMIT_OPEN_ORDERS_PER_PLAYER', 1);
    await serverConfig.set('LIMITS_ENABLED', true);
    await playerPage.goto(`/games/${arena.id}`);

    await buyAtMarket(playerPage, 2);

    await expect(holdingRow(playerPage, 'AAPL')).toContainText('12 @ 180.00');
  });

  test('a second game in the same week is refused, with when to try again', async ({
    playerPage,
    serverConfig,
  }) => {
    await serverConfig.set('LIMIT_GAMES_CREATED_PER_WEEK', 1);
    await serverConfig.set('LIMITS_ENABLED', true);
    await playerPage.goto('/');

    const createGame = async (name: string) => {
      await playerPage.getByRole('button', { name: /games menu/i }).click();
      await playerPage.getByRole('menuitem', { name: /new game/i }).click();
      const dialog = playerPage.getByRole('dialog', { name: 'New game' });
      const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString().slice(0, 16);
      await dialog.getByLabel(/^name$/i).fill(name);
      await dialog.getByLabel(/^start$/i).fill(at(-60_000));
      await dialog.getByLabel(/^end$/i).fill(at(3_600_000));
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      return dialog;
    };

    const first = uniqueName('weekly');
    await createGame(first);
    await expect(playerPage.getByRole('link').filter({ hasText: first })).toBeVisible();

    const second = uniqueName('weekly');
    const dialog = await createGame(second);

    const refusal = toast(playerPage, 'Limit reached');
    await expect(refusal).toContainText(/You can try again/);
    // The player is new, and is told that is why the limit is what it is.
    await expect(refusal).toContainText(/New accounts have lower limits/);
    await expect(dialog).toBeVisible();
    await expect(playerPage.getByRole('link').filter({ hasText: second })).toHaveCount(0);
  });

  test('registration from a network at its daily cap explains itself', async ({
    page,
    registerUser,
    serverConfig,
  }) => {
    // The cap counts accounts already made from this address today.
    await registerUser();
    await serverConfig.set('LIMIT_REGISTRATIONS_PER_IP_PER_DAY', 1);
    await serverConfig.set('LIMITS_ENABLED', true);

    await page.goto('/register');
    await page.getByLabel(/username/i).fill(uniqueName('late'));
    await page.getByLabel(/password/i).fill('password123');
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.getByText(/registration limit reached.*You can try again/i)).toBeVisible();
    await expect(page).toHaveURL(/\/register$/);
  });
});

test.describe('Session', () => {
  test('an expired access token is renewed behind the page, which keeps working', async ({
    playerPage,
    arena,
  }) => {
    await playerPage.goto(`/games/${arena.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toBeVisible();

    // What an expired token looks like from the browser: the next call is 401.
    let rejected = false;
    await playerPage.route('**/api/games', async (route) => {
      if (rejected) return route.continue();
      rejected = true;
      await route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
    });
    const refresh = playerPage.waitForResponse((res) => res.url().endsWith('/api/auth/refresh'));
    await playerPage.getByRole('link', { name: 'Games', exact: true }).click();

    expect((await refresh).status()).toBe(200);
    await expect(playerPage.getByRole('link').filter({ hasText: arena.name })).toBeVisible();
    await expect(playerPage).toHaveURL(/\/$/);
  });

  test('when the session cannot be renewed the player is sent to log in', async ({
    playerPage,
    arena,
  }) => {
    await playerPage.goto(`/games/${arena.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toBeVisible();

    await playerPage.context().clearCookies();
    await playerPage.route('**/api/games', (route) =>
      route.fulfill({ status: 401, json: { error: 'Unauthorized' } }),
    );
    await playerPage.getByRole('link', { name: 'Games', exact: true }).click();

    await expect(playerPage).toHaveURL(/\/login$/);
    await expect(playerPage.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });

  test('a reload keeps the player signed in', async ({ playerPage, arena }) => {
    await playerPage.goto(`/games/${arena.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toBeVisible();

    await playerPage.reload();

    await expect(holdingRow(playerPage, 'AAPL')).toBeVisible();
    await expect(playerPage).toHaveURL(new RegExp(`/games/${arena.id}$`));
  });
});

test.describe('Registration errors', () => {
  test('a username that is taken is refused', async ({ page, registerUser }) => {
    const existing = await registerUser();

    await page.goto('/register');
    await page.getByLabel(/username/i).fill(existing.username);
    await page.getByLabel(/password/i).fill('password123');
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.getByText('Username already taken')).toBeVisible();
    await expect(page).toHaveURL(/\/register$/);
  });

  test('a short username or password is caught before anything is sent', async ({ page }) => {
    const sent: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/auth/register')) sent.push(req.url());
    });

    await page.goto('/register');
    await page.getByLabel(/username/i).fill('ab');
    await page.getByLabel(/password/i).fill('short');
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.getByText('3-30 characters')).toBeVisible();
    await expect(page.getByText('Minimum 8 characters')).toBeVisible();
    expect(sent).toEqual([]);
  });

  test('the login form asks for both fields', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.getByText('Required')).toHaveCount(2);
    await expect(page).toHaveURL(/\/login$/);
  });
});
