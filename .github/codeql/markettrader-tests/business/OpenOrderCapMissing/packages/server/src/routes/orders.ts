import { schema } from '../db/index.js';
import { assertOpenOrderCapacity } from '../limits/quota-counts.js';

const { trades } = schema;

export function orderRoutes(db: any) {
  return async function (app: any): Promise<void> {
    // NEGATIVE: this handler checks the cap.
    app.post('/orders/capped', {}, async (request: any) => {
      await db.transaction(async (tx: any) => {
        await assertOpenOrderCapacity(tx, request.body.id, 1, request.openOrderLimit);
        await tx.insert(trades).values({ gamePlayerId: request.body.id, status: 'working' });
      });
    });

    // POSITIVE: a sibling handler in the same factory does not; the other handler's check must not cover it.
    app.post('/orders/uncapped', {}, async (request: any) => {
      const status = request.body.open ? 'pending' : 'executed';
      await db.insert(trades).values({ gamePlayerId: request.body.id, status });
    });

    // POSITIVE: bulk insert of open rows, status chosen by a conditional.
    app.post('/orders/bulk', {}, async (request: any) => {
      await db.insert(trades).values([
        { gamePlayerId: request.body.id, status: request.body.marketOpen ? 'working' : 'pending' },
      ]);
    });
  };
}
