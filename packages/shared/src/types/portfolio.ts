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
  /** Latest quote; the cost basis when no quote could be fetched. */
  currentPrice: number;
  /** `quantity × currentPrice`, reserved shares included. */
  marketValue: number;
  unrealizedPnL: number;
  /** Unrealized P&L as a percentage of cost (12.5 means +12.5%). */
  unrealizedPnLPercent: number;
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
