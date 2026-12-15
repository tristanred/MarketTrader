import type { Page } from '@playwright/test';
import { test, expect, bearer } from '../fixtures/base';

// The e2e server runs LLM_PROVIDER=mock (ADR-021): the feature is on, and each
// test scripts what "the model" answers. The off state — no button, 503 — needs
// a server with no LLM at all, so the server and component suites cover it.

/**
 * A symbol no other test (or earlier attempt of this one) has analysed. A
 * result is cached per symbol for a day and shared by every user, so reusing
 * one would serve the cache instead of calling the scripted model.
 */
function freshSymbol(): string {
  const letters = Array.from(crypto.getRandomValues(new Uint8Array(4)), (n) =>
    String.fromCharCode(65 + (n % 26)),
  );
  return `Q${letters.join('')}`;
}

const SELL_ANSWER = {
  verdict: 'SELL',
  confidence: 81,
  summary: 'Scripted summary: margins are falling and the valuation is stretched.',
  bullPoints: ['Scripted bull point: a large cash position'],
  bearPoints: ['Scripted bear point: revenue is shrinking'],
};

const analyzeButton = (page: Page) => page.getByRole('button', { name: 'Analyze', exact: true });
const panel = (page: Page, symbol: string) => page.getByRole('region', { name: `${symbol} analysis` });

test.describe('Stock analysis', () => {
  test('API: both routes require a session', async ({ apiClient }) => {
    expect((await apiClient.get('/stocks/AAPL/analysis/status')).status()).toBe(401);
    expect((await apiClient.post('/stocks/AAPL/analysis')).status()).toBe(401);
  });

  test('API: status reports the feature on', async ({ apiClient, playerUser }) => {
    const res = await apiClient.get(`/stocks/${freshSymbol()}/analysis/status`, {
      headers: bearer(playerUser),
    });
    expect(res.status()).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true, available: true, cached: false });
  });

  test('UI: Analyze shows a loading state, then the verdict with both cases', async ({
    playerPage,
    world,
  }) => {
    const symbol = freshSymbol();
    await world.queueAnalysis({ answer: SELL_ANSWER, delayMs: 1500 });

    await playerPage.goto(`/symbols/${symbol}`);
    await analyzeButton(playerPage).click();

    const result = panel(playerPage, symbol);
    await expect(result.getByRole('status')).toHaveText(
      `Analyzing ${symbol}… this can take up to a minute.`,
    );
    await expect(playerPage.getByRole('button', { name: 'Analyzing…' })).toBeDisabled();

    await expect(result.getByText('SELL', { exact: true })).toBeVisible();
    await expect(result.getByText('High confidence')).toBeVisible();
    await expect(result.getByText(SELL_ANSWER.summary)).toBeVisible();
    await expect(result.getByText(SELL_ANSWER.bullPoints[0]!)).toBeVisible();
    await expect(result.getByText(SELL_ANSWER.bearPoints[0]!)).toBeVisible();
    await expect(result.getByText('Analyzed just now')).toBeVisible();
    await expect(result.getByText(/AI-generated from market data at \$100\.00\. Not financial advice\./)).toBeVisible();
    await expect(result.getByText(/Model: vendor\/backing-model:free/)).toBeVisible();
  });

  test('UI: an analysis already made is free to view, for another player too', async ({
    playerPage,
    pageAs,
    registerUser,
    world,
  }) => {
    const symbol = freshSymbol();
    await world.queueAnalysis({ answer: SELL_ANSWER });
    await playerPage.goto(`/symbols/${symbol}`);
    await analyzeButton(playerPage).click();
    await expect(panel(playerPage, symbol).getByText('SELL', { exact: true })).toBeVisible();

    // If the second view called the model it would get this failure instead.
    await world.queueAnalysis({ error: 'UPSTREAM_ERROR' });
    const otherPage = await pageAs(await registerUser());
    await otherPage.goto(`/symbols/${symbol}`);
    await expect(otherPage.getByText('Already analyzed — free to view')).toBeVisible();
    await analyzeButton(otherPage).click();
    await expect(panel(otherPage, symbol).getByText(SELL_ANSWER.summary)).toBeVisible();
  });

  test('UI: a failed generation shows an inline error; retrying at once meets the cooldown', async ({
    playerPage,
    world,
  }) => {
    const symbol = freshSymbol();
    await world.queueAnalysis({ error: 'UPSTREAM_ERROR' });

    await playerPage.goto(`/symbols/${symbol}`);
    await analyzeButton(playerPage).click();

    const result = panel(playerPage, symbol);
    await expect(result.getByRole('alert')).toHaveText(
      "Couldn't generate an analysis. This didn't use one of your analyses.",
    );

    // The server refuses the same symbol for a minute after a failure, so the
    // retry is answered with the wait instead of a second model call.
    await result.getByRole('button', { name: 'Try again' }).click();
    await expect(result.getByRole('alert')).toHaveText(
      /^Analysis is temporarily unavailable\. Try again in (1 minute|\d+ seconds)\.$/,
    );
    await expect(result.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  });

  test('UI: output the server cannot validate is reported as a failure, not rendered', async ({
    playerPage,
    world,
  }) => {
    const symbol = freshSymbol();
    await world.queueAnalysis({ answer: { verdict: 'MOON', summary: '<b>trust me</b>' } });

    await playerPage.goto(`/symbols/${symbol}`);
    await analyzeButton(playerPage).click();

    const result = panel(playerPage, symbol);
    await expect(result.getByRole('alert')).toContainText("Couldn't generate an analysis.");
    await expect(playerPage.getByText('MOON')).toHaveCount(0);
  });

  test('UI: the panel can be dismissed', async ({ playerPage, world }) => {
    const symbol = freshSymbol();
    await world.queueAnalysis({ answer: SELL_ANSWER });
    await playerPage.goto(`/symbols/${symbol}`);
    await analyzeButton(playerPage).click();

    const result = panel(playerPage, symbol);
    await expect(result.getByText('SELL', { exact: true })).toBeVisible();
    await result.getByRole('button', { name: 'Dismiss analysis' }).click();
    await expect(result).toHaveCount(0);
  });

  test('UI: Analyze also works from the quote window inside a game', async ({
    playerPage,
    makeGame,
    joinAs,
    placeOrder,
    playerUser,
    world,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    // Holding AAPL makes it the arena's selected symbol.
    await placeOrder(playerUser, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 1 });
    await world.queueAnalysis({ answer: SELL_ANSWER });

    await playerPage.goto(`/games/${game.id}`);
    await playerPage.getByRole('button', { name: 'AAPL details' }).click();
    const dialog = playerPage.getByRole('dialog', { name: /quote information/i });
    await dialog.getByRole('button', { name: 'Analyze', exact: true }).click();

    // AAPL is shared by the whole run: whichever attempt gets here first
    // generates it and every later one views the same cached result.
    const result = dialog.getByRole('region', { name: 'AAPL analysis' });
    await expect(result.getByText('SELL', { exact: true })).toBeVisible();
    await expect(result.getByText(SELL_ANSWER.summary)).toBeVisible();
  });
});
