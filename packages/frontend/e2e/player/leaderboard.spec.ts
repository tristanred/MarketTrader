import type { Page } from '@playwright/test';
import { test, expect, uniqueName, type UserSession, type Game } from '../fixtures/base';
import { panel } from '../fixtures/arena';

type Race = { game: Game; leader: UserSession; middle: UserSession; last: UserSession };

/** The "1ST · GOLD"-style step of the podium. */
const podiumStep = (page: Page, label: string) =>
  page.getByText(label, { exact: true }).locator('..');

test.describe('Leaderboard', () => {
  let race: Race;

  // Three players in a game of their own. With AAPL gone from 180 to 198, the
  // one holding 100 shares is worth $101,800, the one holding 50 $100,900, and
  // the one who bought a single share at the new price is still at $100,000.
  test.beforeEach(async ({ registerUser, makeGame, joinAs, placeOrder, world }) => {
    const leader = await registerUser({ username: uniqueName('lead') });
    const middle = await registerUser({ username: uniqueName('mid') });
    const last = await registerUser({ username: uniqueName('cash') });
    const game = await makeGame({ name: uniqueName('race'), owner: leader });
    await joinAs(middle, game.id);
    await joinAs(last, game.id);
    await placeOrder(leader, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 100 });
    await placeOrder(middle, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 50 });
    await world.setPrice('AAPL', 198);
    // Standings are valued at the price the server last fetched, which the
    // poller refreshes every 5 s. A trade fetches it now.
    await placeOrder(last, game.id, { symbol: 'AAPL', direction: 'buy', quantity: 1 });
    race = { game, leader, middle, last };
  });

  test('the arena panel ranks players by portfolio value and pins the viewer', async ({ pageAs }) => {
    const page = await pageAs(race.middle);
    await page.goto(`/games/${race.game.id}`);

    const board = panel(page, 'Leaderboard');
    await expect(board).toContainText('top 3 of 3');
    const rows = board.getByRole('listitem');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText(race.leader.username);
    await expect(rows.nth(0)).toContainText('$101,800');
    await expect(rows.nth(1)).toContainText(race.middle.username);
    await expect(rows.nth(1)).toContainText('$100,900');
    await expect(rows.nth(2)).toContainText(race.last.username);
    await expect(rows.nth(2)).toContainText('$100,000');
    await expect(rows.nth(1)).toHaveAttribute('data-current-user', 'true');

    const pinned = board.locator('div[data-current-user="true"]');
    await expect(pinned).toContainText('#02');
    await expect(pinned).toContainText(`▸ ${race.middle.username}`);
  });

  test("another player's trade re-ranks the open page without a reload", async ({
    pageAs,
    placeOrder,
    world,
  }) => {
    const page = await pageAs(race.middle);
    await page.goto(`/games/${race.game.id}`);
    const board = panel(page, 'Leaderboard');
    const rows = board.getByRole('listitem');
    await expect(rows.nth(2)).toContainText(race.last.username);

    // The player in last place makes $5,000 on 100 MSFT and passes everyone.
    await world.setPrice('MSFT', 100);
    await placeOrder(race.last, race.game.id, { symbol: 'MSFT', direction: 'buy', quantity: 100 });
    await world.setPrice('MSFT', 150);
    await placeOrder(race.last, race.game.id, { symbol: 'MSFT', direction: 'buy', quantity: 1 });

    await expect(rows.nth(0)).toContainText(race.last.username);
    await expect(rows.nth(0)).toContainText('$105,000');
    await expect(rows.nth(1)).toContainText(race.leader.username);
    await expect(rows.nth(2)).toContainText(race.middle.username);
    await expect(board.locator('div[data-current-user="true"]')).toContainText('#03');
  });

  test('the leaderboard page of a game left open shows the standings last pushed', async ({
    pageAs,
    placeOrder,
    world,
  }) => {
    const page = await pageAs(race.middle);
    await page.goto(`/games/${race.game.id}`);
    await expect(panel(page, 'Leaderboard').getByRole('listitem')).toHaveCount(3);

    await world.setPrice('MSFT', 100);
    await placeOrder(race.last, race.game.id, { symbol: 'MSFT', direction: 'buy', quantity: 100 });
    await world.setPrice('MSFT', 150);
    await placeOrder(race.last, race.game.id, { symbol: 'MSFT', direction: 'buy', quantity: 1 });
    await expect(panel(page, 'Leaderboard').getByRole('listitem').nth(0)).toContainText('$105,000');

    await panel(page, 'Leaderboard').getByRole('link', { name: /full view/i }).click();
    await expect(podiumStep(page, '1ST · GOLD')).toContainText(race.last.username);
    await expect(panel(page, 'Your row')).toContainText('#3');
  });

  test('the history range chips switch one at a time', async ({ pageAs }) => {
    const page = await pageAs(race.middle);
    await page.goto(`/games/${race.game.id}`);
    const board = panel(page, 'Leaderboard');

    const chip = (label: string) => board.getByRole('button', { name: label, exact: true });
    await chip('5D').click();
    await expect(chip('5D')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip('1D')).toHaveAttribute('aria-pressed', 'false');
    await chip('ALL').click();
    await expect(chip('ALL')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip('5D')).toHaveAttribute('aria-pressed', 'false');
  });

  test('Full view opens the leaderboard page: podium, standings and the viewer card', async ({
    pageAs,
  }) => {
    const page = await pageAs(race.middle);
    await page.goto(`/games/${race.game.id}`);
    await panel(page, 'Leaderboard').getByRole('link', { name: /full view/i }).click();

    await expect(page).toHaveURL(new RegExp(`/games/${race.game.id}/leaderboard$`));
    await expect(page.getByRole('heading', { name: `${race.game.name} — Leaderboard` })).toBeVisible();
    await expect(page.getByText('3 players · starting balance $100,000 · status active')).toBeVisible();

    const gold = podiumStep(page, '1ST · GOLD');
    await expect(gold).toContainText(race.leader.username);
    await expect(gold).toContainText('$101,800');
    await expect(gold).toContainText('+1.80%');
    const silver = podiumStep(page, '2ND · SILVER');
    await expect(silver).toContainText(race.middle.username);
    await expect(silver).toContainText('+0.90%');
    const bronze = podiumStep(page, '3RD · BRONZE');
    await expect(bronze).toContainText(race.last.username);
    await expect(bronze).toContainText('$100,000');

    const rows = page.getByRole('table').getByRole('row');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText(`01${race.leader.username}$101,800+1.80%`);
    // Cash is what the 100 shares at 180 left behind.
    await expect(rows.nth(1)).toContainText('$82,000');
    await expect(rows.nth(2)).toContainText(`02${race.middle.username} (you)$100,900`);
    await expect(rows.nth(3)).toContainText(`03${race.last.username}$100,000`);

    const you = panel(page, 'Your row');
    await expect(you).toContainText('#2');
    await expect(you).toContainText('of 3');
    await expect(you).toContainText('$100,900');
    await expect(you).toContainText('+0.90%');
    await expect(you).toContainText('−$900');

    await expect(
      page.getByRole('img', { name: 'Player portfolio values over the requested time range' }),
    ).toBeVisible();
    await expect(panel(page, 'Portfolio race')).toContainText('3 series');
  });

  test('the leader has nobody to catch', async ({ pageAs }) => {
    const page = await pageAs(race.leader);
    await page.goto(`/games/${race.game.id}/leaderboard`);

    const you = panel(page, 'Your row');
    await expect(you).toContainText('#1');
    await expect(you).toContainText('Δ to next');
    await expect(you).toContainText('−$0');
  });

  test('the breadcrumb leads back to the game', async ({ pageAs }) => {
    const page = await pageAs(race.last);
    await page.goto(`/games/${race.game.id}/leaderboard`);

    const crumb = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumb).toContainText('Leaderboard');
    await crumb.getByRole('link', { name: race.game.name }).click();
    await expect(page).toHaveURL(new RegExp(`/games/${race.game.id}$`));
  });

  test("someone who is not in the game cannot see its leaderboard", async ({ playerPage }) => {
    await playerPage.goto(`/games/${race.game.id}/leaderboard`);
    await expect(playerPage.getByRole('heading', { name: 'Game not found' })).toBeVisible();
    await playerPage.getByRole('link', { name: /back to games/i }).click();
    await expect(playerPage.getByRole('heading', { name: 'Your games' })).toBeVisible();
  });
});
