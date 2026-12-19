/**
 * The trade ticket's rules, as plain data in and out: how many shares an order
 * may ask for, what it is estimated to cost, which price fields are valid, the
 * request it sends, and the copy for each outcome. No React: the position view
 * (`lib/positionView.ts`) decides which price and position exist, this module
 * decides sizes, costs and validity from them, and the dialog
 * ({@link TradeOrderDialog}) holds the draft and renders what this returns.
 *
 * Two server rules are mirrored here, and nothing but the tests keeps them in step:
 * - the price-field rules: the Zod refinements on `POST /games/:id/trades`
 *   (`packages/server/src/routes/trading.ts`) and `validateWorkingOrderShape`
 *   (`services/working-order.ts`), a bracket's exits against its entry and a
 *   stop against the quote included;
 * - the price a buy reserves cash at ({@link buyReservationPrice}):
 *   `computeBuyReservation` and the bracket branch of `placeWorkingOrder`
 *   (`services/working-order.ts`), and `reservePendingTrade` (`services/pending-trade.ts`).
 *
 * `packages/shared/fixtures/order-reservation-cases.json` is the table both sides test
 * against: `cases` for the reserved price, `bracketExits` for a bracket's exits,
 * `stopPrices` for where a stop may rest.
 */
import type {
  OrderType,
  PlaceTradeRequest,
  TimeInForce,
  TradeDirection,
  WorkingOrder,
} from '@markettrader/shared';
import type { PlaceTradeResponse } from '@/api/trades';
import type { MarketPrice } from '@/lib/positionView';
import { formatUSD } from '@/lib/utils';

/** An order as the player is filling it in. Price fields hold the text as typed. */
export interface OrderTicketDraft {
  direction: TradeDirection;
  orderType: OrderType;
  timeInForce: TimeInForce;
  /** `null` until the player sizes the order: it shows as 1, and the first quick-fill replaces it. */
  quantity: number | null;
  limitPrice: string;
  stopPrice: string;
  takeProfitPrice: string;
  stopLossPrice: string;
}

/** What the player has to trade with, for the symbol on the ticket. */
export interface OrderTicketPosition {
  /** Cash not already held by open buy orders (the portfolio's `cashBalance`). */
  cashBalance: number;
  /**
   * Shares owned and not held by an open sell order (the position view's
   * `available`). Passed as is: a negative count from a broken reservation sizes as 0.
   */
  availableShares: number;
  /**
   * The position view's market price. `null` when no source quotes the symbol
   * (a holding carried at cost included): an order sized at the quote is then
   * not sized or priced; one sized at a price the player typed still is.
   */
  price: MarketPrice | null;
}

/** The game's settings that decide which order types the ticket offers. */
export interface OrderTicketGameRules {
  allowLimitOrders: boolean;
  allowStopOrders: boolean;
  allowBracketOrders: boolean;
}

/** A price input's state: whether it is on the ticket, its parsed value, and what to say under it. */
export interface PriceFieldState {
  shown: boolean;
  /** The typed value when it is a positive number, otherwise `null`. */
  price: number | null;
  /**
   * The rule the typed value breaks, as the field shows it; `null` when it
   * breaks none. An empty field is not flagged, though a required one blocks `ready`.
   */
  error: string | null;
}

/** The price an estimate is made at: the quote, or a price the player set on the order. A sell is never at its stop. */
export type PriceBasis = 'quote' | 'limit' | 'stop';

/** Everything the dialog renders from a draft. */
export interface OrderTicket {
  /** The most shares this order may ask for; 0 when none can be afforded or held. */
  maxQuantity: number;
  /** The quantity the order goes out with: the draft's, clamped to `[1, max(1, maxQuantity)]`. */
  quantity: number;
  /**
   * Price per share the estimate uses: for a buy, the price the server reserves
   * cash at ({@link buyReservationPrice}); for a sell, the price it fills at or
   * better ({@link sellEstimatePrice}). `undefined` until known.
   */
  unitPrice: number | undefined;
  /** Where `unitPrice` comes from. */
  priceBasis: PriceBasis;
  /**
   * `unitPrice × quantity`: the shares' worth at the order's own price, which
   * the dialog's Amount and allocation bar show. `undefined` while `unitPrice` is.
   */
  notional: number | undefined;
  /** `notional + commission`; `undefined` while `unitPrice` is. */
  total: number | undefined;
  fields: {
    limitPrice: PriceFieldState;
    stopPrice: PriceFieldState;
    takeProfitPrice: PriceFieldState;
    stopLossPrice: PriceFieldState;
  };
  /** True when quantity and every price field pass, so the request may be sent. */
  ready: boolean;
}

/** The order types a game offers, in pill order. Market is always offered; stop-limit needs both gates. */
export function allowedOrderTypes(rules: OrderTicketGameRules): OrderType[] {
  const types: OrderType[] = ['market'];
  if (rules.allowLimitOrders) types.push('limit');
  if (rules.allowStopOrders) types.push('stop');
  if (rules.allowLimitOrders && rules.allowStopOrders) types.push('stop_limit');
  if (rules.allowBracketOrders) types.push('bracket');
  return types;
}

function positive(text: string): number | null {
  const n = parseFloat(text);
  return n > 0 ? n : null;
}

const NOT_POSITIVE = 'Must be greater than 0';

function field(shown: boolean, text: string): PriceFieldState {
  const price = positive(text);
  return { shown, price, error: shown && text.length > 0 && price === null ? NOT_POSITIVE : null };
}

/**
 * Evaluates a draft against the player's position and the position view's
 * price. `commission` is charged per order and held back from the cash a buy may spend.
 */
export function evaluateOrderTicket(
  draft: OrderTicketDraft,
  position: OrderTicketPosition,
  commission: number,
): OrderTicket {
  const { orderType, direction } = draft;
  const isBracket = orderType === 'bracket';
  const limitRequired = orderType === 'limit' || orderType === 'stop_limit';
  const stopShown = orderType === 'stop' || orderType === 'stop_limit';

  const quote = position.price?.value;
  const limitPrice = field(limitRequired || isBracket, draft.limitPrice);
  const exits = isBracket
    ? bracketExits(direction, draft, limitPrice.price, quote)
    : { takeProfitPrice: field(false, draft.takeProfitPrice), stopLossPrice: field(false, draft.stopLossPrice), judged: false };
  const fields = {
    limitPrice,
    stopPrice: stopField(stopShown, draft.stopPrice, direction, quote),
    takeProfitPrice: exits.takeProfitPrice,
    stopLossPrice: exits.stopLossPrice,
  };
  const tp = fields.takeProfitPrice.price;
  const sl = fields.stopLossPrice.price;

  const pricesValid = (() => {
    switch (orderType) {
      case 'market':
        return true;
      case 'limit':
        return fields.limitPrice.price !== null;
      case 'stop':
        return fields.stopPrice.price !== null && fields.stopPrice.error === null;
      case 'stop_limit':
        return (
          fields.limitPrice.price !== null && fields.stopPrice.price !== null && fields.stopPrice.error === null
        );
      case 'bracket':
        // The entry limit is optional, but one that is typed must be valid; and
        // with no entry to judge the exits against, the server refuses the order.
        return (
          tp !== null &&
          sl !== null &&
          exits.judged &&
          fields.takeProfitPrice.error === null &&
          fields.stopLossPrice.error === null &&
          fields.limitPrice.error === null
        );
    }
  })();

  // With no market price `quote` is undefined, so an order estimated at the
  // quote is not sized or priced; one at a typed price is, as the server reserves it.
  const { unitPrice, basis: priceBasis } =
    direction === 'buy'
      ? buyReservationPrice(orderType, fields.limitPrice.price, fields.stopPrice.price, quote)
      : sellEstimatePrice(orderType, fields.limitPrice.price, quote);
  // A negative count is a reservation that broke the server's reserved ≤ owned
  // invariant: the dialog prints it as is, but sizing floors at 0.
  const maxQuantity =
    direction === 'buy'
      ? maxAffordable(position.cashBalance - commission, unitPrice)
      : Math.max(0, position.availableShares);
  const quantity = Math.min(Math.max(1, draft.quantity ?? 1), Math.max(1, maxQuantity));
  const notional = unitPrice === undefined ? undefined : unitPrice * quantity;
  const total = notional === undefined ? undefined : notional + commission;

  return {
    maxQuantity,
    quantity,
    unitPrice,
    priceBasis,
    notional,
    total,
    fields,
    ready: maxQuantity >= 1 && pricesValid,
  };
}

/**
 * A stop or stop-limit's stop field, judged against the quote as
 * `validateWorkingOrderShape` does: a buy stop rests above the market and a
 * sell stop below it. One at or past the quote is already crossed and would
 * fire at once, and with no quote to judge against the server refuses the order.
 */
function stopField(
  shown: boolean,
  text: string,
  direction: TradeDirection,
  quote: number | undefined,
): PriceFieldState {
  const stop = field(shown, text);
  if (!shown || stop.price === null) return stop;
  if (quote === undefined) return { ...stop, error: 'No current price to check this against' };
  const buy = direction === 'buy';
  return (buy ? stop.price > quote : stop.price < quote)
    ? stop
    : { ...stop, error: `Must be ${buy ? 'above' : 'below'} the current price` };
}

/**
 * A bracket's exit fields, judged against its entry as `validateWorkingOrderShape`
 * and the route's Zod schema do: the entry limit when one is typed, otherwise the
 * quote. A buy needs take profit > entry > stop loss, a sell the reverse.
 * `judged` is false when there is no entry to judge against (the server refuses those).
 */
function bracketExits(
  direction: TradeDirection,
  draft: Pick<OrderTicketDraft, 'takeProfitPrice' | 'stopLossPrice'>,
  entryLimit: number | null,
  quote: number | undefined,
): { takeProfitPrice: PriceFieldState; stopLossPrice: PriceFieldState; judged: boolean } {
  const takeProfit = field(true, draft.takeProfitPrice);
  const stopLoss = field(true, draft.stopLossPrice);
  const entry = entryLimit ?? quote;
  if (entry === undefined) return { takeProfitPrice: takeProfit, stopLossPrice: stopLoss, judged: false };
  const long = direction === 'buy';
  const what = entryLimit !== null ? 'entry limit' : 'current price';
  const tp = takeProfit.price;
  const sl = stopLoss.price;
  return {
    takeProfitPrice:
      tp !== null && (long ? tp <= entry : tp >= entry)
        ? { ...takeProfit, error: `Must be ${long ? 'above' : 'below'} the ${what}` }
        : takeProfit,
    stopLossPrice:
      sl !== null && (long ? sl >= entry : sl <= entry)
        ? { ...stopLoss, error: `Must be ${long ? 'below' : 'above'} the ${what}` }
        : stopLoss,
    judged: true,
  };
}

/**
 * The price per share a buy holds cash at when placed, as the server computes
 * it: the limit for limit and stop-limit orders, the stop for stops, the entry
 * limit for a bracket that has one, and otherwise the quote (a market order,
 * filled now or queued while the market is closed, or a bracket's market
 * entry). `undefined` when the order's own price is not yet valid.
 */
export function buyReservationPrice(
  orderType: OrderType,
  limitPrice: number | null,
  stopPrice: number | null,
  quotePrice: number | undefined,
): { unitPrice: number | undefined; basis: PriceBasis } {
  switch (orderType) {
    case 'limit':
    case 'stop_limit':
      return { unitPrice: limitPrice ?? undefined, basis: 'limit' };
    case 'stop':
      return { unitPrice: stopPrice ?? undefined, basis: 'stop' };
    case 'bracket':
      return limitPrice !== null
        ? { unitPrice: limitPrice, basis: 'limit' }
        : { unitPrice: quotePrice, basis: 'quote' };
    case 'market':
      return { unitPrice: quotePrice, basis: 'quote' };
  }
}

/**
 * The price per share a sell's proceeds are estimated at: the limit for a
 * limit, stop-limit or limit-entry bracket sell, which fills there or better;
 * otherwise the quote (a market order, or a stop, which sells at the market once triggered).
 */
export function sellEstimatePrice(
  orderType: OrderType,
  limitPrice: number | null,
  quotePrice: number | undefined,
): { unitPrice: number | undefined; basis: PriceBasis } {
  switch (orderType) {
    case 'limit':
    case 'stop_limit':
      return { unitPrice: limitPrice ?? undefined, basis: 'limit' };
    case 'bracket':
      return limitPrice !== null ? { unitPrice: limitPrice, basis: 'limit' } : { unitPrice: quotePrice, basis: 'quote' };
    case 'market':
    case 'stop':
      return { unitPrice: quotePrice, basis: 'quote' };
  }
}

// The largest q with `unitPrice × q ≤ spendable`, in the server's arithmetic:
// it refuses when `unitPrice × q > cash`. floor(spendable / unitPrice) can miss
// that by one either way: the division rounds up to a whole number the product
// overshoots (0.63 / 0.07), or down just below one it reaches (0.29 / 0.01).
function maxAffordable(spendable: number, unitPrice: number | undefined): number {
  if (unitPrice === undefined || unitPrice <= 0 || spendable <= 0) return 0;
  const q = Math.floor(spendable / unitPrice);
  if (unitPrice * q > spendable) return q - 1;
  return unitPrice * (q + 1) <= spendable ? q + 1 : q;
}

/** A press on one of the ticket's sizing buttons. */
export type QuantityAction =
  | { kind: 'add'; shares: number }
  | { kind: 'fraction'; of: number }
  | { kind: 'max' };

/**
 * The quantity a sizing button sets. An `add` on an unsized draft jumps to its
 * amount rather than adding to the 1 on screen; every result stays within `[1, max]`.
 */
export function nextQuantity(
  draftQuantity: number | null,
  ticket: Pick<OrderTicket, 'quantity' | 'maxQuantity'>,
  action: QuantityAction,
): number {
  const ceiling = Math.max(1, ticket.maxQuantity);
  switch (action.kind) {
    case 'add': {
      const next = draftQuantity === null ? action.shares : ticket.quantity + action.shares;
      return Math.min(Math.max(1, next), ceiling);
    }
    case 'fraction':
      return Math.max(1, Math.floor(ticket.maxQuantity * action.of));
    case 'max':
      return ceiling;
  }
}

type PriceFields = Pick<OrderTicketDraft, 'limitPrice' | 'stopPrice' | 'takeProfitPrice' | 'stopLossPrice'>;

/**
 * Starting prices for the fields an order type adds, filled from the quote
 * only where the field is still empty. A stop starts 5% past the quote on the
 * side it may rest (above for a buy, below for a sell), and a stop-limit's
 * limit starts at its stop. A bracket's exits start 5% either side, take
 * profit on the side the position gains.
 */
export function prefillPrices(
  orderType: OrderType,
  direction: TradeDirection,
  quotePrice: number | undefined,
  current: PriceFields,
): Partial<PriceFields> {
  if (quotePrice === undefined || quotePrice <= 0) return {};
  const fmt = (n: number) => n.toFixed(2);
  const fill: Partial<PriceFields> = {};
  const offset = quotePrice * 0.05;
  const up = fmt(quotePrice + offset);
  const down = fmt(quotePrice - offset);
  const stopStart = direction === 'buy' ? up : down;
  if (orderType === 'limit' && current.limitPrice === '') fill.limitPrice = fmt(quotePrice);
  if (orderType === 'stop_limit' && current.limitPrice === '') {
    fill.limitPrice = current.stopPrice === '' ? stopStart : current.stopPrice;
  }
  if ((orderType === 'stop' || orderType === 'stop_limit') && current.stopPrice === '') {
    fill.stopPrice = stopStart;
  }
  if (orderType === 'bracket') {
    if (current.takeProfitPrice === '') fill.takeProfitPrice = direction === 'buy' ? up : down;
    if (current.stopLossPrice === '') fill.stopLossPrice = direction === 'buy' ? down : up;
  }
  return fill;
}

/**
 * The request body for a ticket that is `ready`. Sends only the prices its
 * order type shows, so a limit left over from another type never reaches a
 * market order, and no term on a market order, which has none.
 */
export function toPlaceTradeRequest(
  symbol: string,
  draft: OrderTicketDraft,
  ticket: OrderTicket,
): PlaceTradeRequest {
  const sent = (f: PriceFieldState) => (f.shown && f.price !== null ? f.price : undefined);
  const limitPrice = sent(ticket.fields.limitPrice);
  const stopPrice = sent(ticket.fields.stopPrice);
  const takeProfitPrice = sent(ticket.fields.takeProfitPrice);
  const stopLossPrice = sent(ticket.fields.stopLossPrice);
  return {
    symbol,
    direction: draft.direction,
    quantity: ticket.quantity,
    orderType: draft.orderType,
    ...(draft.orderType !== 'market' && { timeInForce: draft.timeInForce }),
    ...(limitPrice !== undefined && { limitPrice }),
    ...(stopPrice !== undefined && { stopPrice }),
    ...(takeProfitPrice !== undefined && { takeProfitPrice }),
    ...(stopLossPrice !== undefined && { stopLossPrice }),
  };
}

const TERM_COPY: Record<TimeInForce, string> = { day: 'Day', gtc: 'Good til canceled' };

function restingPrices(order: WorkingOrder, isBracketEntry: boolean): string {
  const usd = (n: number | null) => (n === null ? '—' : formatUSD(n));
  if (isBracketEntry) {
    const entry = order.limitPrice === null ? 'Entry at market' : `Entry limit ${usd(order.limitPrice)}`;
    return `${entry}, take profit ${usd(order.takeProfitPrice)}, stop loss ${usd(order.stopLossPrice)}`;
  }
  switch (order.orderType) {
    case 'stop':
      return `Stop ${usd(order.stopPrice)}`;
    case 'stop_limit':
      return `Stop ${usd(order.stopPrice)}, limit ${usd(order.limitPrice)}`;
    default:
      return `Limit ${usd(order.limitPrice)}`;
  }
}

/**
 * The toast for a placed order, from what the server answered: a fill at the
 * price and quantity it filled, a resting order at the prices it stored, or a
 * queued order with the cash it held and what it waits for. A quote is never
 * presented as a fill.
 */
export function describeOutcome(
  result: PlaceTradeResponse,
  order: Pick<PlaceTradeRequest, 'symbol' | 'direction' | 'quantity'>,
): { title: string; description?: string } {
  const verb = order.direction === 'buy' ? 'Buy' : 'Sell';
  if (result.kind === 'pending') {
    const { pending } = result;
    // A session is open, but the stock has no price in it yet to fill at.
    const untraded = result.waitingFor === 'session_price';
    const title = `${verb} ${pending.quantity} ${pending.symbol} queued${untraded ? '' : ' for the open'}`;
    const opens = untraded
      ? `${pending.symbol} has not traded in this session yet. Fills when it does.`
      : 'Fills at the next market open.';
    return pending.reservedCash === null
      ? { title, description: opens }
      : {
          title,
          description: `${formatUSD(pending.reservedCash)} held (${formatUSD(pending.reservedPrice)} a share). ${opens}`,
        };
  }
  if (result.kind === 'working') {
    const title = `${verb} ${order.quantity} ${order.symbol} placed`;
    // A bracket answers with three rows; the entry carries the exits, and its
    // own orderType is 'limit' or 'market', not 'bracket'.
    const entry = result.orders.find((o) => o.bracketRole === 'entry');
    const row = entry ?? result.orders[0];
    if (row === undefined) return { title };
    return {
      title,
      description: `${restingPrices(row, entry !== undefined)} · ${TERM_COPY[row.timeInForce]}. Fills when the price is reached.`,
    };
  }
  const { trade } = result;
  const title = `${trade.direction === 'buy' ? 'Bought' : 'Sold'} ${trade.quantity} ${trade.symbol} at ${formatUSD(trade.price)}`;
  const total = `Total ${formatUSD(trade.price * trade.quantity)}.`;
  if (result.priceWasStale === true) {
    const ageSec = Math.round((result.priceAgeMs ?? 0) / 1000);
    return { title, description: `${total} Filled at the last known price (${ageSec}s old): live data was rate-limited.` };
  }
  return { title, description: total };
}
