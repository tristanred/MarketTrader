import { describe, it, expect } from 'vitest';
import { holdsOwnReservation, type ReservationKeyed } from '../../src/services/order-reservation.js';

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
