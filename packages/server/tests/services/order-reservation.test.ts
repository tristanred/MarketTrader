import { describe, it, expect } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import {
  holdsOwnReservation,
  holdsOwnReservationFilter,
  type ReservationKeyed,
} from '../../src/services/order-reservation.js';
import { schema } from '../../src/db/index.js';

type Shape = ReservationKeyed & { name: string; direction: 'buy' | 'sell'; holds: boolean };

const PARENT = 'parent-trade-id';

const SHAPES: Shape[] = [
  { name: 'plain buy', direction: 'buy', parentTradeId: null, bracketRole: null, holds: true },
  { name: 'plain sell', direction: 'sell', parentTradeId: null, bracketRole: null, holds: true },
  { name: 'long bracket entry', direction: 'buy', parentTradeId: null, bracketRole: 'entry', holds: true },
  { name: 'short bracket entry', direction: 'sell', parentTradeId: null, bracketRole: 'entry', holds: true },
  { name: 'take-profit leg', direction: 'sell', parentTradeId: PARENT, bracketRole: 'take_profit', holds: false },
  { name: 'stop-loss leg', direction: 'sell', parentTradeId: PARENT, bracketRole: 'stop_loss', holds: false },
  { name: 'child with no role', direction: 'sell', parentTradeId: PARENT, bracketRole: null, holds: false },
];

describe('holdsOwnReservation', () => {
  it.each(SHAPES)('$name → $holds', (shape) => {
    expect(holdsOwnReservation(shape)).toBe(shape.holds);
  });
});

describe('holdsOwnReservationFilter', () => {
  it('selects exactly the rows holdsOwnReservation accepts', async () => {
    const db = await createTestDb();
    const [user] = await db
      .insert(schema.users)
      .values({ username: `resv_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('seed user');
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'g',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: user.id,
      })
      .returning({ id: schema.games.id });
    if (!game) throw new Error('seed game');
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game.id, userId: user.id, cashBalance: 10000 })
      .returning({ id: schema.gamePlayers.id });
    if (!gp) throw new Error('seed gp');

    // The symbol carries the shape's name so each row can be matched back.
    await db.insert(schema.trades).values(
      SHAPES.map((s) => ({
        gamePlayerId: gp.id,
        symbol: s.name,
        direction: s.direction,
        quantity: 1,
        status: 'working' as const,
        parentTradeId: s.parentTradeId,
        bracketRole: s.bracketRole as 'entry' | 'take_profit' | 'stop_loss' | null,
      })),
    );

    const selected = await db
      .select({ symbol: schema.trades.symbol })
      .from(schema.trades)
      .where(and(eq(schema.trades.gamePlayerId, gp.id), holdsOwnReservationFilter()));

    expect(selected.map((r) => r.symbol).sort()).toEqual(
      SHAPES.filter(holdsOwnReservation).map((s) => s.name).sort(),
    );
  });
});
