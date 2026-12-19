import { eq } from 'drizzle-orm';
import { schema } from '../index.js';

declare const db: any;
const { portfolios } = schema;

// POSITIVE: the exemption is for the one file, not for anything that shares its name.
export async function anotherBackfill(quantity: number) {
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ quantity }).where(eq(portfolios.id, 'x'));
  });
}
