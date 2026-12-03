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

/** Real-time stock quote as returned by the active {@link StockProvider}. */
export interface StockQuote {
  symbol: string;
  /** Latest market price in USD. */
  price: number;
  /** Absolute price change since previous close (may be 0 for some providers). */
  change: number;
  /** Percentage change since previous close (may be 0 for some providers). */
  changePercent: number;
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
  /** Absolute price change since previous close. */
  change?: number;
  /** Percentage change since previous close. */
  changePercent?: number;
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
 * Response body for GET /market/status. The chart uses `state === 'REGULAR'`
 * to decide whether to extend the price line with live WebSocket ticks; the
 * other fields are informational.
 */
export interface MarketStatusResult {
  state: MarketState;
  /** ISO 8601 timestamp the upstream reported (or our own clock for the static provider). */
  asOf: string;
  /** ISO 8601 timestamp of the next session transition, if the source knows it. */
  nextChangeAt?: string;
  /** Which implementation produced this status — for diagnostics. */
  source: 'yahoo' | 'alpaca' | 'static';
}
