import type { Locator, Page } from '@playwright/test';
import { test as base, expect, bearer, type Game } from '../fixtures/base';
import { panel } from '../fixtures/arena';

const test = base.extend<{
  /** A running game the player has joined. */
  arena: Game;
  /** Creates a watchlist for the player through the API. */
  makeWatchlist: (name: string, symbols?: string[]) => Promise<void>;
}>({
  arena: async ({ makeGame, joinAs, playerUser }, use) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await use(game);
  },
  makeWatchlist: async ({ apiClient, playerUser }, use) => {
    await use(async (name, symbols = []) => {
      const created = await apiClient.post('/watchlists', {
        headers: bearer(playerUser),
        data: { name },
      });
      expect(created.ok(), `create list: ${created.status()} ${await created.text()}`).toBeTruthy();
      const { id } = (await created.json()) as { id: string };
      for (const symbol of symbols) {
        const added = await apiClient.post(`/watchlists/${id}/items`, {
          headers: bearer(playerUser),
          data: { symbol },
        });
        expect(added.ok(), `add ${symbol}: ${added.status()} ${await added.text()}`).toBeTruthy();
      }
    });
  },
});

const watchlist = (page: Page) => panel(page, /watchlist/i);
const row = (page: Page, symbol: string) =>
  watchlist(page).getByRole('listitem').filter({ hasText: symbol });
/** The header button naming the active list; it opens the list menu. */
const listSwitcher = (page: Page, activeName: string) =>
  watchlist(page).getByRole('button', { name: activeName, exact: true });
const listMenu = (page: Page) => watchlist(page).getByRole('menu');

/** Opens the list menu whichever list is active, and picks `name` from it. */
async function switchTo(page: Page, name: string): Promise<void> {
  await watchlist(page).locator('button[aria-haspopup="menu"]').click();
  await listMenu(page).getByRole('menuitem', { name }).click();
  await expect(listSwitcher(page, name)).toBeVisible();
}

async function addSymbol(page: Page, symbol: string): Promise<void> {
  await watchlist(page).getByRole('button', { name: '+ ADD' }).click();
  const search = watchlist(page).getByRole('searchbox', { name: 'Symbol search' });
  await search.fill(symbol);
  await watchlist(page).getByRole('button', { name: new RegExp(`^${symbol}\\b`) }).click();
  await expect(row(page, symbol)).toBeVisible();
}

async function createList(page: Page, activeName: string, name: string): Promise<void> {
  await listSwitcher(page, activeName).click();
  await listMenu(page).getByRole('menuitem', { name: '+ New list' }).click();
  const field = watchlist(page).getByPlaceholder('Name...');
  await field.fill(name);
  await field.press('Enter');
  await expect(listSwitcher(page, name)).toBeVisible();
}

function noteField(page: Page, symbol: string): Locator {
  return page.getByRole('textbox', { name: `Note for ${symbol}` });
}

test.describe('Watchlist panel', () => {
  test('the first symbol a player adds creates a Default list', async ({ playerPage, arena }) => {
    await playerPage.goto(`/games/${arena.id}`);
    await expect(listSwitcher(playerPage, 'No list')).toBeVisible();
    await expect(watchlist(playerPage)).toContainText('Watchlist is empty.');

    await addSymbol(playerPage, 'AAPL');

    await expect(listSwitcher(playerPage, 'Default')).toBeVisible();
    await expect(watchlist(playerPage).getByRole('button', { name: '+ ADD' })).toBeVisible();
  });

  test('a watched symbol shows its live price', async ({ playerPage, arena, world }) => {
    await world.setPrice('MSFT', 412.5);
    await playerPage.goto(`/games/${arena.id}`);

    await addSymbol(playerPage, 'MSFT');

    // Prices reach the row over the socket, on the server's next 5 s push.
    await expect(row(playerPage, 'MSFT')).toContainText('412.50', { timeout: 12_000 });
  });

  test('Escape leaves add mode without adding anything', async ({ playerPage, arena }) => {
    await playerPage.goto(`/games/${arena.id}`);
    await watchlist(playerPage).getByRole('button', { name: '+ ADD' }).click();
    await expect(watchlist(playerPage)).toContainText('Add to watchlist');

    await playerPage.keyboard.press('Escape');

    await expect(watchlist(playerPage)).toContainText('Watchlist is empty.');
    await expect(listSwitcher(playerPage, 'No list')).toBeVisible();
  });

  test('picking a watched symbol makes it the quote on screen', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech', ['AAPL', 'MSFT']);
    await playerPage.goto(`/games/${arena.id}`);

    await watchlist(playerPage).getByRole('button', { name: 'Select MSFT' }).click();

    await expect(playerPage.getByRole('button', { name: 'MSFT details' })).toBeVisible();
  });

  test('a player can keep several lists and switch between them', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await playerPage.goto(`/games/${arena.id}`);
    await expect(row(playerPage, 'AAPL')).toBeVisible();

    await createList(playerPage, 'Tech', 'Autos');
    await expect(watchlist(playerPage)).toContainText('Watchlist is empty.');
    await addSymbol(playerPage, 'TSLA');

    await switchTo(playerPage, 'Tech');

    await expect(row(playerPage, 'AAPL')).toBeVisible();
    await expect(row(playerPage, 'TSLA')).toHaveCount(0);
  });

  test('a list can be renamed', async ({ playerPage, arena, makeWatchlist }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await playerPage.goto(`/games/${arena.id}`);

    await listSwitcher(playerPage, 'Tech').click();
    await listMenu(playerPage).getByRole('button', { name: 'Rename Tech' }).click();
    await listMenu(playerPage).getByRole('textbox').fill('Big tech');
    await listMenu(playerPage).getByRole('button', { name: 'Save rename' }).click();

    await expect(listMenu(playerPage).getByRole('menuitem', { name: 'Big tech' })).toBeVisible();
    await expect(listSwitcher(playerPage, 'Big tech')).toBeVisible();
    await expect(row(playerPage, 'AAPL')).toBeVisible();
  });

  test('renaming a list to a name already in use is refused', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech');
    await makeWatchlist('Autos');
    await playerPage.goto(`/games/${arena.id}`);
    await switchTo(playerPage, 'Tech');

    await listSwitcher(playerPage, 'Tech').click();
    await listMenu(playerPage).getByRole('button', { name: 'Rename Tech' }).click();
    await listMenu(playerPage).getByRole('textbox').fill('Autos');
    await listMenu(playerPage).getByRole('textbox').press('Enter');

    await expect(listMenu(playerPage)).toContainText('A watchlist with that name already exists');
  });

  test('deleting a list asks first, and falls back to another list', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await makeWatchlist('Autos', ['TSLA']);
    await playerPage.goto(`/games/${arena.id}`);
    await switchTo(playerPage, 'Tech');

    await listSwitcher(playerPage, 'Tech').click();
    await listMenu(playerPage).getByRole('button', { name: 'Delete Tech' }).click();
    await expect(listMenu(playerPage)).toContainText('Delete “Tech”?');
    await listMenu(playerPage).getByRole('button', { name: 'No' }).click();
    await expect(listMenu(playerPage).getByRole('menuitem', { name: 'Tech' })).toBeVisible();

    await listMenu(playerPage).getByRole('button', { name: 'Delete Tech' }).click();
    await listMenu(playerPage).getByRole('button', { name: 'Yes' }).click();

    await expect(listMenu(playerPage).getByRole('menuitem', { name: 'Tech' })).toHaveCount(0);
    await expect(listSwitcher(playerPage, 'Autos')).toBeVisible();
    await expect(row(playerPage, 'TSLA')).toBeVisible();
  });

  test('a note is saved as it is typed and is there after a reload', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await playerPage.goto(`/games/${arena.id}`);

    await row(playerPage, 'AAPL').hover();
    await playerPage.getByRole('button', { name: 'Add note for AAPL' }).click();
    await noteField(playerPage, 'AAPL').fill('Earnings on the 28th. Trim above 200.');
    await expect(playerPage.getByRole('status').filter({ hasText: /^Saved$/ })).toBeVisible();
    await playerPage.getByRole('button', { name: 'Close note' }).click();

    await playerPage.reload();

    await playerPage.getByRole('button', { name: 'Edit note for AAPL' }).click();
    await expect(noteField(playerPage, 'AAPL')).toHaveValue('Earnings on the 28th. Trim above 200.');
  });

  test('closing a note right after typing still saves it', async ({
    playerPage,
    arena,
    makeWatchlist,
  }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await playerPage.goto(`/games/${arena.id}`);

    await row(playerPage, 'AAPL').hover();
    await playerPage.getByRole('button', { name: 'Add note for AAPL' }).click();
    await noteField(playerPage, 'AAPL').fill('Closed in a hurry.');
    await playerPage.getByRole('button', { name: 'Close note' }).click();

    await expect(playerPage.getByRole('button', { name: 'Edit note for AAPL' })).toBeVisible();
    await playerPage.reload();
    await playerPage.getByRole('button', { name: 'Edit note for AAPL' }).click();
    await expect(noteField(playerPage, 'AAPL')).toHaveValue('Closed in a hurry.');
  });

  test('clearing a note removes it', async ({ playerPage, arena, makeWatchlist }) => {
    await makeWatchlist('Tech', ['AAPL']);
    await playerPage.goto(`/games/${arena.id}`);
    await row(playerPage, 'AAPL').hover();
    await playerPage.getByRole('button', { name: 'Add note for AAPL' }).click();
    await noteField(playerPage, 'AAPL').fill('Temporary.');
    await playerPage.getByRole('button', { name: 'Close note' }).click();
    await expect(playerPage.getByRole('button', { name: 'Edit note for AAPL' })).toBeVisible();

    await playerPage.getByRole('button', { name: 'Edit note for AAPL' }).click();
    await noteField(playerPage, 'AAPL').fill('');
    await playerPage.getByRole('button', { name: 'Close note' }).click();

    await row(playerPage, 'AAPL').hover();
    await expect(playerPage.getByRole('button', { name: 'Add note for AAPL' })).toBeVisible();
    await expect(playerPage.getByRole('button', { name: 'Edit note for AAPL' })).toHaveCount(0);
  });
});
