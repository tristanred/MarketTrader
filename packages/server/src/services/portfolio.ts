import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import { computeUnrealizedPnL } from './trade.js';
import type { PlayerPortfolio } from '@markettrader/shared';

/**
 * Builds the enriched portfolio view for a single game-player. Fetches a live
 * quote for every held symbol; falls back to cost basis when a quote fetch fails.
 *
 * Caller is responsible for fetching the game-player row first (membership /
 * permission checks vary by endpoint).
 */
export async function loadPlayerPortfolio(
  db: Db,
  provider: StockProvider,
  gamePlayerId: string,
  cashBalance: number,
): Promise<PlayerPortfolio> {
  const { portfolios, trades } = schema;

  const holdings = await db
    .select()
    .from(portfolios)
    .where(eq(portfolios.gamePlayerId, gamePlayerId));

  const enrichedHoldings = await Promise.all(
    holdings.map(async (h) => {
      let currentPrice = Number(h.avgCostBasis);
      try {
        const quote = await provider.getQuote(h.symbol);
        currentPrice = quote.price;
      } catch {
        // Fall back to cost basis if quote fetch fails
      }
      const avgCostBasis = Number(h.avgCostBasis);
      const marketValue = h.quantity * currentPrice;
      const unrealizedPnL = computeUnrealizedPnL(h.quantity, avgCostBasis, currentPrice);
      const unrealizedPnLPercent =
        avgCostBasis !== 0 ? ((currentPrice - avgCostBasis) / avgCostBasis) * 100 : 0;
      return {
        symbol: h.symbol,
        quantity: h.quantity,
        reservedQuantity: h.reservedQuantity,
        avgCostBasis,
        currentPrice,
        marketValue,
        unrealizedPnL,
        unrealizedPnLPercent,
      };
    }),
  );

  // Buys only. An open sell's shares never leave `holdings` above, so they
  // are already valued there; adding them here would count them twice.
  const openBuys = await db
    .select({ reservedCash: trades.reservedCash })
    .from(trades)
    .where(
      and(
        eq(trades.gamePlayerId, gamePlayerId),
        inArray(trades.status, ['pending', 'working']),
        eq(trades.direction, 'buy'),
      ),
    );
  const reservedCash = openBuys.reduce((sum, o) => sum + Number(o.reservedCash ?? 0), 0);

  const totalValue =
    cashBalance +
    enrichedHoldings.reduce((sum, h) => sum + h.marketValue, 0) +
    reservedCash;

  return { cashBalance, holdings: enrichedHoldings, totalValue, reservedCash };
}
