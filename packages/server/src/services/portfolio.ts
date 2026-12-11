import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import { StockProviderError } from '../providers/index.js';
import { computeUnrealizedPnL } from './trade.js';
import { orderIsOpen } from './open-order.js';
import type { EnrichedHolding, HoldingPriceStatus, PlayerPortfolio } from '@markettrader/shared';

/**
 * Builds the enriched portfolio view for a single game-player. Quotes every held
 * symbol and labels each holding's `priceStatus`; a holding whose quote fails
 * with a {@link StockProviderError} is carried at cost and marked `unavailable`.
 * Any other error propagates. The caller checks membership first.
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
    holdings.map(async (h): Promise<EnrichedHolding> => {
      const avgCostBasis = Number(h.avgCostBasis);
      let currentPrice = avgCostBasis;
      let priceStatus: HoldingPriceStatus = 'unavailable';
      try {
        const quote = await provider.getQuote(h.symbol);
        currentPrice = quote.price;
        priceStatus = quote.stale === true ? 'delayed' : 'live';
      } catch (err) {
        // Every provider maps an upstream failure (outage, rate limit, unknown
        // symbol) to StockProviderError, so that alone means "no quote right
        // now". Anything else is a bug or a broken database, and hiding it
        // behind a cost-basis figure would hide it from everyone.
        if (!(err instanceof StockProviderError)) throw err;
      }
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
        priceStatus,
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
        orderIsOpen(),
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
