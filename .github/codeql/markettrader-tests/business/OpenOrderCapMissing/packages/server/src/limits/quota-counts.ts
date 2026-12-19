// The real check: counts the player's open rows and throws past the resolved limit.
export async function assertOpenOrderCapacity(
  db: any,
  gamePlayerId: string,
  rowsToInsert: number,
  limit: { max: number | null } | undefined,
): Promise<void> {
  if (!limit || limit.max === null) return;
  const open: number = await db.countOpenOrders(gamePlayerId);
  if (open + rowsToInsert > limit.max) throw new Error('LIMIT_EXCEEDED');
}
