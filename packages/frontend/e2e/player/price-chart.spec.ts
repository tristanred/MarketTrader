import { test, expect } from '../fixtures/base';
import { chartInk, chartOption, panel, selectSymbol } from '../fixtures/arena';

test.describe('Price chart', () => {
  test('UI: the selected symbol is drawn as candles, as a line and as an area', async ({
    playerPage,
    makeGame,
    joinAs,
    playerUser,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await selectSymbol(playerPage, 'AAPL');
    await expect(panel(playerPage, 'Chart · AAPL')).toBeVisible();

    // Candles are the default: rising bars in one colour, falling in the other.
    await expect(chartOption(playerPage, 'Candles')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => chartInk(playerPage, 'up')).toBeGreaterThan(0);
    await expect.poll(() => chartInk(playerPage, 'down')).toBeGreaterThan(0);

    // A line has one colour, so the falling candles' ink is gone.
    await chartOption(playerPage, 'Line').click();
    await expect(chartOption(playerPage, 'Line')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => chartInk(playerPage, 'down')).toBe(0);
    await expect.poll(() => chartInk(playerPage, 'up')).toBeGreaterThan(0);
    const underTheLine = await chartInk(playerPage, 'up', 'faint');

    // An area is that line with a translucent fill beneath it.
    await chartOption(playerPage, 'Area').click();
    await expect(chartOption(playerPage, 'Area')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => chartInk(playerPage, 'up', 'faint')).toBeGreaterThan(underTheLine);
  });

  test('UI: the volume bars come and go with the Volume button', async ({
    playerPage,
    makeGame,
    joinAs,
    playerUser,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await selectSymbol(playerPage, 'AAPL');
    // A line leaves the translucent ink to the volume bars alone.
    await chartOption(playerPage, 'Line').click();

    const volumeInk = async () =>
      (await chartInk(playerPage, 'up', 'faint')) + (await chartInk(playerPage, 'down', 'faint'));

    await expect(chartOption(playerPage, 'Volume')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(volumeInk).toBeGreaterThan(0);
    const shown = await volumeInk();

    await chartOption(playerPage, 'Volume').click();
    await expect(chartOption(playerPage, 'Volume')).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(volumeInk).toBeLessThan(shown / 2);

    await chartOption(playerPage, 'Volume').click();
    await expect.poll(volumeInk).toBeGreaterThan(shown / 2);
  });

  test("UI: a player's fills and average cost are drawn on the chart, and My trades hides them", async ({
    playerPage,
    makeGame,
    joinAs,
    placeOrder,
    playerUser,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 10 });
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'sell', quantity: 5 });
    await playerPage.goto(`/games/${game.id}`);
    await selectSymbol(playerPage, 'AAPL');
    // On a line chart the sell marker (an arrow and "S 5") is the only solid
    // ink in the falling colour, and the average-cost line has a colour of its own.
    await chartOption(playerPage, 'Line').click();

    await expect(chartOption(playerPage, 'My trades')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => chartInk(playerPage, 'down')).toBeGreaterThan(0);
    await expect.poll(() => chartInk(playerPage, 'avgCost')).toBeGreaterThan(0);

    await chartOption(playerPage, 'My trades').click();
    await expect(chartOption(playerPage, 'My trades')).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => chartInk(playerPage, 'down')).toBe(0);
    await expect.poll(() => chartInk(playerPage, 'avgCost')).toBe(0);
  });
});
