import { describe, it, expect } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import { HoldingInvariantError } from '../../src/services/holdings.js';
import {
  CashHoldInvariantError,
  holdsOwnReservation,
  releaseOrderHold,
  reserveForOrder,
  reverseFill,
  settleFill,
  type FillMovement,
  type NewOrderHold,
  type ReservationKeyed,
} from '../../src/services/order-reservation.js';

type Shape = ReservationKeyed & { name: string; holds: boolean };

const PARENT = 'parent-trade-id';

const SHAPES: Shape[] = [
  { name: 'plain order', parentTradeId: null, bracketRole: null, holds: true },
  { name: 'bracket entry', parentTradeId: null, bracketRole: 'entry', holds: true },
  { name: 'take-profit leg', parentTradeId: PARENT, bracketRole: 'take_profit', holds: false },
  { name: 'stop-loss leg', parentTradeId: PARENT, bracketRole: 'stop_loss', holds: false },
  { name: 'child with no role', parentTradeId: PARENT, bracketRole: null, holds: false },
];

describe('holdsOwnReservation', () => {
  it.each(SHAPES)('$name → $holds', (shape) => {
    expect(holdsOwnReservation(shape)).toBe(shape.holds);
  });
});

type TestDb = Awaited<ReturnType<typeof createTestDb>>;
type TradeRow = typeof schema.trades.$inferSelect;

const START = 10_000;

async function seedPlayer(holding?: { quantity: number; reservedQuantity?: number }) {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `hold_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'order-holds',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: START,
      status: 'active',
      createdBy: user!.id,
    })
    .returning({ id: schema.games.id });
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game!.id, userId: user!.id, cashBalance: START })
    .returning({ id: schema.gamePlayers.id });
  const gamePlayerId = gp!.id;
  if (holding) {
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'HOLD', avgCostBasis: 50, ...holding });
  }
  return { db, gamePlayerId };
}

async function openOrder(
  db: TestDb,
  values: Partial<typeof schema.trades.$inferInsert> & { gamePlayerId: string; direction: 'buy' | 'sell' },
): Promise<TradeRow> {
  const [row] = await db
    .insert(schema.trades)
    .values({ symbol: 'HOLD', quantity: 4, status: 'working', orderType: 'limit', limitPrice: 50, ...values })
    .returning();
  return row!;
}

async function cashOf(db: TestDb, gamePlayerId: string): Promise<number> {
  const [row] = await db
    .select({ c: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId));
  return Number(row?.c);
}

async function holdingOf(db: TestDb, gamePlayerId: string) {
  const [row] = await db
    .select({ quantity: schema.portfolios.quantity, reservedQuantity: schema.portfolios.reservedQuantity })
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, 'HOLD')));
  return row;
}

class LostRace extends Error {}
const lostRace = () => new LostRace('lost');

const newOrder = (gamePlayerId: string, over: Partial<NewOrderHold> = {}): NewOrderHold => ({
  gamePlayerId,
  symbol: 'HOLD',
  direction: 'buy',
  quantity: 4,
  reservedCash: 200,
  parentTradeId: null,
  bracketRole: null,
  ...over,
});

describe('reserveForOrder', () => {
  it('takes a buy’s reserved cash out of the balance', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    await db.transaction((tx) => reserveForOrder(tx, newOrder(gamePlayerId)));
    expect(await cashOf(db, gamePlayerId)).toBe(START - 200);
  });

  // On Postgres a decimal column comes back as a string, rounded to its scale:
  // the order is reserved from its inserted row so the debit is the figure a
  // cancel will refund.
  it('takes the reserved cash as the inserted row returns it, string or number', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    await db.transaction((tx) => reserveForOrder(tx, newOrder(gamePlayerId, { reservedCash: '33.34' })));
    expect(await cashOf(db, gamePlayerId)).toBe(START - 33.34);
  });

  it('reserves a sell’s shares on the holding and leaves the cash alone', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    await db.transaction((tx) => reserveForOrder(tx, newOrder(gamePlayerId, { direction: 'sell', reservedCash: null })));
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 10, reservedQuantity: 4 });
    expect(await cashOf(db, gamePlayerId)).toBe(START);
  });

  it('takes nothing for a bracket leg', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    const leg = { parentTradeId: 'parent', bracketRole: 'take_profit' };
    await db.transaction(async (tx) => {
      await reserveForOrder(tx, newOrder(gamePlayerId, { ...leg, reservedCash: null }));
      await reserveForOrder(tx, newOrder(gamePlayerId, { ...leg, direction: 'sell', reservedCash: null }));
    });
    expect(await cashOf(db, gamePlayerId)).toBe(START);
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 10, reservedQuantity: 0 });
  });

  it('refuses what the player cannot cover, with the caller’s messages', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 3 });
    const messages = { funds: 'no cash', shares: 'no shares' };
    await expect(
      db.transaction((tx) => reserveForOrder(tx, newOrder(gamePlayerId, { reservedCash: START + 1 }), messages)),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', message: 'no cash' });
    await expect(
      db.transaction((tx) =>
        reserveForOrder(tx, newOrder(gamePlayerId, { direction: 'sell', reservedCash: null }), messages),
      ),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES', message: 'no shares' });
  });

  it('refuses a reserving buy with no cash figure rather than reserving nothing', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    await expect(
      db.transaction((tx) => reserveForOrder(tx, newOrder(gamePlayerId, { reservedCash: null }))),
    ).rejects.toThrow(/no cash reservation/);
  });
});

describe('releaseOrderHold', () => {
  it('refunds a buy’s reserved cash', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    const order = await openOrder(db, { gamePlayerId, direction: 'buy', reservedCash: 200 });
    await db.transaction((tx) => releaseOrderHold(tx, order, lostRace));
    expect(await cashOf(db, gamePlayerId)).toBe(START + 200);
  });

  it('reports an open buy that should hold cash but records none as corrupt, and gives nothing', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    for (const shape of [{}, { bracketRole: 'entry' as const }]) {
      const order = await openOrder(db, { gamePlayerId, direction: 'buy', reservedCash: null, ...shape });
      await expect(db.transaction((tx) => releaseOrderHold(tx, order, lostRace))).rejects.toBeInstanceOf(
        CashHoldInvariantError,
      );
    }
    expect(await cashOf(db, gamePlayerId)).toBe(START);
  });

  it('releases a sell’s reserved shares', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10, reservedQuantity: 4 });
    const order = await openOrder(db, { gamePlayerId, direction: 'sell' });
    await db.transaction((tx) => releaseOrderHold(tx, order, lostRace));
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 10, reservedQuantity: 0 });
  });

  it('gives nothing back for a bracket leg', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    const parent = await openOrder(db, { gamePlayerId, direction: 'buy', reservedCash: 200, bracketRole: 'entry' });
    const leg = await openOrder(db, { gamePlayerId, direction: 'sell', parentTradeId: parent.id, bracketRole: 'stop_loss' });
    await db.transaction((tx) => releaseOrderHold(tx, leg, lostRace));
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 10, reservedQuantity: 0 });
    expect(await cashOf(db, gamePlayerId)).toBe(START);
  });

  it('reports a sell whose order closed in the meantime as a lost race', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    const order = await openOrder(db, { gamePlayerId, direction: 'sell', status: 'executed' });
    await expect(db.transaction((tx) => releaseOrderHold(tx, order, lostRace))).rejects.toBeInstanceOf(LostRace);
  });

  it('reports a still-open sell whose holding lacks the reservation as corrupt', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    const order = await openOrder(db, { gamePlayerId, direction: 'sell' });
    await expect(db.transaction((tx) => releaseOrderHold(tx, order, lostRace))).rejects.toBeInstanceOf(
      HoldingInvariantError,
    );
    await db.delete(schema.trades).where(eq(schema.trades.id, order.id));
  });
});

describe('settleFill', () => {
  const fill = (gamePlayerId: string, over: Partial<FillMovement> = {}): FillMovement => ({
    gamePlayerId,
    symbol: 'HOLD',
    direction: 'buy',
    quantity: 4,
    price: 40,
    executedAt: '2026-11-01T14:30:00.000Z',
    ...over,
  });

  it('an immediate buy pays its cost and adds the shares', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    expect(await db.transaction((tx) => settleFill(tx, fill(gamePlayerId), lostRace))).toBeNull();
    expect(await cashOf(db, gamePlayerId)).toBe(START - 160);
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 4, reservedQuantity: 0 });
  });

  it('a resting buy filled below its reservation gets the unused part back', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    // Placement already took the 200 out of the balance.
    const order = await openOrder(db, { gamePlayerId, direction: 'buy', reservedCash: 200 });
    await db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { order }), lostRace));
    expect(await cashOf(db, gamePlayerId)).toBe(START + 40);
  });

  it('a resting buy filled above its reservation pays the shortfall, or is refused', async () => {
    const { db, gamePlayerId } = await seedPlayer();
    const order = await openOrder(db, { gamePlayerId, direction: 'buy', reservedCash: 200 });
    await db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { order, price: 60 }), lostRace));
    expect(await cashOf(db, gamePlayerId)).toBe(START - 40);

    await expect(
      db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { order, price: 3000 }), lostRace)),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('an immediate sell is credited and takes available shares only', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10, reservedQuantity: 7 });
    const sold = await db.transaction((tx) =>
      settleFill(tx, fill(gamePlayerId, { direction: 'sell', quantity: 3 }), lostRace),
    );
    expect(sold).toMatchObject({ avgCostBasis: 50, remainingQuantity: 7 });
    expect(await cashOf(db, gamePlayerId)).toBe(START + 120);
    await expect(
      db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { direction: 'sell', quantity: 1 }), lostRace)),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' });
  });

  it('a resting sell takes the shares its order reserved', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10, reservedQuantity: 4 });
    const order = await openOrder(db, { gamePlayerId, direction: 'sell' });
    await db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { direction: 'sell', order }), lostRace));
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 6, reservedQuantity: 0 });
    expect(await cashOf(db, gamePlayerId)).toBe(START + 160);
  });

  it('a resting sell whose order closed in the meantime is a lost race', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    const order = await openOrder(db, { gamePlayerId, direction: 'sell', status: 'cancelled' });
    await expect(
      db.transaction((tx) => settleFill(tx, fill(gamePlayerId, { direction: 'sell', order }), lostRace)),
    ).rejects.toBeInstanceOf(LostRace);
    expect(await cashOf(db, gamePlayerId)).toBe(START);
  });
});

describe('reverseFill', () => {
  const executed = (gamePlayerId: string, direction: 'buy' | 'sell') => ({
    gamePlayerId,
    symbol: 'HOLD',
    direction,
    quantity: 4,
    price: 40,
  });

  it('undoes a buy: cost back, shares out', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    await db.transaction((tx) => reverseFill(tx, executed(gamePlayerId, 'buy'), '2026-11-01T14:30:00.000Z'));
    expect(await cashOf(db, gamePlayerId)).toBe(START + 160);
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 6, reservedQuantity: 0 });
  });

  it('undoes a sell: proceeds charged back, shares returned', async () => {
    const { db, gamePlayerId } = await seedPlayer({ quantity: 10 });
    await db.transaction((tx) => reverseFill(tx, executed(gamePlayerId, 'sell'), '2026-11-01T14:30:00.000Z'));
    expect(await cashOf(db, gamePlayerId)).toBe(START - 160);
    expect(await holdingOf(db, gamePlayerId)).toEqual({ quantity: 14, reservedQuantity: 0 });
  });
});
