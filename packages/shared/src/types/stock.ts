/**
 * A US trading session, in ET: `OVERNIGHT` 21:00–04:00 (the 23/5 night session,
 * which belongs to the trading day it leads into), `PRE` 04:00–09:30, `REGULAR`
 * 09:30–16:00, `POST` 16:00–20:00. `CLOSED` covers the 20:00–21:00 pause,
 * weekends and holidays. `PREPRE` and `POSTPOST` are Yahoo's own names for the
 * hours outside its pre/post sessions; treat them as closed.
 */
export type MarketState =
  | 'OVERNIGHT'
  | 'PRE'
  | 'REGULAR'
  | 'POST'
  | 'POSTPOST'
  | 'PREPRE'
  | 'CLOSED';

/** A session a price can be printed in — every {@link MarketState} that trades. */
export type PriceSession = 'OVERNIGHT' | 'PRE' | 'REGULAR' | 'POST';

/** Real-time stock quote as returned by the active {@link StockProvider}. */
export interface StockQuote {
  symbol: string;
  /**
   * The price the game trades and values at, in USD: the regular-session price,
   * or the newest pre-market / after-hours / night print when the server counts
   * extended hours as open. {@link priceSession} says which.
   */
  price: number;
  /**
   * Regular-session change since the previous close (may be 0 for some
   * providers). Stays on the regular session even when `price` does not.
   */
  change: number;
  /** Regular-session percentage change since the previous close. See {@link change}. */
  changePercent: number;
  /**
   * ISO 8601 time `price` last traded upstream. Undefined when the provider does
   * not report it; outside regular hours such a quote cannot fill an order.
   */
  priceAt?: string;
  /** Session `price` was printed in, when the provider can tell. */
  priceSession?: PriceSession;
  /** ISO 8601 timestamp of when this quote was fetched from the provider. */
  fetchedAt: string;
  /**
   * Trading session at fetch time. Undefined when the provider didn't report it
   * (e.g. older cache rows). Treat undefined as "unknown" — neither open nor closed.
   */
  marketState?: MarketState;
  /**
   * True when the live provider was rate-limited and this quote came from the
   * server-side cache. Consumers should warn the user before acting on it.
   * Undefined or false on fresh quotes.
   */
  stale?: boolean;
  /** Regular-session trading volume (shares), when reported by the provider. */
  volume?: number;
  /** Regular-session opening price in USD, when reported by the provider. Fixed for the trading day. */
  open?: number;
  /** Highest regular-session price so far today in USD, when reported by the provider. */
  high?: number;
  /** Lowest regular-session price so far today in USD, when reported by the provider. */
  low?: number;
}

/** Tradable instrument kind. Search excludes mutual funds, indices and crypto, so only these two exist. */
export type AssetType = 'stock' | 'etf';

/** A single result from the symbol autocomplete endpoint. */
export interface StockSearchResult {
  symbol: string;
  /** Human-readable company or fund name. */
  name: string;
  /**
   * Instrument kind, when the provider reports one (Yahoo does; Alpaca and mock
   * do not). Undefined means unknown — the UI then shows no ETF badge.
   */
  assetType?: AssetType;
  /**
   * Percentage change since previous close, when the active provider supplies a
   * quote for this row. Optional and best-effort: undefined when the provider
   * has no quote path (Alpaca/mock) or enrichment was skipped/failed, in which
   * case the UI renders "—". Same value the ticker shows ({@link StockQuote.changePercent}).
   */
  changePercent?: number;
}

/** Time ranges supported by the history endpoint. */
export type StockHistoryRange = '1d' | '5d' | '1mo' | '3mo' | '6mo' | '1y';

/**
 * A single historical bar. `open`/`high`/`low`/`volume` are optional so a
 * provider that only has closes still yields a line chart; consumers fall
 * back to `close` when drawing candles.
 */
export interface StockHistoryBar {
  /** Unix epoch seconds — what lightweight-charts expects as its `time` key. */
  time: number;
  open?: number;
  high?: number;
  low?: number;
  /** Close price for the bar. */
  close: number;
  /** Shares traded during the bar. */
  volume?: number;
}

/** Response body for GET /stocks/:symbol/history. */
export interface StockHistoryResponse {
  symbol: string;
  range: StockHistoryRange;
  bars: StockHistoryBar[];
  /** Nominal width of one bar in seconds (e.g. 300 for 5-minute bars). */
  barSeconds: number;
  /** ISO 8601 timestamp of when the upstream returned this series. */
  fetchedAt: string;
}

/**
 * Richer, slower-moving information about a symbol — surfaced by the Quote
 * Information modal and the /symbols/:symbol page. Distinct from
 * {@link StockQuote}, which is on the trade hot path: details are fetched
 * on demand and include fields each provider may or may not supply. All
 * fields except `symbol` and `fetchedAt` are optional.
 */
export interface StockDetails {
  symbol: string;
  /** Latest price in USD. Same semantics as {@link StockQuote.price}. */
  price?: number;
  /** Regular-session price change since previous close. */
  change?: number;
  /** Regular-session percentage change since previous close. */
  changePercent?: number;
  /** When `price` last traded upstream. See {@link StockQuote.priceAt}. */
  priceAt?: string;
  /** Session `price` was printed in. See {@link StockQuote.priceSession}. */
  priceSession?: PriceSession;
  /**
   * Change of `price` since the most recent regular close, in USD. Set only when
   * `price` is not a regular-session price.
   */
  sessionChange?: number;
  /** Percentage form of {@link sessionChange}. */
  sessionChangePercent?: number;
  /** Previous regular-session close in USD. */
  previousClose?: number;
  /** Today's cumulative regular-session volume, in shares. */
  dayVolume?: number;
  /** Trailing 3-month average daily volume, in shares — the "65 Day Avg" label. */
  avgVolume?: number;
  /** Display name of the listing exchange, e.g. "NASDAQ" or "NYSE". */
  exchange?: string;
  /** Full company or fund name, e.g. "Arm Holdings PLC ADR". */
  companyName?: string;
  /** Trading session at fetch time. See {@link MarketState}. */
  marketState?: MarketState;
  /** ISO 8601 timestamp of when the upstream data was fetched. */
  fetchedAt: string;
  /** True when this response came from the server-side cache after upstream rate-limiting. */
  stale?: boolean;
}

/**
 * What a market status provider reports: the session that is running now.
 * Clients receive it as {@link MarketStatusResponse}.
 */
export interface MarketStatusResult {
  state: MarketState;
  /** ISO 8601 timestamp the upstream reported (or our own clock when the schedule answered). */
  asOf: string;
  /** ISO 8601 timestamp of the next session transition, if the source knows it. */
  nextChangeAt?: string;
  /**
   * ISO 8601 instant the running session began, when `state` is a session that
   * trades and the source knows its start. A fill outside the regular session
   * needs a price no older than this; without it there is none to fill at.
   */
  sessionStart?: string;
  /** Which implementation produced this status (`static` = the clock schedule) — for diagnostics. */
  source: 'yahoo' | 'alpaca' | 'static' | 'mock';
}

/** Response body for GET /market/status. */
export interface MarketStatusResponse extends MarketStatusResult {
  /**
   * Whether `state` counts as open for trading under the server's session
   * policy (extended hours, night session). Says nothing about what happens to
   * an order placed while it is false — that is `MARKET_HOURS_MODE` — nor
   * whether a given stock has a price to fill at in this session.
   */
  tradingOpen: boolean;
}
