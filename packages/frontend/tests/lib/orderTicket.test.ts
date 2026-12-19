import { describe, it, expect } from 'vitest';
import type { OrderType, TradeDirection, WorkingOrder } from '@markettrader/shared';
import {
  allowedOrderTypes,
  describeOutcome,
  evaluateOrderTicket,
  nextQuantity,
  prefillPrices,
  toPlaceTradeRequest,
  type OrderTicketDraft,
  type OrderTicketPosition,
} from '../../src/lib/orderTicket';
import type { MarketPrice } from '../../src/lib/positionView';
import reservationTable from '../../../shared/fixtures/order-reservation-cases.json?raw';

const draft = (over: Partial<OrderTicketDraft> = {}): OrderTicketDraft => ({
  direction: 'buy',
  orderType: 'market',
  timeInForce: 'day',
  quantity: null,
  limitPrice: '',
  stopPrice: '',
  takeProfitPrice: '',
  stopLossPrice: '',
  ...over,
});

const quoted = (value: number, delayed = false): MarketPrice => ({ value, source: 'live', delayed });

const position = (over: Partial<OrderTicketPosition> = {}): OrderTicketPosition => ({
  cashBalance: 100_000,
  availableShares: 50,
  price: quoted(100),
  ...over,
});

const evaluate = (over: Partial<OrderTicketDraft> = {}, pos: Partial<OrderTicketPosition> = {}) =>
  evaluateOrderTicket(draft(over), position(pos), 0);

describe('price fields', () => {
  it.each([
    ['market', {}, true],
    ['limit', { limitPrice: '100.00' }, true],
    ['limit', { limitPrice: '' }, false],
    ['limit', { limitPrice: '0' }, false],
    ['stop', { stopPrice: '120' }, true],
    ['stop', { stopPrice: '100' }, false],
    ['stop', { stopPrice: '90' }, false],
    ['stop', { stopPrice: '0' }, false],
    ['stop_limit', { stopPrice: '0', limitPrice: '0' }, false],
    ['stop_limit', { stopPrice: '100', limitPrice: '0' }, false],
    ['stop_limit', { stopPrice: '120', limitPrice: '121' }, true],
    ['stop_limit', { stopPrice: '100', limitPrice: '101' }, false],
    ['bracket', { takeProfitPrice: '110', stopLossPrice: '90' }, true],
    ['bracket', { takeProfitPrice: '110', stopLossPrice: '' }, false],
    ['bracket', { takeProfitPrice: '90', stopLossPrice: '100' }, false],
    ['bracket', { takeProfitPrice: '100', stopLossPrice: '100' }, false],
  ] as const)('a %s buy with %j is ready: %s', (orderType, prices, ready) => {
    expect(evaluate({ orderType, ...prices }).ready).toBe(ready);
  });

  it('refuses a bracket entry limit that is typed but not positive, which the server would 400', () => {
    const exits = { takeProfitPrice: '150', stopLossPrice: '50' };
    const zero = evaluate({ orderType: 'bracket', limitPrice: '0', ...exits });
    expect(zero.ready).toBe(false);
    expect(zero.fields.limitPrice.error).toBe('Must be greater than 0');
    expect(evaluate({ orderType: 'bracket', limitPrice: '', ...exits }).ready).toBe(true);
  });

  it('flags a non-positive price, but not an empty one', () => {
    expect(evaluate({ orderType: 'limit', limitPrice: '0' }).fields.limitPrice.error).toBe('Must be greater than 0');
    expect(evaluate({ orderType: 'limit', limitPrice: '' }).fields.limitPrice.error).toBeNull();
    expect(evaluate({ orderType: 'stop', stopPrice: '-1' }).fields.stopPrice.error).toBe('Must be greater than 0');
    const exits = evaluate({ orderType: 'bracket', takeProfitPrice: '0', stopLossPrice: '-2' }).fields;
    expect([exits.takeProfitPrice.error, exits.stopLossPrice.error]).toEqual([
      'Must be greater than 0',
      'Must be greater than 0',
    ]);
  });

  it('shows the fields each order type uses', () => {
    const shown = (orderType: OrderTicketDraft['orderType']) => {
      const { fields } = evaluate({ orderType });
      return Object.entries(fields)
        .filter(([, f]) => f.shown)
        .map(([name]) => name);
    };
    expect(shown('market')).toEqual([]);
    expect(shown('limit')).toEqual(['limitPrice']);
    expect(shown('stop')).toEqual(['stopPrice']);
    expect(shown('stop_limit')).toEqual(['limitPrice', 'stopPrice']);
    expect(shown('bracket')).toEqual(['limitPrice', 'takeProfitPrice', 'stopLossPrice']);
  });

  // The exits are judged against the entry (the server's rule): its limit when
  // typed, otherwise the quote (100 here). The shared table below covers which
  // are refused; these pin the wording.
  it.each([
    ['buy', '', '95', '90', 'Must be above the current price', null],
    ['buy', '', '110', '100', null, 'Must be below the current price'],
    ['buy', '120', '110', '90', 'Must be above the entry limit', null],
    ['buy', '120', '130', '125', null, 'Must be below the entry limit'],
    ['sell', '', '105', '110', 'Must be below the current price', null],
    ['sell', '', '90', '100', null, 'Must be above the current price'],
    ['sell', '80', '85', '90', 'Must be below the entry limit', null],
    ['sell', '80', '70', '75', null, 'Must be above the entry limit'],
  ] as const)('a %s bracket with entry %j, take profit %s and stop loss %s: %s / %s', (direction, limit, tp, sl, tpError, slError) => {
    const ticket = evaluate({ orderType: 'bracket', direction, limitPrice: limit, takeProfitPrice: tp, stopLossPrice: sl });
    expect(ticket.fields.takeProfitPrice.error).toBe(tpError);
    expect(ticket.fields.stopLossPrice.error).toBe(slError);
    expect(ticket.ready).toBe(false);
  });

  it('is not ready to send a market-entry bracket with no price to judge its exits by', () => {
    const exits = { orderType: 'bracket', takeProfitPrice: '50', stopLossPrice: '150' } as const;
    const sell = evaluate({ ...exits, direction: 'sell' }, { price: null });
    expect([sell.fields.takeProfitPrice.error, sell.fields.stopLossPrice.error]).toEqual([null, null]);
    expect(sell.ready).toBe(false);
    expect(evaluate({ ...exits, direction: 'sell' }).ready).toBe(true);
  });
});

// The same table drives the server's route test (trading-reservation-sizing).
interface BracketExitCase {
  name: string;
  order: {
    direction: TradeDirection;
    orderType: OrderType;
    limitPrice?: number;
    takeProfitPrice: number;
    stopLossPrice: number;
  };
  refused: 'takeProfitPrice' | 'stopLossPrice' | null;
}

describe("a bracket's exits, judged against its entry (shared with the server)", () => {
  const { quote, bracketExits } = JSON.parse(reservationTable) as {
    quote: number;
    bracketExits: { cases: BracketExitCase[] };
  };
  it.each(bracketExits.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const ticket = evaluateOrderTicket(
      draft({
        direction: c.order.direction,
        orderType: c.order.orderType,
        limitPrice: c.order.limitPrice === undefined ? '' : String(c.order.limitPrice),
        takeProfitPrice: String(c.order.takeProfitPrice),
        stopLossPrice: String(c.order.stopLossPrice),
      }),
      { cashBalance: 100_000, availableShares: 10, price: quoted(quote) },
      0,
    );
    const flagged = (['takeProfitPrice', 'stopLossPrice'] as const).filter((f) => ticket.fields[f].error !== null);
    expect(flagged).toEqual(c.refused === null ? [] : [c.refused]);
    expect(ticket.ready).toBe(c.refused === null);
  });
});

interface StopPriceCase {
  name: string;
  order: { direction: TradeDirection; orderType: OrderType; stopPrice: number; limitPrice?: number };
  refused: boolean;
}

describe('where a stop may rest, judged against the quote (shared with the server)', () => {
  const { quote, stopPrices } = JSON.parse(reservationTable) as {
    quote: number;
    stopPrices: { cases: StopPriceCase[] };
  };
  it.each(stopPrices.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const ticket = evaluateOrderTicket(
      draft({
        direction: c.order.direction,
        orderType: c.order.orderType,
        stopPrice: String(c.order.stopPrice),
        limitPrice: c.order.limitPrice === undefined ? '' : String(c.order.limitPrice),
      }),
      { cashBalance: 100_000, availableShares: 10, price: quoted(quote) },
      0,
    );
    expect(ticket.fields.stopPrice.error).toBe(
      c.refused ? `Must be ${c.order.direction === 'buy' ? 'above' : 'below'} the current price` : null,
    );
    expect(ticket.ready).toBe(!c.refused);
  });
});

// The same table drives the server's route test (trading-reservation-sizing), so
// a reservation rule changed on one side without the other fails one of them.
interface ReservationCase {
  name: string;
  cash?: number;
  shares?: { held: number; inOrders: number };
  order: {
    direction: TradeDirection;
    orderType: OrderType;
    limitPrice?: number;
    stopPrice?: number;
    takeProfitPrice?: number;
    stopLossPrice?: number;
  };
  unitPrice?: number;
  maxQuantity: number;
}
const reservations = JSON.parse(reservationTable) as {
  quote: number;
  cash: number;
  cases: ReservationCase[];
};

describe('sizing at what the server reserves (shared with the server)', () => {
  it.each(reservations.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const text = (n: number | undefined) => (n === undefined ? '' : String(n));
    const ticket = evaluateOrderTicket(
      draft({
        direction: c.order.direction,
        orderType: c.order.orderType,
        limitPrice: text(c.order.limitPrice),
        stopPrice: text(c.order.stopPrice),
        takeProfitPrice: text(c.order.takeProfitPrice),
        stopLossPrice: text(c.order.stopLossPrice),
      }),
      {
        cashBalance: c.cash ?? reservations.cash,
        availableShares: c.shares ? c.shares.held - c.shares.inOrders : 0,
        price: quoted(reservations.quote),
      },
      0,
    );
    expect(ticket.ready).toBe(true);
    expect(ticket.maxQuantity).toBe(c.maxQuantity);
    if (c.order.direction === 'buy') expect(ticket.unitPrice).toBe(c.unitPrice);
  });

  // The same buys with no market price at all. One sized at a price the player
  // typed is sized exactly as with a quote; one sized at the quote has nothing to
  // size from. A stop is still sized at its own price, but with nothing to judge
  // its stop against it cannot be sent.
  const sizedAtQuote = (o: ReservationCase['order']) =>
    o.orderType === 'market' || (o.orderType === 'bracket' && o.limitPrice === undefined);
  const judgedAtQuote = (o: ReservationCase['order']) => o.orderType === 'stop' || o.orderType === 'stop_limit';
  it.each(
    reservations.cases.filter((c) => c.order.direction === 'buy').map((c) => [c.name, c] as const),
  )('with no market price: %s', (_name, c) => {
    const text = (n: number | undefined) => (n === undefined ? '' : String(n));
    const ticket = evaluateOrderTicket(
      draft({
        direction: 'buy',
        orderType: c.order.orderType,
        limitPrice: text(c.order.limitPrice),
        stopPrice: text(c.order.stopPrice),
        takeProfitPrice: text(c.order.takeProfitPrice),
        stopLossPrice: text(c.order.stopLossPrice),
      }),
      { cashBalance: c.cash ?? reservations.cash, availableShares: 0, price: null },
      0,
    );
    if (sizedAtQuote(c.order)) {
      expect([ticket.maxQuantity, ticket.unitPrice, ticket.ready]).toEqual([0, undefined, false]);
    } else {
      expect([ticket.maxQuantity, ticket.unitPrice, ticket.ready]).toEqual([c.maxQuantity, c.unitPrice, !judgedAtQuote(c.order)]);
    }
  });
});

describe('sizing', () => {
  it.each([
    ['limit', { limitPrice: '' }],
    ['limit', { limitPrice: '0' }],
    ['stop', { stopPrice: '' }],
    ['stop_limit', { stopPrice: '120', limitPrice: '' }],
  ] as const)('cannot size a %s buy until its price is valid (%j)', (orderType, prices) => {
    const ticket = evaluate({ orderType, quantity: 40, ...prices });
    expect(ticket.maxQuantity).toBe(0);
    expect(ticket.total).toBeUndefined();
  });

  it('totals a buy at its reservation price, and names where that price comes from', () => {
    const at = (over: Partial<OrderTicketDraft>) => {
      const t = evaluate({ quantity: 10, ...over });
      return [t.unitPrice, t.total, t.priceBasis];
    };
    expect(at({})).toEqual([100, 1_000, 'quote']);
    expect(at({ orderType: 'limit', limitPrice: '80' })).toEqual([80, 800, 'limit']);
    expect(at({ orderType: 'stop', stopPrice: '125' })).toEqual([125, 1_250, 'stop']);
    expect(at({ orderType: 'stop_limit', stopPrice: '125', limitPrice: '126' })).toEqual([126, 1_260, 'limit']);
    expect(at({ orderType: 'bracket', takeProfitPrice: '110', stopLossPrice: '90' })).toEqual([100, 1_000, 'quote']);
    expect(at({ orderType: 'bracket', limitPrice: '95', takeProfitPrice: '110', stopLossPrice: '90' })).toEqual([
      95,
      950,
      'limit',
    ]);
  });

  // A sell holds shares, not cash: its estimate is where it fills. A limit fills
  // at its limit or better; a market order, and a stop once triggered, at the market.
  it.each([
    ['market', {}, 100, 'quote'],
    ['stop', { stopPrice: '80' }, 100, 'quote'],
    ['limit', { limitPrice: '125' }, 125, 'limit'],
    ['stop_limit', { stopPrice: '80', limitPrice: '79' }, 79, 'limit'],
    ['bracket', { limitPrice: '110', takeProfitPrice: '90', stopLossPrice: '120' }, 110, 'limit'],
    ['bracket', { takeProfitPrice: '90', stopLossPrice: '120' }, 100, 'quote'],
  ] as const)('estimates a %s sell (%j) at %d', (orderType, prices, unit, basis) => {
    const t = evaluate({ direction: 'sell', orderType, quantity: 10, ...prices });
    expect([t.unitPrice, t.notional, t.total, t.priceBasis]).toEqual([unit, unit * 10, unit * 10, basis]);
  });

  it('estimates a limit sell at its limit without a market price, and a market sell at nothing', () => {
    const limit = evaluate({ direction: 'sell', orderType: 'limit', limitPrice: '125', quantity: 10 }, { price: null });
    expect([limit.unitPrice, limit.total, limit.ready]).toEqual([125, 1_250, true]);
    const market = evaluate({ direction: 'sell', quantity: 10 }, { price: null });
    expect([market.unitPrice, market.total, market.ready]).toEqual([undefined, undefined, true]);
  });

  it('values the shares at the reservation price, before commission', () => {
    const ticket = evaluateOrderTicket(
      draft({ orderType: 'limit', limitPrice: '80', quantity: 10 }),
      position(),
      5,
    );
    expect([ticket.notional, ticket.total]).toEqual([800, 805]);
    expect(evaluate({ quantity: 10 }, { price: null }).notional).toBeUndefined();
  });

  it('caps a sell at the shares no order holds', () => {
    expect(evaluate({ direction: 'sell' }, { availableShares: 20 }).maxQuantity).toBe(20);
  });

  it('cannot sell with no free shares, and says so through ready', () => {
    const ticket = evaluate({ direction: 'sell' }, { availableShares: 0 });
    expect(ticket.maxQuantity).toBe(0);
    expect(ticket.quantity).toBe(1);
    expect(ticket.ready).toBe(false);
  });

  // The position view's price is null when no source quotes the symbol,
  // including a holding the server carries at cost. A cost basis never stands in.
  it.each([
    ['market', {}],
    ['bracket', { takeProfitPrice: '110', stopLossPrice: '90' }],
  ] as const)('cannot size or price a %s buy sized at the quote without one (%j)', (orderType, prices) => {
    const ticket = evaluate({ orderType, quantity: 10, ...prices }, { price: null });
    expect(ticket.maxQuantity).toBe(0);
    expect(ticket.ready).toBe(false);
    expect(ticket.unitPrice).toBeUndefined();
    expect(ticket.notional).toBeUndefined();
    expect(ticket.total).toBeUndefined();
  });

  // The server reserves these at the price the player typed and needs no quote to accept them.
  it.each([
    ['limit', { limitPrice: '80' }, 80, 'limit'],
    ['bracket', { limitPrice: '95', takeProfitPrice: '110', stopLossPrice: '90' }, 95, 'limit'],
  ] as const)('sizes and prices a %s buy at its own price without a market price (%j)', (orderType, prices, unit, basis) => {
    const withQuote = evaluate({ orderType, quantity: 10, ...prices });
    const ticket = evaluate({ orderType, quantity: 10, ...prices }, { price: null });
    expect(ticket).toEqual(withQuote);
    expect([ticket.unitPrice, ticket.notional, ticket.priceBasis, ticket.ready]).toEqual([unit, unit * 10, basis, true]);
  });

  // A stop is reserved at its own price too, but the server judges its stop
  // against the quote and refuses the order without one.
  it.each([
    ['stop', { stopPrice: '125' }, 125, 'stop'],
    ['stop_limit', { stopPrice: '125', limitPrice: '126' }, 126, 'limit'],
  ] as const)('sizes a %s buy at its own price without a market price, but cannot send it (%j)', (orderType, prices, unit, basis) => {
    const ticket = evaluate({ orderType, quantity: 10, ...prices }, { price: null });
    expect([ticket.unitPrice, ticket.notional, ticket.priceBasis, ticket.ready]).toEqual([unit, unit * 10, basis, false]);
    expect(ticket.fields.stopPrice.error).toBe('No current price to check this against');
  });

  it('still waits for the price a buy is sized at without a market price', () => {
    const ticket = evaluate({ orderType: 'limit', limitPrice: '', quantity: 10 }, { price: null });
    expect([ticket.maxQuantity, ticket.ready]).toEqual([0, false]);
  });

  it('still sizes a sell from its shares without a market price, but prices nothing', () => {
    const ticket = evaluate({ direction: 'sell', quantity: 10 }, { price: null, availableShares: 50 });
    expect(ticket.maxQuantity).toBe(50);
    expect(ticket.ready).toBe(true);
    expect(ticket.unitPrice).toBeUndefined();
    expect(ticket.total).toBeUndefined();
  });

  it('treats a delayed price like any other: the server decides', () => {
    const live = evaluate({ quantity: 10 });
    const delayed = evaluate({ quantity: 10 }, { price: quoted(100, true) });
    expect(delayed).toEqual(live);
  });

  it('offers no negative size when a broken reservation leaves fewer than zero shares free', () => {
    const ticket = evaluate({ direction: 'sell' }, { availableShares: -5 });
    expect(ticket.maxQuantity).toBe(0);
    expect(ticket.ready).toBe(false);
  });

  it('holds the commission back from the cash a buy may spend', () => {
    const ticket = evaluateOrderTicket(draft({ quantity: 2 }), position({ cashBalance: 1_005 }), 10);
    expect(ticket.maxQuantity).toBe(9);
    expect(ticket.total).toBe(210);
  });

  it('clamps the draft quantity into [1, max]', () => {
    expect(evaluate({ direction: 'sell', quantity: 80 }).quantity).toBe(50);
    expect(evaluate({ quantity: 0 }).quantity).toBe(1);
    expect(evaluate({ quantity: null }).quantity).toBe(1);
  });
});

describe('sizing buttons', () => {
  const at = (quantity: number | null, maxQuantity = 1_000) => ({
    draftQuantity: quantity,
    ticket: { quantity: Math.min(Math.max(1, quantity ?? 1), Math.max(1, maxQuantity)), maxQuantity },
  });

  it.each([
    ['the first add jumps to its amount', at(null), { kind: 'add', shares: 25 }, 25],
    ['later adds add', at(25), { kind: 'add', shares: 25 }, 50],
    ['a different increment adds too', at(25), { kind: 'add', shares: 10 }, 35],
    ['a typed quantity counts as sized', at(3), { kind: 'add', shares: 25 }, 28],
    ['the first add is still capped', at(null, 50), { kind: 'add', shares: 100 }, 50],
    ['25% of the max', at(null, 50), { kind: 'fraction', of: 0.25 }, 12],
    ['a fraction never goes below 1', at(null, 3), { kind: 'fraction', of: 0.25 }, 1],
    ['max', at(null, 50), { kind: 'max' }, 50],
    ['max with nothing affordable', at(null, 0), { kind: 'max' }, 1],
  ] as const)('%s', (_name, { draftQuantity, ticket }, action, expected) => {
    expect(nextQuantity(draftQuantity, ticket, action)).toBe(expected);
  });
});

describe('allowedOrderTypes', () => {
  it('always offers market, and stop-limit only with both gates', () => {
    expect(allowedOrderTypes({ allowLimitOrders: false, allowStopOrders: false, allowBracketOrders: false })).toEqual([
      'market',
    ]);
    expect(allowedOrderTypes({ allowLimitOrders: true, allowStopOrders: false, allowBracketOrders: true })).toEqual([
      'market',
      'limit',
      'bracket',
    ]);
    expect(allowedOrderTypes({ allowLimitOrders: true, allowStopOrders: true, allowBracketOrders: true })).toEqual([
      'market',
      'limit',
      'stop',
      'stop_limit',
      'bracket',
    ]);
  });
});

describe('prefillPrices', () => {
  const empty = { limitPrice: '', stopPrice: '', takeProfitPrice: '', stopLossPrice: '' };

  it('fills a new type’s empty fields from the quote', () => {
    expect(prefillPrices('limit', 'buy', 100, empty)).toEqual({ limitPrice: '100.00' });
    expect(prefillPrices('bracket', 'buy', 100, empty)).toEqual({ takeProfitPrice: '105.00', stopLossPrice: '95.00' });
    expect(prefillPrices('bracket', 'sell', 100, empty)).toEqual({ takeProfitPrice: '95.00', stopLossPrice: '105.00' });
  });

  // A stop at the quote is already crossed, so it starts where it may rest.
  it('starts a stop 5% past the quote on the side it may rest, and a stop-limit’s limit at its stop', () => {
    expect(prefillPrices('stop', 'buy', 100, empty)).toEqual({ stopPrice: '105.00' });
    expect(prefillPrices('stop', 'sell', 100, empty)).toEqual({ stopPrice: '95.00' });
    expect(prefillPrices('stop_limit', 'buy', 100, empty)).toEqual({ limitPrice: '105.00', stopPrice: '105.00' });
    expect(prefillPrices('stop_limit', 'sell', 100, empty)).toEqual({ limitPrice: '95.00', stopPrice: '95.00' });
    expect(prefillPrices('stop_limit', 'buy', 100, { ...empty, stopPrice: '110' })).toEqual({ limitPrice: '110' });
  });

  it('prefills every stop so that the ticket accepts it', () => {
    for (const direction of ['buy', 'sell'] as const) {
      for (const orderType of ['stop', 'stop_limit'] as const) {
        const filled = { ...empty, ...prefillPrices(orderType, direction, 100, empty) };
        const ticket = evaluateOrderTicket(draft({ direction, orderType, ...filled }), position(), 0);
        expect([direction, orderType, ticket.ready]).toEqual([direction, orderType, true]);
      }
    }
  });

  it('leaves what the player typed, and fills nothing without a quote', () => {
    expect(prefillPrices('limit', 'buy', 100, { ...empty, limitPrice: '90' })).toEqual({});
    expect(prefillPrices('limit', 'buy', undefined, empty)).toEqual({});
    expect(prefillPrices('market', 'buy', 100, empty)).toEqual({});
  });
});

describe('toPlaceTradeRequest', () => {
  const request = (over: Partial<OrderTicketDraft>) => {
    const d = draft(over);
    return toPlaceTradeRequest('AAPL', d, evaluateOrderTicket(d, position(), 0));
  };

  it('sends a limit buy with its limit and term', () => {
    expect(request({ orderType: 'limit', limitPrice: '95', timeInForce: 'gtc' })).toEqual({
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 95,
    });
  });

  // The route defaults it to 'day' and the market path never reads it, but a
  // leftover 'gtc' would still meet the game's GTC gate.
  it('sends no term on a market order, whatever the draft holds', () => {
    expect(request({ orderType: 'market', timeInForce: 'gtc' })).toEqual({
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'market',
    });
  });

  it('sends only the prices the order type uses', () => {
    expect(request({ orderType: 'market', limitPrice: '95', stopPrice: '90' })).not.toHaveProperty('limitPrice');
    expect(request({ orderType: 'stop', limitPrice: '95', stopPrice: '120' })).toMatchObject({ stopPrice: 120 });
    expect(request({ orderType: 'stop', limitPrice: '95', stopPrice: '120' })).not.toHaveProperty('limitPrice');
    expect(
      request({ orderType: 'bracket', takeProfitPrice: '110', stopLossPrice: '90' }),
    ).toEqual(expect.objectContaining({ takeProfitPrice: 110, stopLossPrice: 90 }));
    expect(request({ orderType: 'bracket', takeProfitPrice: '110', stopLossPrice: '90' })).not.toHaveProperty(
      'limitPrice',
    );
  });
});

describe('describeOutcome', () => {
  const order = { symbol: 'AAPL', direction: 'buy', quantity: 3 } as const;
  const resting = (over: Partial<WorkingOrder>): WorkingOrder => ({
    id: 'w',
    gamePlayerId: 'gp',
    symbol: 'AAPL',
    direction: 'buy',
    quantity: 3,
    orderType: 'limit',
    timeInForce: 'gtc',
    limitPrice: null,
    stopPrice: null,
    stopTriggeredAt: null,
    parentTradeId: null,
    bracketRole: null,
    takeProfitPrice: null,
    stopLossPrice: null,
    expiresAt: null,
    reservedCash: null,
    placedAt: '2026-05-14T00:00:00Z',
    ...over,
  });
  const working = (...orders: WorkingOrder[]) => ({ kind: 'working', orders }) as const;

  it.each([
    ['limit', [resting({ limitPrice: 95 })], 'Limit $95.00 · Good til canceled. Fills when the price is reached.'],
    ['stop', [resting({ orderType: 'stop', stopPrice: 120, timeInForce: 'day' })], 'Stop $120.00 · Day. Fills when the price is reached.'],
    [
      'stop-limit',
      [resting({ orderType: 'stop_limit', stopPrice: 120, limitPrice: 121 })],
      'Stop $120.00, limit $121.00 · Good til canceled. Fills when the price is reached.',
    ],
    [
      'bracket with an entry limit',
      [
        resting({ bracketRole: 'entry', limitPrice: 95, takeProfitPrice: 110, stopLossPrice: 90 }),
        resting({ id: 'tp', direction: 'sell', bracketRole: 'take_profit', parentTradeId: 'w', limitPrice: 110 }),
        resting({ id: 'sl', direction: 'sell', orderType: 'stop', bracketRole: 'stop_loss', parentTradeId: 'w', stopPrice: 90 }),
      ],
      'Entry limit $95.00, take profit $110.00, stop loss $90.00 · Good til canceled. Fills when the price is reached.',
    ],
    [
      'bracket with a market entry',
      [
        resting({ id: 'sl', direction: 'sell', orderType: 'stop', bracketRole: 'stop_loss', parentTradeId: 'w', stopPrice: 90 }),
        resting({ orderType: 'market', bracketRole: 'entry', takeProfitPrice: 110, stopLossPrice: 90, timeInForce: 'day' }),
      ],
      'Entry at market, take profit $110.00, stop loss $90.00 · Day. Fills when the price is reached.',
    ],
  ] as const)('states a resting %s order by the prices the server stored', (_name, orders, description) => {
    expect(describeOutcome(working(...orders), order)).toEqual({ title: 'Buy 3 AAPL placed', description });
  });

  it('states a resting limit sell by its limit, not by the estimate', () => {
    expect(
      describeOutcome(working(resting({ direction: 'sell', limitPrice: 125, timeInForce: 'day' })), {
        ...order,
        direction: 'sell',
      }),
    ).toEqual({ title: 'Sell 3 AAPL placed', description: 'Limit $125.00 · Day. Fills when the price is reached.' });
  });

  it('states a queued buy by the cash held, never as a fill', () => {
    const pending = {
      id: 'p',
      gamePlayerId: 'gp',
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 3,
      reservedPrice: 101,
      reservedCash: 303,
      placedAt: '2026-05-14T00:00:00Z',
    } as const;
    expect(describeOutcome({ kind: 'pending', pending }, order)).toEqual({
      title: 'Buy 3 AAPL queued for the open',
      description: '$303.00 held ($101.00 a share). Fills at the next market open.',
    });
    expect(
      describeOutcome(
        { kind: 'pending', pending: { ...pending, direction: 'sell', reservedCash: null } },
        { ...order, direction: 'sell' },
      ),
    ).toEqual({ title: 'Sell 3 AAPL queued for the open', description: 'Fills at the next market open.' });
  });

  it('says a queued order waits for the stock to trade when a session is open', () => {
    const pending = {
      id: 'p',
      gamePlayerId: 'gp',
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 3,
      reservedPrice: 101,
      reservedCash: 303,
      placedAt: '2026-05-14T00:00:00Z',
    } as const;
    expect(describeOutcome({ kind: 'pending', pending, waitingFor: 'session_price' }, order)).toEqual({
      title: 'Buy 3 AAPL queued',
      description: '$303.00 held ($101.00 a share). AAPL has not traded in this session yet. Fills when it does.',
    });
    expect(describeOutcome({ kind: 'pending', pending, waitingFor: 'market_open' }, order).title).toBe(
      'Buy 3 AAPL queued for the open',
    );
  });

  it('states a fill at the price and quantity the server filled, stale or not', () => {
    const fill = {
      id: 't',
      gamePlayerId: 'gp',
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 3,
      price: 100.2,
      executedAt: '2026-05-14T00:00:00Z',
    } as const;
    const trade = { kind: 'executed', trade: fill, cashBalance: 0 } as const;
    expect(describeOutcome(trade, order)).toEqual({ title: 'Bought 3 AAPL at $100.20', description: 'Total $300.60.' });
    expect(describeOutcome({ ...trade, trade: { ...fill, direction: 'sell' } }, order).title).toBe(
      'Sold 3 AAPL at $100.20',
    );
    expect(describeOutcome({ ...trade, priceWasStale: true, priceAgeMs: 42_400 }, order)).toEqual({
      title: 'Bought 3 AAPL at $100.20',
      description: 'Total $300.60. Filled at the last known price (42s old): live data was rate-limited.',
    });
  });
});
