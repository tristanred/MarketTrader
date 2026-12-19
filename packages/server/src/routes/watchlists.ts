import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { isUniqueConstraintError } from '../db/errors.js';
import type { Watchlist } from '@markettrader/shared';
import type { Limits } from '../limits/index.js';
import { withPrivilegedIp } from '../limits/rate.js';
import { KeyedLock } from '../limits/keyed-lock.js';

const nameSchema = z
  .string()
  .min(1)
  .max(60)
  .transform((s) => s.trim())
  .refine((s) => s.length > 0, { message: 'name must not be empty' });

const symbolSchema = z
  .string()
  .min(1)
  .max(10)
  .transform((s) => s.toUpperCase())
  .refine((s) => /^[A-Z][A-Z0-9.\-]*$/.test(s), {
    message: 'invalid symbol',
  });

const noteSchema = z
  .string()
  .max(1000)
  .transform((s) => s.trim());

const createBodySchema = z.object({ name: nameSchema });
const renameBodySchema = z.object({ name: nameSchema });
const addItemBodySchema = z.object({ symbol: symbolSchema });
const setNoteBodySchema = z.object({ note: noteSchema });
const watchlistIdParamsSchema = z.object({ id: z.string() });
const watchlistItemParamsSchema = z.object({ id: z.string(), symbol: z.string() });

/**
 * Folds item rows into the sparse `notes` map of the {@link Watchlist} contract.
 * Returns `null` when no row carries one, so the field is omitted rather than
 * shipped as an empty object on the overwhelmingly common no-notes list.
 */
function collectNotes(
  items: Array<{ symbol: string; note: string | null }>,
): Record<string, string> | null {
  let notes: Record<string, string> | null = null;
  for (const item of items) {
    if (!item.note) continue;
    notes ??= {};
    notes[item.symbol] = item.note;
  }
  return notes;
}

/**
 * Loads a single watchlist owned by `userId` plus its symbols in addedAt order.
 * Returns `null` when the watchlist does not exist or is owned by someone else.
 */
async function loadWatchlistForUser(
  db: Db,
  watchlistId: string,
  userId: string,
): Promise<Watchlist | null> {
  const { watchlists, watchlistItems } = schema;
  const [row] = await db
    .select({ id: watchlists.id, name: watchlists.name, createdAt: watchlists.createdAt })
    .from(watchlists)
    .where(and(eq(watchlists.id, watchlistId), eq(watchlists.userId, userId)));
  if (!row) return null;
  const items = await db
    .select({ symbol: watchlistItems.symbol, note: watchlistItems.note })
    .from(watchlistItems)
    .where(eq(watchlistItems.watchlistId, watchlistId))
    .orderBy(asc(watchlistItems.addedAt));
  const notes = collectNotes(items);
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    symbols: items.map((i) => i.symbol),
    ...(notes ? { notes } : {}),
  };
}

/**
 * Registers user watchlist routes (all require authentication):
 * - `GET    /watchlists`              — list the caller's watchlists with their symbols.
 * - `POST   /watchlists`              — create a new watchlist for the caller.
 * - `PATCH  /watchlists/:id`          — rename a watchlist the caller owns.
 * - `DELETE /watchlists/:id`          — delete a watchlist the caller owns (cascades items).
 * - `POST   /watchlists/:id/items`    — add a symbol (idempotent).
 * - `PATCH  /watchlists/:id/items/:symbol` — set or clear a symbol's note.
 * - `DELETE /watchlists/:id/items/:symbol` — remove a symbol (idempotent).
 *
 * Watchlists are user-scoped, not game-scoped. Any `:id` that does not belong
 * to the caller returns 404 (no leaking existence). Duplicate names/symbols
 * are treated as idempotent — the existing record is returned rather than 409.
 *
 * Growth is capped by `WATCHLIST_MAX_PER_USER` and `WATCHLIST_MAX_ITEMS`; a
 * write past either answers 409. The rows are an input to the price poller's
 * per-tick symbol set, so an unbounded list is upstream load everyone shares.
 * `limits` enforces the per-user watchlist caps, each counted and inserted
 * under a per-user lock so parallel writes cannot pass the same count.
 */
export function watchlistRoutes(db: Db, limits: Limits) {
  return async function (rawApp: FastifyInstance): Promise<void> {
    const app = rawApp.withTypeProvider<ZodTypeProvider>();
    const { watchlists, watchlistItems } = schema;
    // Holds each cap's count to its insert. A transaction would not: on Postgres
    // at READ COMMITTED two of them both count below the cap and both insert.
    // Exact within one process, which the single-host deployment provides.
    const capLock = new KeyedLock();

    app.get('/watchlists', {
      onRequest: rawApp.authenticate,
      schema: {
        tags: ['Watchlists'],
        summary: "List the caller's watchlists with their symbols.",
        security: [{ bearerAuth: [] }],
      },
    }, async (request, reply) => {
      const userId = request.user.id;
      const lists = await db
        .select({ id: watchlists.id, name: watchlists.name, createdAt: watchlists.createdAt })
        .from(watchlists)
        .where(eq(watchlists.userId, userId))
        .orderBy(asc(watchlists.createdAt));

      if (lists.length === 0) return reply.status(200).send([]);

      const items = await db
        .select({
          watchlistId: watchlistItems.watchlistId,
          symbol: watchlistItems.symbol,
          note: watchlistItems.note,
          addedAt: watchlistItems.addedAt,
        })
        .from(watchlistItems)
        .innerJoin(watchlists, eq(watchlistItems.watchlistId, watchlists.id))
        .where(eq(watchlists.userId, userId))
        .orderBy(asc(watchlistItems.addedAt));

      const itemsByList = new Map<string, Array<{ symbol: string; note: string | null }>>();
      for (const item of items) {
        const list = itemsByList.get(item.watchlistId) ?? [];
        list.push({ symbol: item.symbol, note: item.note });
        itemsByList.set(item.watchlistId, list);
      }

      const result: Watchlist[] = lists.map((l) => {
        const listItems = itemsByList.get(l.id) ?? [];
        const notes = collectNotes(listItems);
        return {
          id: l.id,
          name: l.name,
          createdAt: l.createdAt,
          symbols: listItems.map((i) => i.symbol),
          ...(notes ? { notes } : {}),
        };
      });
      return reply.status(200).send(result);
    });

    app.post('/watchlists', {
      onRequest: rawApp.authenticate,
      schema: {
        tags: ['Watchlists'],
        summary: 'Create a new watchlist (idempotent on name).',
        security: [{ bearerAuth: [] }],
        body: createBodySchema,
      },
    }, async (request, reply) => {
      const userId = request.user.id;
      const { name } = request.body;

      // Idempotent: if a list with this name already exists, return it.
      const [existing] = await db
        .select({ id: watchlists.id })
        .from(watchlists)
        .where(and(eq(watchlists.userId, userId), eq(watchlists.name, name)));
      if (existing) {
        const loaded = await loadWatchlistForUser(db, existing.id, userId);
        return reply.status(200).send(loaded);
      }

      // Checked only on the branch that inserts, so a user at the cap can still
      // fetch an existing list by name above.
      const inserted = await capLock.run(userId, async () => {
        await limits.enforcer.enforceCount(request, 'watchlists', db, { userId });
        try {
          return await db.insert(watchlists).values({ userId, name }).returning();
        } catch (err: unknown) {
          // A parallel create of the same name won the unique index after the
          // check above. Create is idempotent on name, so the answer is the
          // winner's list, as it would have been a moment later. Any other
          // failure is a fault.
          if (!isUniqueConstraintError(err)) throw err;
          return null;
        }
      });
      if (inserted === null) {
        const [winner] = await db
          .select({ id: watchlists.id })
          .from(watchlists)
          .where(and(eq(watchlists.userId, userId), eq(watchlists.name, name)));
        if (!winner) return reply.status(500).send({ error: 'Failed to create watchlist' });
        return reply.status(200).send(await loadWatchlistForUser(db, winner.id, userId));
      }
      const [row] = inserted;
      if (!row) return reply.status(500).send({ error: 'Failed to create watchlist' });
      const loaded = await loadWatchlistForUser(db, row.id, userId);
      return reply.status(201).send(loaded);
    });

    app.patch(
      '/watchlists/:id',
      {
        onRequest: rawApp.authenticate,
        schema: {
          tags: ['Watchlists'],
          summary: 'Rename a watchlist.',
          security: [{ bearerAuth: [] }],
          params: watchlistIdParamsSchema,
          body: renameBodySchema,
        },
      },
      async (request, reply) => {
        const userId = request.user.id;
        const watchlistId = request.params.id;

        const existing = await loadWatchlistForUser(db, watchlistId, userId);
        if (!existing) return reply.status(404).send({ error: 'Watchlist not found' });

        try {
          await db
            .update(watchlists)
            .set({ name: request.body.name })
            .where(and(eq(watchlists.id, watchlistId), eq(watchlists.userId, userId)));
        } catch (err: unknown) {
          // Only the (userId, name) unique index makes a 409; any other failure is
          // a fault that a "name taken" answer would hide.
          if (!isUniqueConstraintError(err)) throw err;
          return reply.status(409).send({ error: 'A watchlist with that name already exists' });
        }

        const updated = await loadWatchlistForUser(db, watchlistId, userId);
        return reply.status(200).send(updated);
      },
    );

    app.delete(
      '/watchlists/:id',
      {
        onRequest: rawApp.authenticate,
        schema: {
          tags: ['Watchlists'],
          summary: 'Delete a watchlist (cascades items).',
          security: [{ bearerAuth: [] }],
          params: watchlistIdParamsSchema,
        },
      },
      async (request, reply) => {
        const userId = request.user.id;
        const watchlistId = request.params.id;

        const existing = await loadWatchlistForUser(db, watchlistId, userId);
        if (!existing) return reply.status(404).send({ error: 'Watchlist not found' });

        await db
          .delete(watchlists)
          .where(and(eq(watchlists.id, watchlistId), eq(watchlists.userId, userId)));
        return reply.status(204).send();
      },
    );

    app.post(
      '/watchlists/:id/items',
      {
        onRequest: rawApp.authenticate,
        // Every row added here is fetched by the price poller on behalf of this
        // user whenever they hold a live socket, so the write path gets a cap of
        // its own on top of the per-list ceiling below.
        config: { rateLimit: withPrivilegedIp(limits.config, { max: 60, timeWindow: '1 minute' }) },
        schema: {
          tags: ['Watchlists'],
          summary: 'Add a symbol to a watchlist (idempotent).',
          security: [{ bearerAuth: [] }],
          params: watchlistIdParamsSchema,
          body: addItemBodySchema,
        },
      },
      async (request, reply) => {
        const userId = request.user.id;
        const watchlistId = request.params.id;
        const { symbol } = request.body;

        const existing = await loadWatchlistForUser(db, watchlistId, userId);
        if (!existing) return reply.status(404).send({ error: 'Watchlist not found' });

        if (!existing.symbols.includes(symbol)) {
          await capLock.run(userId, async () => {
            await limits.enforcer.enforceCount(request, 'watchlistItems', db, { watchlistId });
            try {
              await db.insert(watchlistItems).values({ watchlistId, symbol });
            } catch (err: unknown) {
              // A parallel add of the same symbol won the unique index: the add is
              // idempotent, so that is a success. Anything else (the list deleted
              // mid-request, a locked database) must not come back as a 200.
              if (!isUniqueConstraintError(err)) throw err;
            }
          });
        }
        const updated = await loadWatchlistForUser(db, watchlistId, userId);
        return reply.status(200).send(updated);
      },
    );

    app.patch(
      '/watchlists/:id/items/:symbol',
      {
        onRequest: rawApp.authenticate,
        // Autosaved from a textarea as the user types, so the client debounces
        // and this bounds what a stuck debounce (or a script) can push through.
        config: { rateLimit: withPrivilegedIp(limits.config, { max: 120, timeWindow: '1 minute' }) },
        schema: {
          tags: ['Watchlists'],
          summary: "Set or clear a symbol's note on a watchlist.",
          security: [{ bearerAuth: [] }],
          params: watchlistItemParamsSchema,
          body: setNoteBodySchema,
        },
      },
      async (request, reply) => {
        const userId = request.user.id;
        const watchlistId = request.params.id;
        const symbol = request.params.symbol.toUpperCase();
        const { note } = request.body;

        const existing = await loadWatchlistForUser(db, watchlistId, userId);
        if (!existing) return reply.status(404).send({ error: 'Watchlist not found' });
        // Unlike the sibling DELETE, this is not a no-op on an absent symbol —
        // a note with nothing to attach to would be silently discarded.
        if (!existing.symbols.includes(symbol)) {
          return reply.status(404).send({ error: 'Symbol not on this watchlist' });
        }

        await db
          .update(watchlistItems)
          // Blank clears rather than storing '', so `collectNotes` stays sparse.
          .set({ note: note.length > 0 ? note : null })
          .where(and(eq(watchlistItems.watchlistId, watchlistId), eq(watchlistItems.symbol, symbol)));

        const updated = await loadWatchlistForUser(db, watchlistId, userId);
        return reply.status(200).send(updated);
      },
    );

    app.delete(
      '/watchlists/:id/items/:symbol',
      {
        onRequest: rawApp.authenticate,
        schema: {
          tags: ['Watchlists'],
          summary: 'Remove a symbol from a watchlist (idempotent).',
          security: [{ bearerAuth: [] }],
          params: watchlistItemParamsSchema,
        },
      },
      async (request, reply) => {
        const userId = request.user.id;
        const watchlistId = request.params.id;
        const symbol = request.params.symbol.toUpperCase();

        const existing = await loadWatchlistForUser(db, watchlistId, userId);
        if (!existing) return reply.status(404).send({ error: 'Watchlist not found' });

        await db
          .delete(watchlistItems)
          .where(and(eq(watchlistItems.watchlistId, watchlistId), eq(watchlistItems.symbol, symbol)));

        const updated = await loadWatchlistForUser(db, watchlistId, userId);
        return reply.status(200).send(updated);
      },
    );
  };
}
