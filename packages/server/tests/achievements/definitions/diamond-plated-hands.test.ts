import { describe, it, expect } from 'vitest';
import { makeAchievementHarness } from '../../helpers/achievement-harness.js';
import diamondPlatedHands from '../../../src/achievements/definitions/diamond-plated-hands.js';

describe('achievement: diamond-plated-hands', () => {
  it('unlocks when a position is closed green after surviving a 25% drawdown', async () => {
    const h = await makeAchievementHarness(diamondPlatedHands);
    // No marks row exists here, as after a real full close: the trough the
    // position recorded reaches the handler on the event alone.
    await h.dispatch({
      type: 'position.closed',
      gameId: h.gameId,
      gamePlayerId: h.gamePlayerId,
      symbol: 'AAPL',
      quantity: 1,
      realizedPnl: 10,
      realizedPnlPct: 0.1,
      holdDurationMs: 7 * 24 * 60 * 60 * 1000,
      fullyClosed: true,
      troughPnlPct: -0.25,
      closedAt: '2026-05-27T00:00:00.000Z',
    });
    expect(await h.isUnlocked()).toBe(true);
  });

  it('does not unlock when the position closes red, whatever it survived', async () => {
    const h = await makeAchievementHarness(diamondPlatedHands);
    await h.dispatch({
      type: 'position.closed',
      gameId: h.gameId,
      gamePlayerId: h.gamePlayerId,
      symbol: 'AAPL',
      quantity: 1,
      realizedPnl: -10,
      realizedPnlPct: -0.1,
      holdDurationMs: 7 * 24 * 60 * 60 * 1000,
      fullyClosed: true,
      troughPnlPct: -0.25,
      closedAt: '2026-05-27T00:00:00.000Z',
    });
    expect(await h.isUnlocked()).toBe(false);
  });

  it('does not unlock for a position that recorded no marks', async () => {
    const h = await makeAchievementHarness(diamondPlatedHands);
    await h.dispatch({
      type: 'position.closed',
      gameId: h.gameId,
      gamePlayerId: h.gamePlayerId,
      symbol: 'AAPL',
      quantity: 1,
      realizedPnl: 10,
      realizedPnlPct: 0.1,
      holdDurationMs: 7 * 24 * 60 * 60 * 1000,
      fullyClosed: true,
      troughPnlPct: null,
      closedAt: '2026-05-27T00:00:00.000Z',
    });
    expect(await h.isUnlocked()).toBe(false);
  });

  it('does not unlock when the trough was only -10%', async () => {
    const h = await makeAchievementHarness(diamondPlatedHands);
    await h.dispatch({
      type: 'position.closed',
      gameId: h.gameId,
      gamePlayerId: h.gamePlayerId,
      symbol: 'MSFT',
      quantity: 1,
      realizedPnl: 10,
      realizedPnlPct: 0.1,
      holdDurationMs: 7 * 24 * 60 * 60 * 1000,
      fullyClosed: true,
      troughPnlPct: -0.1,
      closedAt: '2026-05-27T00:00:00.000Z',
    });
    expect(await h.isUnlocked()).toBe(false);
  });
});
