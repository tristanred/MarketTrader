import type { OrderType, TradeDirection } from '@markettrader/shared';
import { describe } from 'vitest';
import {
  allowedOrderTypes,
  buyReservationPrice,
  evaluateOrderTicket,
  nextQuantity,
  sellEstimatePrice,
  toPlaceTradeRequest,
  type OrderTicketDraft,
  type OrderTicketGameRules,
  type OrderTicketPosition,
  type QuantityAction,
} from '@/lib/orderTicket';
import { projectAllocation, projectPositionAfter, type PositionSnapshot } from '@/lib/positionMath';
import type { MarketPrice } from '@/lib/positionView';
import reservationTable from '../../shared/fixtures/order-reservation-cases.json?raw';
import { bench } from './bench';
import { benchOptions } from './options';
import { keep, requireInput } from './support';

const QUOTE = 100;
const COMMISSION = 0;

const quoted = (value: number): MarketPrice => ({ value, source: 'live', delayed: false });

const draft = (over: Partial<OrderTicketDraft>): OrderTicketDraft => ({
  direction: 'buy',
  orderType: 'market',
  timeInForce: 'gtc',
  quantity: 10,
  limitPrice: '',
  stopPrice: '',
  takeProfitPrice: '',
  stopLossPrice: '',
  ...over,
});

const position: OrderTicketPosition = { cashBalance: 10_000, availableShares: 50, price: quoted(QUOTE) };

const tickets: { name: string; draft: OrderTicketDraft }[] = [
  { name: 'market buy', draft: draft({}) },
  { name: 'market sell', draft: draft({ direction: 'sell' }) },
  { name: 'limit buy', draft: draft({ orderType: 'limit', limitPrice: '95.00' }) },
  { name: 'limit sell', draft: draft({ direction: 'sell', orderType: 'limit', limitPrice: '105.00' }) },
  { name: 'stop buy', draft: draft({ orderType: 'stop', stopPrice: '105.00' }) },
  { name: 'stop sell', draft: draft({ direction: 'sell', orderType: 'stop', stopPrice: '95.00' }) },
  { name: 'stop-limit buy', draft: draft({ orderType: 'stop_limit', stopPrice: '105.00', limitPrice: '106.00' }) },
  {
    name: 'stop-limit sell',
    draft: draft({ direction: 'sell', orderType: 'stop_limit', stopPrice: '95.00', limitPrice: '94.00' }),
  },
  {
    name: 'bracket buy, market entry',
    draft: draft({ orderType: 'bracket', takeProfitPrice: '110.00', stopLossPrice: '90.00' }),
  },
  {
    name: 'bracket buy, limit entry',
    draft: draft({ orderType: 'bracket', limitPrice: '98.00', takeProfitPrice: '110.00', stopLossPrice: '90.00' }),
  },
  {
    name: 'bracket sell, market entry',
    draft: draft({ direction: 'sell', orderType: 'bracket', takeProfitPrice: '90.00', stopLossPrice: '110.00' }),
  },
];
for (const t of tickets) {
  requireInput(evaluateOrderTicket(t.draft, position, COMMISSION).ready, `a ${t.name} the ticket would send`);
}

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
  maxQuantity: number;
}
const reservations = JSON.parse(reservationTable) as { quote: number; cash: number; cases: ReservationCase[] };

// The mapping tests/lib/orderTicket.test.ts gives each case of the table.
const text = (n: number | undefined) => (n === undefined ? '' : String(n));
const tableCases = reservations.cases.map((c) => ({
  name: c.name,
  maxQuantity: c.maxQuantity,
  draft: draft({
    quantity: null,
    timeInForce: 'day',
    direction: c.order.direction,
    orderType: c.order.orderType,
    limitPrice: text(c.order.limitPrice),
    stopPrice: text(c.order.stopPrice),
    takeProfitPrice: text(c.order.takeProfitPrice),
    stopLossPrice: text(c.order.stopLossPrice),
  }),
  position: {
    cashBalance: c.cash ?? reservations.cash,
    availableShares: c.shares ? c.shares.held - c.shares.inOrders : 0,
    price: quoted(reservations.quote),
  } satisfies OrderTicketPosition,
}));
requireInput(tableCases.length > 0, 'the reservation table has cases');
for (const c of tableCases) {
  const ticket = evaluateOrderTicket(c.draft, c.position, COMMISSION);
  requireInput(ticket.ready && ticket.maxQuantity === c.maxQuantity, `the table's case "${c.name}"`);
}

const ORDER_TYPES: OrderType[] = ['market', 'limit', 'stop', 'stop_limit', 'bracket'];
for (const orderType of ORDER_TYPES) {
  requireInput(buyReservationPrice(orderType, 98, 105, QUOTE).unitPrice !== undefined, `a ${orderType} buy has a price`);
  requireInput(sellEstimatePrice(orderType, 98, QUOTE).unitPrice !== undefined, `a ${orderType} sell has a price`);
}

function requestInput(name: string): { draft: OrderTicketDraft; ticket: ReturnType<typeof evaluateOrderTicket> } {
  const found = tickets.find((t) => t.name === name);
  requireInput(found !== undefined, `a ${name} draft`);
  return { draft: found.draft, ticket: evaluateOrderTicket(found.draft, position, COMMISSION) };
}
const marketRequest = requestInput('market buy');
const bracketRequest = requestInput('bracket buy, limit entry');
requireInput(
  toPlaceTradeRequest('AAPL', bracketRequest.draft, bracketRequest.ticket).stopLossPrice === 90,
  'a bracket request carries its exits',
);

const everyOrderType: OrderTicketGameRules = { allowLimitOrders: true, allowStopOrders: true, allowBracketOrders: true };
requireInput(allowedOrderTypes(everyOrderType).length === ORDER_TYPES.length, 'every order type is offered');

const sizing = { quantity: 10, maxQuantity: 100 };
const presses: QuantityAction[] = [{ kind: 'add', shares: 10 }, { kind: 'fraction', of: 0.5 }, { kind: 'max' }];

const held: PositionSnapshot = { shares: 40, avgCost: 92.5, value: 40 * QUOTE };
requireInput(projectPositionAfter(held, 'buy', 10, QUOTE).shares === 50, 'a buy adds to the position');
requireInput(projectPositionAfter(held, 'sell', 10, QUOTE).shares === 30, 'a sell takes from the position');
const allocation = {
  totalBefore: 25_000,
  cashBefore: 10_000,
  currentPositionValue: held.value,
  direction: 'buy',
  tradeNotional: 10 * QUOTE,
  positionValueAfter: 50 * QUOTE,
} as const;
requireInput(projectAllocation(allocation).positionPct > 0, 'the allocation has a position slice');

describe('orderTicket: evaluateOrderTicket', () => {
  for (const t of tickets) {
    bench(t.name, () => keep(evaluateOrderTicket(t.draft, position, COMMISSION)), benchOptions());
  }
  bench(
    `every case of order-reservation-cases.json (${tableCases.length} orders)`,
    () => {
      for (const c of tableCases) keep(evaluateOrderTicket(c.draft, c.position, COMMISSION));
    },
    benchOptions(),
  );
});

describe('orderTicket: prices, sizing and the request', () => {
  bench(
    'buyReservationPrice: each of the 5 order types',
    () => {
      for (const orderType of ORDER_TYPES) keep(buyReservationPrice(orderType, 98, 105, QUOTE));
    },
    benchOptions(),
  );
  bench(
    'sellEstimatePrice: each of the 5 order types',
    () => {
      for (const orderType of ORDER_TYPES) keep(sellEstimatePrice(orderType, 98, QUOTE));
    },
    benchOptions(),
  );
  bench(
    'toPlaceTradeRequest: market buy',
    () => keep(toPlaceTradeRequest('AAPL', marketRequest.draft, marketRequest.ticket)),
    benchOptions(),
  );
  bench(
    'toPlaceTradeRequest: bracket buy, every price sent',
    () => keep(toPlaceTradeRequest('AAPL', bracketRequest.draft, bracketRequest.ticket)),
    benchOptions(),
  );
  bench('allowedOrderTypes: every type allowed', () => keep(allowedOrderTypes(everyOrderType)), benchOptions());
  bench(
    'nextQuantity: +10, half and max (3 presses)',
    () => {
      for (const press of presses) keep(nextQuantity(10, sizing, press));
    },
    benchOptions(),
  );
});

describe('positionMath: the trade dialog preview', () => {
  bench('projectPositionAfter: buy into a position', () => keep(projectPositionAfter(held, 'buy', 10, QUOTE)), benchOptions());
  bench('projectPositionAfter: sell part of a position', () => keep(projectPositionAfter(held, 'sell', 10, QUOTE)), benchOptions());
  bench('projectAllocation: buy', () => keep(projectAllocation(allocation)), benchOptions());
});
