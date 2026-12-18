import type { Page } from '@playwright/test';
import { test, expect, uniqueName, forgetInviteCode } from '../fixtures/base';
import { toast } from '../fixtures/arena';

async function openGameInfo(page: Page, gameId: string, gameName: string) {
  await page.goto(`/games/${gameId}`);
  await page.getByRole('button', { name: 'Game info' }).click();
  const dialog = page.getByRole('dialog', { name: gameName });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('Game info', () => {
  test("shows the game's terms to a member", async ({ playerPage, playerUser, makeGame, joinAs }) => {
    const game = await makeGame({ name: uniqueName('terms'), startingBalance: 50_000 });
    await joinAs(playerUser, game.id);

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await expect(dialog.getByText('ACTIVE')).toBeVisible();
    await expect(dialog.getByText('$50,000.00')).toBeVisible();
    // The host and the player.
    await expect(dialog.getByText('Players').locator('..')).toContainText('2');
    await expect(dialog.getByText('PUBLIC')).toBeVisible();
    await expect(dialog.getByText('Listed in open games for everyone.')).toBeVisible();
  });

  test('copies an invite link that opens the game', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
    inviteCodeOf,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    const code = await inviteCodeOf(playerUser, game.id);
    await playerPage.context().grantPermissions(['clipboard-read', 'clipboard-write']);

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await expect(dialog.getByText(code)).toBeVisible();
    await dialog.getByRole('button', { name: 'Copy' }).click();

    await expect(dialog.getByRole('button', { name: 'Copied' })).toBeVisible();
    await expect(toast(playerPage, 'Invite link copied')).toBeVisible();
    const copied = await playerPage.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(`${new URL(playerPage.url()).origin}/join/${code}`);
  });

  test('says how to copy the link by hand when the browser blocks the clipboard', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    await playerPage.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: () => Promise.reject(new Error('blocked')) },
      });
    });

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await dialog.getByRole('button', { name: 'Copy' }).click();

    await expect(toast(playerPage, 'Copy the link by hand')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy' })).toBeVisible();
  });

  test('a game from before invite links can have one created', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);
    forgetInviteCode(game.id);

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await expect(dialog.getByText('This game predates invite links. Create one to share it.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Create invite link' }).click();

    await expect(dialog.getByRole('button', { name: 'Copy' })).toBeVisible();
    await expect(dialog.getByText(/\/join\/$/)).toBeVisible();
    await expect(dialog.getByText('This game predates invite links.')).toHaveCount(0);
  });

  test('the host can take the game off the open list and put it back', async ({
    playerPage,
    playerUser,
    registerUser,
    pageAs,
    makeGame,
  }) => {
    const game = await makeGame({ name: uniqueName('hosted'), owner: playerUser });
    const visitor = await pageAs(await registerUser());
    const listing = visitor.getByTestId('browse-games').getByText(game.name);
    await visitor.goto('/');
    await expect(listing).toBeVisible();

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await dialog.getByRole('button', { name: 'Make private' }).click();

    await expect(toast(playerPage, 'Game is now private')).toBeVisible();
    await expect(dialog.getByText('PRIVATE')).toBeVisible();
    await expect(dialog.getByText('Hidden from open games. Reachable by invite link only.')).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('heading', { name: 'Open games' })).toBeVisible();
    await expect(listing).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Make public' }).click();

    await expect(toast(playerPage, 'Game is now public')).toBeVisible();
    await expect(dialog.getByText('PUBLIC')).toBeVisible();
    await visitor.reload();
    await expect(listing).toBeVisible();
  });

  test('a member who is not the host cannot change visibility', async ({
    playerPage,
    playerUser,
    makeGame,
    joinAs,
  }) => {
    const game = await makeGame();
    await joinAs(playerUser, game.id);

    const dialog = await openGameInfo(playerPage, game.id, game.name);
    await expect(dialog.getByText('PUBLIC')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /make (private|public)/i })).toHaveCount(0);
  });
});
