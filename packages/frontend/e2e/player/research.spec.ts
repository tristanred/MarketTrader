import type { Page } from '@playwright/test';
import { test, expect, uniqueName } from '../fixtures/base';
import { holdingRow, toast, tradeDialog } from '../fixtures/arena';

const overlay = (page: Page) => page.getByRole('dialog', { name: 'Search symbol' });
const result = (page: Page, symbol: string) =>
  overlay(page).getByRole('button', { name: new RegExp(`^${symbol}\\b`) });

/** Loads the games list and waits for the shell, which owns the Ctrl+K listener. */
async function openGamesList(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your games' })).toBeVisible();
}

async function openSearch(page: Page): Promise<void> {
  await page.keyboard.press('Control+k');
  await expect(overlay(page)).toBeVisible();
}

test.describe('Symbol search', () => {
  test('Ctrl+K finds a symbol from anywhere and opens its page', async ({ playerPage }) => {
    await openGamesList(playerPage);
    await openSearch(playerPage);

    await overlay(playerPage).getByRole('searchbox').fill('nv');
    await result(playerPage, 'NVDA').click();

    await expect(playerPage).toHaveURL(/\/symbols\/NVDA$/);
    await expect(playerPage.getByText('950.00').first()).toBeVisible();
  });

  test('the keyboard alone is enough: arrows move, Enter picks', async ({ playerPage }) => {
    await openGamesList(playerPage);
    await openSearch(playerPage);
    const search = overlay(playerPage).getByRole('searchbox');

    // "A" matches several symbols; the second is one arrow down.
    await search.fill('A');
    const options = overlay(playerPage).getByRole('listitem');
    await expect(options.first()).toBeVisible();
    const second = (await options.nth(1).innerText()).split(/\s/)[0]!;
    await search.press('ArrowDown');
    await search.press('Enter');

    await expect(playerPage).toHaveURL(new RegExp(`/symbols/${second}$`));
  });

  test('says when nothing matches', async ({ playerPage }) => {
    await openGamesList(playerPage);
    await openSearch(playerPage);

    await overlay(playerPage).getByRole('searchbox').fill('ZZZZZ');

    await expect(overlay(playerPage)).toContainText('No matches.');
  });

  test('Escape closes the search', async ({ playerPage }) => {
    await openGamesList(playerPage);
    await openSearch(playerPage);

    await playerPage.keyboard.press('Escape');

    await expect(overlay(playerPage)).toHaveCount(0);
  });

  test('inside a game it changes the quote on screen instead of leaving the game', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.goto(`/games/${game.id}`);
    await expect(playerPage.getByText('No symbol selected')).toBeVisible();

    await openSearch(playerPage);
    await overlay(playerPage).getByRole('searchbox').fill('TSLA');
    await result(playerPage, 'TSLA').click();

    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}$`));
    await expect(playerPage.getByRole('button', { name: 'TSLA details' })).toBeVisible();
  });
});

test.describe('Symbol page', () => {
  test('a lower-case address shows the same symbol', async ({ playerPage }) => {
    await playerPage.goto('/symbols/msft');
    await expect(playerPage.getByText('MSFT').first()).toBeVisible();
    await expect(playerPage.getByText('420.00').first()).toBeVisible();
  });

  test('an address that cannot be a symbol goes back to the games list', async ({ playerPage }) => {
    await playerPage.goto('/symbols/not%20a%20symbol');
    await expect(playerPage).toHaveURL(/\/$/);
    await expect(playerPage.getByRole('heading', { name: 'Your games' })).toBeVisible();
  });

  test('offers no trade button to a player with no running game', async ({ playerPage }) => {
    await playerPage.goto('/symbols/AAPL');
    await expect(playerPage.getByText('180.00').first()).toBeVisible();
    await expect(playerPage.getByRole('button', { name: /^Trade AAPL/ })).toHaveCount(0);
  });

  test('trades straight into the one game the player is in', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame({ name: uniqueName('solo') });
    await joinAs(playerUser, game.id);
    await playerPage.goto('/symbols/AAPL');

    await playerPage.getByRole('button', { name: new RegExp(`^Trade AAPL.*${game.name}`) }).click();
    const dialog = tradeDialog(playerPage);
    await dialog.shares.fill('3');
    await dialog.submit('Buy 3 AAPL').click();

    await expect(toast(playerPage, /bought|order|filled/i)).toBeVisible();
    await playerPage.goto(`/games/${game.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('3 @ 180.00');
  });

  test('asks which game when the player is in several', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const first = await makeGame({ name: uniqueName('alpha') });
    const second = await makeGame({ name: uniqueName('beta') });
    await joinAs(playerUser, first.id);
    await joinAs(playerUser, second.id);
    await playerPage.goto('/symbols/AAPL');

    await playerPage.getByRole('button', { name: /^Trade AAPL.*2 GAMES/ }).click();
    await playerPage.getByRole('menuitem', { name: new RegExp(second.name) }).click();
    const dialog = tradeDialog(playerPage);
    await dialog.shares.fill('2');
    await dialog.submit('Buy 2 AAPL').click();
    await expect(dialog.root).toHaveCount(0);

    await playerPage.goto(`/games/${second.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toContainText('2 @ 180.00');
    await playerPage.goto(`/games/${first.id}`);
    await expect(holdingRow(playerPage, 'AAPL')).toHaveCount(0);
  });
});

test.describe('Version page', () => {
  test('is public, and shows the browser build next to the server build', async ({ page }) => {
    await page.goto('/version');

    await expect(page.getByRole('status')).toContainText(
      'Development build — versions are not comparable.',
    );
    await expect(page.getByRole('region', { name: 'Browser' })).toContainText('Version');
    await expect(page.getByRole('region', { name: 'Server' })).toContainText('Commit');
    await expect(page.getByRole('region', { name: 'Server' })).not.toContainText('Unavailable');
  });

  test('says so when the server does not answer', async ({ page }) => {
    await page.route('**/api/version', (route) => route.abort());

    await page.goto('/version');

    await expect(page.getByRole('status')).toContainText('The server did not respond.', {
      timeout: 15_000,
    });
    await expect(page.getByRole('region', { name: 'Server' })).toContainText('Unavailable');
  });

  test('leads a signed-out visitor back to the login page', async ({ page }) => {
    await page.goto('/version');
    await page.getByRole('link', { name: /back to markettrader/i }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});
