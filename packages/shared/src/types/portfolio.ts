/**
 * Where a holding's {@link EnrichedHolding.currentPrice} came from:
 * - `live`: a fresh quote.
 * - `delayed`: a recent cached quote served while the upstream rate-limits
 *   (`StockQuote.stale`). A real market price, to be labelled as delayed.
 * - `unavailable`: no quote could be fetched; the holding is carried at cost.
 */
export type HoldingPriceStatus = 'live' | 'delayed' | 'unavailable';

/** One holding, priced at the latest quote. An element of {@link PlayerPortfolio.holdings}. */
export interface EnrichedHolding {
  symbol: string;
  /** Shares owned, including those committed to open sell orders. */
  quantity: number;
  /**
   * How many of {@link quantity} open sell orders hold. Those shares are still
   * owned and still valued here; only `quantity - reservedQuantity` can be sold
   * or committed to another order.
   */
  reservedQuantity: number;
  /** Weighted-average purchase price per share. */
  avgCostBasis: number;
  /**
   * The quoted market price when {@link priceStatus} is `live` or `delayed`.
   * When `unavailable` it equals {@link avgCostBasis} and is not a price:
   * never show it as one or size an order from it.
   */
  currentPrice: number;
  /**
   * `quantity × currentPrice`, reserved shares included. When `unavailable`
   * it is the carrying value at cost, which keeps {@link PlayerPortfolio.totalValue} whole.
   */
  marketValue: number;
  /** `(currentPrice − avgCostBasis) × quantity`; 0 and meaningless when `unavailable`. */
  unrealizedPnL: number;
  /** Unrealized P&L as a percentage of cost (12.5 means +12.5%); 0 and meaningless when `unavailable`. */
  unrealizedPnLPercent: number;
  /** Whether {@link currentPrice} is a market price, and how fresh. */
  priceStatus: HoldingPriceStatus;
}

/**
 * A player's portfolio: the response of `GET /games/:id/portfolio` and
 * `GET /admin/players/:playerId/portfolio`.
 */
export interface PlayerPortfolio {
  /** Cash the player can spend now; cash held by open buy orders is in {@link reservedCash}. */
  cashBalance: number;
  holdings: EnrichedHolding[];
  /** `cashBalance` + every holding's `marketValue` + {@link reservedCash}. */
  totalValue: number;
  /**
   * Cash that open (`pending` or `working`) buy orders took out of
   * {@link cashBalance} at placement. Already included in {@link totalValue}.
   * Open sells set nothing aside: their shares stay in {@link holdings}.
   */
  reservedCash: number;
}
