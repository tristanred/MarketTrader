import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { schema } from '../../db/index.js';
import type { StockProvider } from '../../providers/index.js';
import type { PlayerPortfolio } from '@markettrader/shared';
import { recordAdminAction } from '../../services/admin-audit.js';
import { loadPlayerPortfolio } from '../../services/portfolio.js';
import { addShares, removeAvailableShares, SharesReservedError, wipeHoldings } from '../../services/holdings.js';
import { setCashBalance } from '../../services/cash.js';
import { TradeError } from '../../providers/index.js';
import type { OrderAnnouncer } from '../../services/order-announcer.js';
import { AdminRefusal } from './refusal.js';
import { errorResponseSchema, playerPortfolioSchema } from '../_common-schemas.js';

const playerParams = z.object({ playerId: z.string() });

const cashBody = z.object({
  cashBalance: z.number().nonnegative(),
  reason: z.string().max(500).optional(),
});

const holdingsBody = z.object({
  symbol: z.string().min(1).max(10),
  quantityDelta: z.number().int(),
  costBasis: z.number().positive().optional(),
  reason: z.string().max(500).optional(),
});

/**
 * Registers admin portfolio / cash routes (all require requireAdmin):
 *   GET    /admin/players/:playerId/portfolio — read-only enriched view
 *   PATCH  /admin/players/:playerId/cash      — set cashBalance to an absolute value
 *   POST   /admin/players/:playerId/holdings  — add/remove shares of one symbol
 *   DELETE /admin/players/:playerId/holdings  — wipe every holding (cash unchanged)
 *
 * Share edits go through `services/holdings.ts` and never cut into shares an
 * open sell order holds: such an edit is refused with 409 `shares_reserved`
 * until the orders are cancelled. Each change, once committed, sends the player
 * `portfolio_changed` and the game a fresh leaderboard.
 */
export function adminPortfoliosRoutes(db: Db, provider: StockProvider, announcer: OrderAnnouncer) {
  return async function (rawApp: FastifyInstance): Promise<void> {
    const app = rawApp.withTypeProvider<ZodTypeProvider>();
    const { gamePlayers, portfolios } = schema;

    app.get('/admin/players/:playerId/portfolio', {
      onRequest: rawApp.requireAdmin,
      schema: {
        tags: ['Admin'],
        summary: 'Read a player\'s enriched portfolio (cash + holdings + live quotes).',
        description:
          'Same body as GET /games/:id/portfolio. A holding whose priceStatus is "unavailable" is carried at cost.',
        security: [{ bearerAuth: [] }],
        params: playerParams,
        response: { 200: playerPortfolioSchema, 404: errorResponseSchema },
      },
    }, async (request, reply) => {
      const { playerId } = request.params;
      const [player] = await db
        .select({ id: gamePlayers.id, cashBalance: gamePlayers.cashBalance })
        .from(gamePlayers)
        .where(eq(gamePlayers.id, playerId))
        .limit(1);
      if (!player) return reply.status(404).send({ error: 'Player not found' });
      const portfolio: PlayerPortfolio = await loadPlayerPortfolio(
        db,
        provider,
        player.id,
        Number(player.cashBalance),
      );
      return reply.status(200).send(portfolio);
    });

    app.patch('/admin/players/:playerId/cash', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Set a player\'s cash balance to an absolute value.', security: [{ bearerAuth: [] }], params: playerParams, body: cashBody },
    }, async (request, reply) => {
      const { playerId } = request.params;
      const { cashBalance, reason } = request.body;
      const adminId = request.user.id;

      const before = await db.transaction(async (tx) => {
        const previous = await setCashBalance(tx, playerId, cashBalance);
        if (previous == null) return null;
        await recordAdminAction(tx, {
          adminUserId: adminId,
          action: 'portfolio.update_cash',
          targetType: 'portfolio',
          targetId: playerId,
          before: { cashBalance: previous },
          after: { cashBalance },
          metadata: reason ? { reason } : undefined,
        });
        return previous;
      });
      if (before == null) return reply.status(404).send({ error: 'Player not found' });

      await announcer.announce({ kind: 'adjusted', gamePlayerIds: [playerId] });
      return reply.status(204).send();
    });

    app.post('/admin/players/:playerId/holdings', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Adjust holdings: positive delta adds shares, negative removes.', security: [{ bearerAuth: [] }], params: playerParams, body: holdingsBody },
    }, async (request, reply) => {
      const { playerId } = request.params;
      const { symbol, quantityDelta, costBasis, reason } = request.body;
      const adminId = request.user.id;

      if (quantityDelta === 0) return reply.status(400).send({ error: 'quantityDelta must be non-zero' });

      const [player] = await db.select({ id: gamePlayers.id }).from(gamePlayers).where(eq(gamePlayers.id, playerId)).limit(1);
      if (!player) return reply.status(404).send({ error: 'Player not found' });

      const position = { gamePlayerId: playerId, symbol };
      try {
        await db.transaction(async (tx) => {
          // Read inside the transaction, so the refusals below describe the
          // row the guarded writes are about to change.
          const [existing] = await tx
            .select({
              quantity: portfolios.quantity,
              reservedQuantity: portfolios.reservedQuantity,
              avgCostBasis: portfolios.avgCostBasis,
            })
            .from(portfolios)
            .where(and(eq(portfolios.gamePlayerId, playerId), eq(portfolios.symbol, symbol)))
            .limit(1);

          const currentQty = existing?.quantity ?? 0;
          const reserved = existing?.reservedQuantity ?? 0;
          const newQty = currentQty + quantityDelta;
          if (newQty < 0) {
            throw new AdminRefusal(409, {
              error: 'would_violate_invariants',
              message: 'Resulting quantity would be negative.',
            });
          }

          if (quantityDelta > 0) {
            const now = new Date().toISOString();
            if (!existing) {
              if (costBasis === undefined) {
                throw new AdminRefusal(400, { error: 'costBasis is required when creating a new holding' });
              }
              await addShares(tx, position, quantityDelta, costBasis, now);
            } else {
              // With a costBasis the new shares are averaged in; without one
              // the holding's average cost stays as it is.
              await addShares(tx, position, quantityDelta, costBasis ?? Number(existing.avgCostBasis), now, {
                keepAverage: costBasis === undefined,
              });
            }
          } else {
            if (newQty < reserved) {
              throw new AdminRefusal(409, {
                error: 'shares_reserved',
                message: `Open sell orders hold ${reserved} of these ${currentQty} share(s). Cancel those orders before removing more than ${currentQty - reserved}.`,
                reservedQuantity: reserved,
              });
            }
            await removeAvailableShares(tx, position, -quantityDelta);
          }

          await recordAdminAction(tx, {
            adminUserId: adminId,
            action: 'portfolio.adjust_holdings',
            targetType: 'portfolio',
            targetId: playerId,
            before: existing ? { quantity: currentQty, avgCostBasis: Number(existing.avgCostBasis) } : null,
            after: { symbol, quantity: newQty },
            metadata: { quantityDelta, costBasis, reason },
          });
        });
      } catch (err) {
        if (err instanceof AdminRefusal) return reply.status(err.status).send(err.body);
        // The guarded write lost to an order or trade that committed after the read.
        if (err instanceof TradeError && err.code === 'INSUFFICIENT_SHARES') {
          return reply.status(409).send({ error: 'race_lost' });
        }
        throw err;
      }

      await announcer.announce({ kind: 'adjusted', gamePlayerIds: [playerId] });
      return reply.status(204).send();
    });

    app.delete('/admin/players/:playerId/holdings', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Wipe all holdings for a player (cash unchanged).', security: [{ bearerAuth: [] }], params: playerParams },
    }, async (request, reply) => {
      const { playerId } = request.params;
      const adminId = request.user.id;

      const [player] = await db.select({ id: gamePlayers.id }).from(gamePlayers).where(eq(gamePlayers.id, playerId)).limit(1);
      if (!player) return reply.status(404).send({ error: 'Player not found' });

      let result: number;
      try {
        result = await db.transaction(async (tx) => {
          const wiped = await wipeHoldings(tx, playerId);
          await recordAdminAction(tx, {
            adminUserId: adminId,
            action: 'portfolio.wipe_holdings',
            targetType: 'portfolio',
            targetId: playerId,
            metadata: { holdingsWiped: wiped },
          });
          return wiped;
        });
      } catch (err) {
        if (err instanceof SharesReservedError) {
          return reply.status(409).send({
            error: 'shares_reserved',
            message: 'Open sell orders hold shares of some holdings. Cancel those orders first; nothing was wiped.',
            reserved: err.reserved,
          });
        }
        throw err;
      }

      await announcer.announce({ kind: 'adjusted', gamePlayerIds: [playerId] });
      return reply.status(200).send({ holdingsWiped: result });
    });
  };
}
