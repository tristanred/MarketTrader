import type { EnrichedHolding, GameStatus, PlayerPortfolio } from '@markettrader/shared';

/** Where a {@link CurrentPrice} came from, in precedence order. */
export type PriceSource = 'live' | 'quote' | 'details' | 'portfolio';

/**
 * The prices a caller already holds for one symbol. Every field is optional:
 * pass only what the component fetched — this module never asks for more.
 */
export interface PriceInputs {
  /** Latest WebSocket tick (`liveStore.pricesBySymbol`). */
  live?: number | undefined;
  /** REST quote (`useStockQuote`). */
  quote?: number | undefined;
  /** REST details (`useStockDetails`). */
  details?: number | undefined;
}

export interface CurrentPrice {
  value: number;
  source: PriceSource;
}

/** The player's position in one symbol, valued at the view's {@link CurrentPrice}. */
export interface Position {
  /** Shares owned, including those open sell orders hold. */
  owned: number;
  /** Shares open sell orders hold; still owned and still valued. */
  reserved: number;
  /** Shares that can go into a new sell order: `owned − reserved`. */
  available: number;
  avgCost: number;
  /** `owned × price`, reserved shares included. */
  marketValue: number;
  unrealizedPnL: number;
  /** Percent of cost (12.5 means +12.5%); 0 when the cost basis is 0. */
  unrealizedPnLPercent: number;
}

/** "My position and the current price for symbol X", from every source joined once. */
export interface PositionView {
  /** Null only when no source priced the symbol and the player holds none of it. */
  price: CurrentPrice | null;
  /** Null when the player holds none of the symbol. */
  position: Position | null;
}

/**
 * The one precedence rule: the live tick, then the REST quote, then REST
 * details, then the price the server valued the holding at. The first source
 * present wins, whatever its value.
 */
export function resolveCurrentPrice(
  prices: PriceInputs,
  holding?: EnrichedHolding,
): CurrentPrice | null {
  return resolveQuotedPrice(prices) ?? (holding ? portfolioPrice(holding) : null);
}

/**
 * Join a holding (or none) with the caller's prices into a {@link PositionView}.
 * P&L follows the server's formula (`computeUnrealizedPnL`), so at the
 * portfolio price the result equals the row the server sent.
 */
export function derivePositionView(
  holding: EnrichedHolding | undefined,
  prices: PriceInputs,
): PositionView {
  return holding ? valueHolding(holding, prices) : { price: resolveQuotedPrice(prices), position: null };
}

/**
 * {@link derivePositionView} for a holding the caller already has, so neither
 * field can be null: the holding's own server price is the last resort.
 */
export function valueHolding(
  holding: EnrichedHolding,
  prices: PriceInputs,
): { price: CurrentPrice; position: Position } {
  const price = resolveQuotedPrice(prices) ?? portfolioPrice(holding);
  const { quantity: owned, reservedQuantity: reserved, avgCostBasis: avgCost } = holding;
  return {
    price,
    position: {
      owned,
      reserved,
      // The server keeps 0 ≤ reserved ≤ owned (a CHECK on `portfolios`).
      available: owned - reserved,
      avgCost,
      marketValue: owned * price.value,
      unrealizedPnL: (price.value - avgCost) * owned,
      unrealizedPnLPercent: avgCost !== 0 ? ((price.value - avgCost) / avgCost) * 100 : 0,
    },
  };
}

function resolveQuotedPrice({ live, quote, details }: PriceInputs): CurrentPrice | null {
  if (live !== undefined) return { value: live, source: 'live' };
  if (quote !== undefined) return { value: quote, source: 'quote' };
  if (details !== undefined) return { value: details, source: 'details' };
  return null;
}

function portfolioPrice(holding: EnrichedHolding): CurrentPrice {
  return { value: holding.currentPrice, source: 'portfolio' };
}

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

/**
 * The server's `totalValue` re-valued at live ticks. That total already holds
 * cash and the cash open buys reserved (Business Rule 6), so only each held
 * symbol's market value is swapped for its value at the live price.
 */
export function liveTotalValue(
  portfolio: PlayerPortfolio,
  livePrices: Readonly<Record<string, { price: number } | undefined>>,
): number {
  return portfolio.holdings.reduce((total, h) => {
    const live = livePrices[h.symbol]?.price;
    return live === undefined ? total : total - h.marketValue + valueHolding(h, { live }).position.marketValue;
  }, portfolio.totalValue);
}
