import { defineAchievement } from '../define.js';

/**
 * Boolean unlock: close a position green (realized pnl ≥ 0) after the
 * position's trough dropped to -20% or worse during the hold. The trough
 * travels on the event: the marks row of a fully closed position is already
 * gone when this runs.
 */
export default defineAchievement({
  key: 'diamond-plated-hands',
  name: 'Diamond-Plated Hands',
  description: 'Close a position green after surviving a 20%+ drawdown while holding it.',
  rarity: 'legendary',
  icon: 'gem',
  category: 'pnl',
  target: 1,
  events: ['position.closed'],
  async onEvent(event, ctx) {
    if (event.realizedPnlPct < 0) return;
    if (event.troughPnlPct != null && event.troughPnlPct <= -0.2) {
      await ctx.unlock(event.gamePlayerId);
    }
  },
});
