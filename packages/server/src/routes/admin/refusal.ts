/**
 * Thrown inside an admin mutation's transaction to roll it back and answer the
 * request with `status` and `body`. Lets a check that has to read inside the
 * transaction still produce a precise HTTP refusal; the route catches it
 * around the transaction and sends it.
 */
export class AdminRefusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === 'string' ? body.error : 'admin action refused');
    this.name = 'AdminRefusal';
  }
}
