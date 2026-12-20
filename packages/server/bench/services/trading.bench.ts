import { count } from 'drizzle-orm';
import { beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema, type Db } from '../../src/db/index.js';
import { CachedProvider } from '../../src/providers/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { orderIsOpen } from '../../src/services/open-order.js';
import {
  cancelOpenOrder,
  expireDayOrders,
  sweepOpenOrders,
  SweepRotation,
  type SweepFanOut,
} from '../../src/services/order-lifecycle.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { executeTrade } from '../../src/services/trade.js';
import { placeWorkingOrder, type PlaceWorkingOrderInput } from '../../src/services/working-order.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_SYMBOLS, seedPriceOf, seedWorld } from '../helpers/seed.js';

// Orders at the service level: no route, no announcer, no socket. The sweep
// rows come first so the tables they read hold only seeded rows; the rows after
// them add a trade row per order and never leave one open.

const BOOK_SIZES = sized([10, 100, 1000], [5, 10, 20]);
const FULL_BOOK = Math.max(...BOOK_SIZES);
const BOUGHT = 'AAPL';
const ROUND_TRIPPED = 'MSFT';

let db: Db;
let provider: CachedProvider;
let fanOut: SweepFanOut;
let gamePlayerId: string;
let bookSize = -1;

async function openOrderCount(): Promise<number> {
  const [row] = await db.select({ open: count() }).from(schema.trades).where(orderIsOpen());
  return Number(row?.open ?? 0);
}

/**
 * Brings the open orders in the database up to `total` and records the count.
 * The sweep and the expiry read every open order whatever its game, and one
 * file has one database, so the sizes are cumulative: rows run in file order,
 * each one's `setup` tops the book up, and {@link assertBook} refuses to time a
 * row against any other size.
 */
async function growBookTo(total: number): Promise<void> {
  const open = await openOrderCount();
  if (open > total) throw new Error(`${open} orders are open, more than the ${total} this row measures`);
  if (open < total) {
    await seedWorld(db, { name: `book-${total}`, players: sized(10, 2), restingOrders: total - open });
  }
  bookSize = await openOrderCount();
}

function assertBook(total: number): void {
  if (bookSize !== total) throw new Error(`the book holds ${bookSize} open orders, expected ${total}`);
}

async function sweepUntriggered(total: number): Promise<void> {
  assertBook(total);
  const outcomes = await sweepOpenOrders(db, provider, fanOut);
  if (outcomes.length !== 0) throw new Error(`the sweep acted on ${outcomes.length} orders, expected none`);
}

async function expireNothing(total: number): Promise<void> {
  assertBook(total);
  const { cancelled, failures } = await expireDayOrders(db);
  if (cancelled.length !== 0 || failures.length !== 0) throw new Error('an order expired, expected none');
}

async function marketOrder(symbol: string, direction: 'buy' | 'sell'): Promise<void> {
  const { trade } = await executeTrade(db, { gamePlayerId, symbol, direction, quantity: 1, price: seedPriceOf(symbol) });
  if (trade.quantity !== 1) throw new Error('trade not executed');
}

async function placeThenCancel(
  order: Omit<PlaceWorkingOrderInput, 'gamePlayerId' | 'quantity' | 'timeInForce'>,
  rows: number,
): Promise<void> {
  const placed = await placeWorkingOrder(db, { ...order, gamePlayerId, quantity: 1, timeInForce: 'gtc' });
  const [first] = placed;
  if (!first || placed.length !== rows) throw new Error(`placed ${placed.length} rows, expected ${rows}`);
  const { cancelledIds } = await cancelOpenOrder(db, { gamePlayerId, tradeId: first.id, reason: 'USER_CANCELLED' });
  if (cancelledIds.length !== rows) throw new Error(`cancelled ${cancelledIds.length} rows, expected ${rows}`);
}

beforeAll(async () => {
  db = await openBenchDb();
  const config = RuntimeConfig.fromEnvironment();
  provider = new CachedProvider(db, new MockProvider(), config);

  // Built as the pending-orders worker builds it. Every seeded symbol fits under
  // the cap, so the rotation never splits the set and each sweep quotes all of it.
  fanOut = { maxSymbols: config.get('PRICE_POLLER_MAX_SYMBOLS'), rotation: new SweepRotation() };
  if (SEED_SYMBOLS.length > fanOut.maxSymbols) throw new Error('the seeded symbols do not fit in one sweep');

  const world = await seedWorld(db, { name: 'trading', players: 2, holdingsPerPlayer: sized(10, 2) });
  const [player] = world.players;
  if (!player) throw new Error('no seeded player');
  if (!world.symbols.includes(BOUGHT) || !world.symbols.includes(ROUND_TRIPPED)) {
    throw new Error('the seeded player does not hold the traded symbols');
  }
  gamePlayerId = player.gamePlayerId;

  const quotes = await provider.getQuotes([...SEED_SYMBOLS]);
  if (quotes.size !== SEED_SYMBOLS.length) throw new Error('a seeded symbol has no quote: the sweep would skip its orders');
});

describe('order sweep: empty book', () => {
  const setup = () => growBookTo(0);

  bench('sweepOpenOrders: no open orders', () => sweepUntriggered(0), benchOptions({ setup }));
  bench('expireDayOrders: no open orders', () => expireNothing(0), benchOptions({ setup }));
});

describe('order sweep: resting book', () => {
  for (const total of BOOK_SIZES) {
    bench(
      `sweepOpenOrders: ${total} resting limit buys, none trigger`,
      () => sweepUntriggered(total),
      benchOptions({ setup: () => growBookTo(total) }),
    );
  }

  bench(
    `expireDayOrders: ${FULL_BOOK} open GTC orders, none expire`,
    () => expireNothing(FULL_BOOK),
    benchOptions({ setup: () => growBookTo(FULL_BOOK) }),
  );
});

// Every iteration below adds executed rows to `trades` and to the holding.
describe('market orders', () => {
  bench('executeTrade: market buy, 1 share', () => marketOrder(BOUGHT, 'buy'), benchOptions());

  bench(
    'executeTrade: buy then sell (2 trades)',
    async () => {
      await marketOrder(ROUND_TRIPPED, 'buy');
      await marketOrder(ROUND_TRIPPED, 'sell');
    },
    benchOptions(),
  );
});

// Every iteration below leaves its cancelled rows in `trades`; none stays open.
describe('resting orders: place then cancel', () => {
  const price = seedPriceOf(BOUGHT);

  bench(
    'limit buy: placeWorkingOrder + cancelOpenOrder',
    () => placeThenCancel({ symbol: BOUGHT, direction: 'buy', orderType: 'limit', limitPrice: price / 2 }, 1),
    benchOptions(),
  );

  bench(
    'limit sell: placeWorkingOrder + cancelOpenOrder',
    () => placeThenCancel({ symbol: BOUGHT, direction: 'sell', orderType: 'limit', limitPrice: price * 2 }, 1),
    benchOptions(),
  );

  bench(
    'bracket buy (3 rows): placeWorkingOrder + cancelOpenOrder on the entry',
    () =>
      placeThenCancel(
        {
          symbol: BOUGHT,
          direction: 'buy',
          orderType: 'bracket',
          limitPrice: price / 2,
          takeProfitPrice: price * 1.5,
          stopLossPrice: price / 4,
        },
        3,
      ),
    benchOptions(),
  );

  bench(
    'pending market buy: reservePendingTrade + cancelOpenOrder',
    async () => {
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: BOUGHT,
        direction: 'buy',
        quantity: 1,
        reservedPrice: price,
      });
      const { cancelledIds } = await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });
      if (cancelledIds.length !== 1) throw new Error('pending order not cancelled');
    },
    benchOptions(),
  );
});
