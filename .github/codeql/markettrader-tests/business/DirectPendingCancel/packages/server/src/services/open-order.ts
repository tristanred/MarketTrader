import { inArray } from 'drizzle-orm';
import { schema } from '../db/index.js';

export function orderIsOpen() {
  return inArray(schema.trades.status, ['working', 'pending']);
}
