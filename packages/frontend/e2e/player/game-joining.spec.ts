import type { Page } from '@playwright/test';
import { test, expect, uniqueName } from '../fixtures/base';
import { toast } from '../fixtures/arena';

const openGames = (page: Page) => page.getByTestId('browse-games');
const yourGames = (page: Page) => page.getByRole('link');

test.describe('Finding and joining a game', () => {
  test('a public game is listed under Open games and can be joined from there', async ({
    playerPage,
    makeGame,
  }) => {
    const game = await makeGame({ name: uniqueName('open') });

    await playerPage.goto('/');
    const row = openGames(playerPage).getByRole('listitem').filter({ hasText: game.name });
    await expect(row).toContainText('Hosted by e2e-admin. Status active. 1 player. Starting cash $100,000.00.');

    await row.getByRole('button', { name: `Join ${game.name}` }).click();

    await expect(toast(playerPage, `Joined ${game.name}`)).toBeVisible();
    await expect(row).toContainText('Filled');
    // It is now one of the player's own games, and opens as a member.
    const mine = yourGames(playerPage).filter({ hasText: game.name });
    await expect(mine).toContainText('ACTIVE');
    await mine.click();
    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}$`));
    await expect(playerPage.getByText(`DAY 1 / 1 · ${game.name}`)).toBeVisible();
  });

  test('a private game is not listed', async ({ playerPage, makeGame }) => {
    const hidden = await makeGame({ name: uniqueName('private'), visibility: 'private' });
    // Created after it, so the list this one appears in would hold the private one too.
    const listed = await makeGame({ name: uniqueName('open') });

    await playerPage.goto('/');
    await expect(openGames(playerPage).getByText(listed.name)).toBeVisible();
    await expect(openGames(playerPage).getByText(hidden.name)).toHaveCount(0);
  });

  test('a game the player already joined is not offered again', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const joined = await makeGame({ name: uniqueName('mine') });
    const other = await makeGame({ name: uniqueName('open') });
    await joinAs(playerUser, joined.id);

    await playerPage.goto('/');
    await expect(openGames(playerPage).getByText(other.name)).toBeVisible();
    await expect(openGames(playerPage).getByText(joined.name)).toHaveCount(0);
    await expect(yourGames(playerPage).filter({ hasText: joined.name })).toBeVisible();
  });

  test('a new player with no games is told how to get one', async ({ playerPage }) => {
    await playerPage.goto('/');
    await expect(
      playerPage.getByText(
        'No games yet — use the menu to create one or enter an invite code, or join an open game below.',
      ),
    ).toBeVisible();
  });

  test('an invite link shows the game as a ticket and joins a private game', async ({
    playerPage,
    adminUser,
    makeGame,
    inviteCodeOf,
  }) => {
    const game = await makeGame({ name: uniqueName('invite'), visibility: 'private', startingBalance: 25_000 });
    const code = await inviteCodeOf(adminUser, game.id);

    await playerPage.goto(`/join/${code}`);
    await expect(playerPage.getByRole('heading', { name: game.name })).toBeVisible();
    await expect(playerPage.getByText('Hosted by e2e-admin')).toBeVisible();
    await expect(playerPage.getByText(`${code.slice(0, 4)} ${code.slice(4)}`)).toBeVisible();
    await expect(playerPage.getByText('$25,000.00')).toBeVisible();
    await expect(playerPage.getByText('ACTIVE')).toBeVisible();

    await playerPage.getByRole('button', { name: 'Join game' }).click();

    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}$`));
    await expect(playerPage.getByText(`DAY 1 / 1 · ${game.name}`)).toBeVisible();
  });

  test('an invite link in lower case works the same', async ({
    playerPage,
    adminUser,
    makeGame,
    inviteCodeOf,
  }) => {
    const game = await makeGame({ visibility: 'private' });
    const code = await inviteCodeOf(adminUser, game.id);

    await playerPage.goto(`/join/${code.toLowerCase()}`);
    await playerPage.getByRole('button', { name: 'Join game' }).click();
    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}$`));
  });

  test('a member following their own invite link lands straight in the game', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    inviteCodeOf,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    const code = await inviteCodeOf(playerUser, game.id);

    await playerPage.goto(`/join/${code}`);
    await expect(playerPage).toHaveURL(new RegExp(`/games/${game.id}$`));
  });

  test('an invite code that matches no game says so', async ({ playerPage }) => {
    await playerPage.goto('/join/ZZZZ9999');
    await expect(playerPage.getByRole('heading', { name: "This invite isn't valid" })).toBeVisible();
    await playerPage.getByRole('button', { name: 'Back to games' }).click();
    await expect(playerPage.getByRole('heading', { name: 'Your games' })).toBeVisible();
  });

  test('the join-with-code dialog refuses a code that matches no game', async ({ playerPage }) => {
    await playerPage.goto('/');
    await playerPage.getByRole('button', { name: /games menu/i }).click();
    await playerPage.getByRole('menuitem', { name: /join with code/i }).click();
    await playerPage.getByLabel(/invite code/i).fill('ZZZZ9999');
    await playerPage.getByRole('button', { name: /^next$/i }).click();
    await expect(playerPage.getByRole('heading', { name: "This invite isn't valid" })).toBeVisible();
  });

  test('opening a public game by its address offers to join it', async ({ playerPage, makeGame }) => {
    const game = await makeGame();

    await playerPage.goto(`/games/${game.id}`);
    await expect(playerPage.getByText('Join this game?')).toBeVisible();
    await playerPage.getByRole('button', { name: 'Join game' }).click();

    await expect(toast(playerPage, 'Joined')).toBeVisible();
    await expect(playerPage.getByText(`DAY 1 / 1 · ${game.name}`)).toBeVisible();
  });

  test('opening a private game by its address without the code is refused', async ({
    playerPage,
    makeGame,
  }) => {
    const game = await makeGame({ visibility: 'private' });

    await playerPage.goto(`/games/${game.id}`);
    await playerPage.getByRole('button', { name: 'Join game' }).click();

    await expect(toast(playerPage, 'Could not join')).toContainText('This game is private');
    await expect(playerPage.getByText('Join this game?')).toBeVisible();
  });

  test('a signed-out visitor is sent to log in, then on to the invite', async ({
    browser,
    registerUser,
    adminUser,
    makeGame,
    inviteCodeOf,
  }) => {
    const user = await registerUser();
    const game = await makeGame({ name: uniqueName('invite') });
    const code = await inviteCodeOf(adminUser, game.id);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`/join/${code}`);
      await expect(page).toHaveURL(/\/login$/);

      await page.getByLabel(/username/i).fill(user.username);
      await page.getByLabel(/password/i).fill(user.password);
      await page.getByRole('button', { name: 'Sign in' }).click();

      await expect(page).toHaveURL(new RegExp(`/join/${code}$`));
      await expect(page.getByRole('heading', { name: game.name })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('a visitor with no account can register from an invite and still reach it', async ({
    browser,
    adminUser,
    makeGame,
    inviteCodeOf,
  }) => {
    const game = await makeGame({ name: uniqueName('invite') });
    const code = await inviteCodeOf(adminUser, game.id);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`/join/${code}`);
      await page.getByRole('link', { name: 'Register' }).click();
      // The register page is a lazy chunk and the login form stays up while it
      // loads, with fields of the same names.
      await expect(page).toHaveURL(/\/register$/);
      await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
      await page.getByLabel(/username/i).fill(uniqueName('invitee'));
      await page.getByLabel(/password/i).fill('password123');
      await page.getByRole('button', { name: 'Create account' }).click();

      await expect(page).toHaveURL(new RegExp(`/join/${code}$`));
      await page.getByRole('button', { name: 'Join game' }).click();
      await expect(page).toHaveURL(new RegExp(`/games/${game.id}$`));
    } finally {
      await context.close();
    }
  });
});
