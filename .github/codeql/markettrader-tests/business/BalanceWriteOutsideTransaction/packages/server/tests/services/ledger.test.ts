import { credit } from '../../src/services/ledger.js';

declare const db: any;

function inTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

// Not a production caller: must not turn `credit` into a positive.
export async function creditsThePlayer() {
  await inTx((tx) => credit(tx, 'p1'));
  await credit(db, 'p2');
}
