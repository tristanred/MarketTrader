import { test, expect, bearer } from './base';
import { priceOf } from './mock-prices';

// Guards the harness itself: if `world` or `serverConfig` stop working, every
// spec that leans on them fails for a reason that has nothing to do with it.
test.describe('world and serverConfig fixtures', () => {
  test('world.setPrice changes the quote the API serves', async ({ apiClient, playerUser, world }) => {
    await world.setPrice('AAPL', 191.25);
    const res = await apiClient.get('/stocks/AAPL', { headers: bearer(playerUser) });
    expect((await res.json()).price).toBe(191.25);
  });

  test('world.setPrice can say which session printed the price', async ({ apiClient, playerUser, world }) => {
    await world.setPrice('AAPL', 191.25, 'POST');
    const res = await apiClient.get('/stocks/AAPL', { headers: bearer(playerUser) });
    expect(await res.json()).toMatchObject({ price: 191.25, priceSession: 'POST' });
  });

  test('the price is back to its default in the next test', async ({ apiClient, playerUser }) => {
    const res = await apiClient.get('/stocks/AAPL', { headers: bearer(playerUser) });
    expect((await res.json()).price).toBe(priceOf('AAPL'));
  });

  test('world.setMarketState changes the session', async ({ apiClient, world }) => {
    expect((await (await apiClient.get('/market/status')).json()).state).toBe('REGULAR');
    await world.setMarketState('CLOSED');
    expect((await (await apiClient.get('/market/status')).json()).state).toBe('CLOSED');
  });

  test('serverConfig.set overrides a live option until the test ends', async ({
    apiClient,
    adminUser,
    serverConfig,
  }) => {
    await serverConfig.set('MARKET_HOURS_MODE', 'pending');
    const res = await apiClient.get('/admin/config', { headers: bearer(adminUser) });
    const entries = (await res.json()).entries as Array<{ key: string; effectiveValue: unknown }>;
    expect(entries.find((e) => e.key === 'MARKET_HOURS_MODE')?.effectiveValue).toBe('pending');
  });

  test('the override is gone in the next test', async ({ apiClient, adminUser }) => {
    const res = await apiClient.get('/admin/config', { headers: bearer(adminUser) });
    const entries = (await res.json()).entries as Array<{ key: string; effectiveValue: unknown }>;
    expect(entries.find((e) => e.key === 'MARKET_HOURS_MODE')?.effectiveValue).toBe('instant');
  });
});
