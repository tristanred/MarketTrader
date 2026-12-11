import type { EnrichedHolding, GameStatus, PlayerPortfolio } from '@markettrader/shared';

/** Where a {@link MarketPrice} came from, in tie-break order. */
export type PriceSource = 'live' | 'quote' | 'details' | 'portfolio';

/** A price a caller fetched. A WebSocket tick, `StockQuote` and `StockDetails` all fit. */
export interface QuotedPrice {
  /** Undefined when the response carried no price (details may not). */
  price?: number | undefined;
  /** The server answered from its cache while the upstream rate-limited. */
  stale?: boolean | undefined;
  /** Epoch ms when this browser received the price, never a server time. Absent counts as oldest. */
  observedAt?: number | undefined;
}

/**
 * The prices a caller already holds for one symbol. Every field is optional:
 * pass only what the component fetched — this module never asks for more.
 */
export interface PriceInputs {
  /** Latest WebSocket tick (`liveStore.pricesBySymbol`). */
  live?: QuotedPrice | undefined;
  /** REST quote (`useStockQuote`). */
  quote?: QuotedPrice | undefined;
  /** REST details (`useStockDetails`). */
  details?: QuotedPrice | undefined;
  /**
   * The portfolio query's `dataUpdatedAt`: when the holding's server price was
   * received. Absent counts as oldest, so that price then only fills in for the others.
   */
  portfolioObservedAt?: number | undefined;
}

/** A quoted market price. Never a cost basis standing in for one. */
export interface MarketPrice {
  value: number;
  source: PriceSource;
  /** A recent cached quote rather than a fresh one; show it labelled "Delayed". */
  delayed: boolean;
}

interface PositionShares {
  /** Shares owned, including those open sell orders hold. */
  owned: number;
  /** Shares open sell orders hold; still owned and still valued. */
  reserved: number;
  /** Shares that can go into a new sell order: `owned − reserved`. */
  available: number;
  avgCost: number;
}

/**
 * The player's position in one symbol. `valuedAt: 'market'` is valued at the
 * view's {@link MarketPrice}. `valuedAt: 'cost'` has no market price at all:
 * `value` is the carrying value `owned × avgCost` and there is no P&L.
 */
export type Position = PositionShares &
  (
    | {
        valuedAt: 'market';
        /** `owned × price`, reserved shares included. */
        value: number;
        unrealizedPnL: number;
        /** Percent of cost (12.5 means +12.5%); 0 when the cost basis is 0. */
        unrealizedPnLPercent: number;
      }
    | { valuedAt: 'cost'; value: number; unrealizedPnL: null; unrealizedPnLPercent: null }
  );

/** "My position and the current price for symbol X", from every source joined once. */
export interface PositionView {
  /** Null when no source holds a market price, including a holding carried at cost. */
  price: MarketPrice | null;
  /** Null when the player holds none of the symbol. */
  position: Position | null;
}

/**
 * The one precedence rule: of the live tick, REST quote, REST details and the
 * holding's server price, the most recently observed wins, ties in that order.
 * The server price takes part only if the server quoted it (`priceStatus` other than `unavailable`).
 */
export function resolveMarketPrice(prices: PriceInputs, holding?: EnrichedHolding): MarketPrice | null {
  const portfolio = holding ? portfolioPrice(holding) : null;
  let best: { price: MarketPrice; observedAt: number } | null = null;
  // Tie-break order; a later candidate must be strictly newer to win.
  for (const [input, source] of [
    [prices.live, 'live'],
    [prices.quote, 'quote'],
    [prices.details, 'details'],
    [portfolio && { ...portfolio, observedAt: prices.portfolioObservedAt }, 'portfolio'],
  ] as const) {
    if (input?.price === undefined) continue;
    const observedAt = input.observedAt ?? -Infinity;
    if (best && observedAt <= best.observedAt) continue;
    best = { price: { value: input.price, source, delayed: input.stale === true }, observedAt };
  }
  return best?.price ?? null;
}

/**
 * Join a holding (or none) with the caller's prices into a {@link PositionView}.
 * P&L follows the server's formula (`computeUnrealizedPnL`), so at the
 * portfolio price the result equals the row the server sent.
 */
export function derivePositionView(holding: EnrichedHolding | undefined, prices: PriceInputs): PositionView {
  return holding ? valueHolding(holding, prices) : { price: resolveMarketPrice(prices), position: null };
}

/** {@link derivePositionView} for a holding the caller already has, so the position is never null. */
export function valueHolding(
  holding: EnrichedHolding,
  prices: PriceInputs,
): { price: MarketPrice | null; position: Position } {
  const price = resolveMarketPrice(prices, holding);
  const { quantity: owned, reservedQuantity: reserved, avgCostBasis: avgCost } = holding;
  // The server keeps 0 ≤ reserved ≤ owned (a CHECK on `portfolios`).
  const shares = { owned, reserved, available: owned - reserved, avgCost };
  if (!price) {
    return {
      price,
      position: { ...shares, valuedAt: 'cost', value: owned * avgCost, unrealizedPnL: null, unrealizedPnLPercent: null },
    };
  }
  return {
    price,
    position: {
      ...shares,
      valuedAt: 'market',
      value: owned * price.value,
      unrealizedPnL: (price.value - avgCost) * owned,
      unrealizedPnLPercent: avgCost !== 0 ? ((price.value - avgCost) / avgCost) * 100 : 0,
    },
  };
}

function portfolioPrice(holding: EnrichedHolding): QuotedPrice | null {
  if (holding.priceStatus === 'unavailable') return null;
  return { price: holding.currentPrice, stale: holding.priceStatus === 'delayed' };
}

/** The portfolio's holding in `symbol`, if any. */
export function findHolding(
  portfolio: PlayerPortfolio | undefined,
  symbol: string | null | undefined,
): EnrichedHolding | undefined {
  if (!portfolio || !symbol) return undefined;
  return portfolio.holdings.find((h) => h.symbol === symbol);
}

/** Business Rule 5: the server accepts trades only while the game is `active`. */
export function canTradeIn(status: GameStatus | undefined): boolean {
  return status === 'active';
}

type LivePrices = Readonly<Record<string, QuotedPrice | undefined>>;

/**
 * The server's `totalValue` re-valued at live ticks. That total already holds
 * cash and the cash open buys reserved (Business Rule 6), so only each held
 * symbol's market value is swapped for its value at whichever of the tick and
 * the server price was observed later (`portfolioObservedAt`: the portfolio query's `dataUpdatedAt`).
 */
export function liveTotalValue(
  portfolio: PlayerPortfolio,
  livePrices: LivePrices,
  portfolioObservedAt?: number,
): number {
  return portfolio.holdings.reduce((total, h) => {
    const live = livePrices[h.symbol];
    if (live?.price === undefined) return total;
    return total - h.marketValue + valueHolding(h, { live, portfolioObservedAt }).position.value;
  }, portfolio.totalValue);
}

/**
 * How many holdings have no market price and are carried at cost: the server
 * had no quote and no live tick has priced them since. Without `livePrices`,
 * counts what the server's own totals carry at cost. Takes no observation time:
 * recency picks among prices, and a holding at cost has none to pick.
 */
export function holdingsAtCost(portfolio: PlayerPortfolio | undefined, livePrices: LivePrices = {}): number {
  if (!portfolio) return 0;
  return portfolio.holdings.filter((h) => valueHolding(h, { live: livePrices[h.symbol] }).position.valuedAt === 'cost')
    .length;
}
