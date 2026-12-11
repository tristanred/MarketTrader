import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { schema } from '../../db/index.js';
import { recordAdminAction } from '../../services/admin-audit.js';
import { cancelOpenOrder, OpenOrderNotFoundError } from '../../services/order-lifecycle.js';
import { isOpenOrderStatus } from '../../services/open-order.js';
import { fillOpenOrder } from '../../services/trade.js';
import { emitTradeEvents } from '../../services/trade-emit.js';
import type { StockProvider } from '../../providers/index.js';
import { TradeError } from '../../providers/index.js';
import { creditCash, debitCash } from '../../services/cash.js';
import { holdsOwnReservation, reverseFill } from '../../services/order-reservation.js';
import { statusAt } from '../../services/game-lifecycle.js';
import { HoldingHistoryMismatchError, repriceBuyInHolding } from '../../services/holdings.js';
import { AdminRefusal } from './refusal.js';
import type { EventBus } from '../../events/bus.js';
import type { GameClientRegistry } from '../../ws/registry.js';
import type { TradeDirection } from '@markettrader/shared';

const RACE_LOST = {
  error: 'race_lost',
  message: 'The trade or the player’s cash or holding changed while this was being applied; nothing was changed. Reload and try again.',
} as const;

const idParams = z.object({ id: z.string() });
const forceExecBody = z.object({ price: z.number().positive().optional() });
const priceBody = z.object({ price: z.number().positive() });

/**
 * Registers admin trade-surgery routes (all require requireAdmin):
 *   DELETE /admin/trades/:id           — cancel a working/pending trade
 *   POST   /admin/trades/:id/force-execute  — fill a working/pending trade now
 *                                        (refused outside an active game, and for a
 *                                        bracket leg whose entry has not filled)
 *   POST   /admin/trades/:id/reverse   — undo an executed trade (refuses if
 *                                        it would violate cash/holding invariants,
 *                                        or take shares an open sell order holds)
 *   PATCH  /admin/trades/:id/price     — adjust the recorded fill price; cash
 *                                        delta is applied, holdings unchanged.
 *                                        Refuses if it would push cash < 0.
 */
export function adminTradesRoutes(
  db: Db,
  provider: StockProvider,
  bus?: EventBus,
  registry?: GameClientRegistry,
) {
  return async function (rawApp: FastifyInstance): Promise<void> {
    const app = rawApp.withTypeProvider<ZodTypeProvider>();
    const { trades, gamePlayers, portfolios } = schema;

    app.delete('/admin/trades/:id', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Cancel a working/pending trade.', security: [{ bearerAuth: [] }], params: idParams },
    }, async (request, reply) => {
      const { id } = request.params;
      const adminId = request.user.id;

      const [trade] = await db.select().from(trades).where(eq(trades.id, id)).limit(1);
      if (!trade) return reply.status(404).send({ error: 'Trade not found' });
      if (!isOpenOrderStatus(trade.status)) {
        return reply.status(409).send({ error: 'invalid_status', message: `Trade is ${trade.status}` });
      }

      // Through the one cancel, so whatever the order holds (cash for a buy,
      // shares for a sell) is released with it.
      try {
        await cancelOpenOrder(db, { gamePlayerId: trade.gamePlayerId, tradeId: id, reason: 'admin_cancel' });
      } catch (err) {
        if (err instanceof OpenOrderNotFoundError) {
          return reply.status(409).send({ error: 'race_lost' });
        }
        throw err;
      }

      await db.transaction(async (tx) => {
        await recordAdminAction(tx, {
          adminUserId: adminId,
          action: 'trade.cancel',
          targetType: 'trade',
          targetId: id,
          before: { status: trade.status },
        });
      });

      return reply.status(204).send();
    });

    app.post('/admin/trades/:id/force-execute', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Fill a working/pending trade at current quote or override price.', security: [{ bearerAuth: [] }], params: idParams, body: forceExecBody },
    }, async (request, reply) => {
      const { id } = request.params;
      const { price: overridePrice } = request.body;
      const adminId = request.user.id;

      const [trade] = await db.select().from(trades).where(eq(trades.id, id)).limit(1);
      if (!trade) return reply.status(404).send({ error: 'Trade not found' });
      if (!isOpenOrderStatus(trade.status)) {
        return reply.status(409).send({ error: 'invalid_status', message: `Trade is ${trade.status}` });
      }
      const refusal = await forceExecuteRefusal(trade);
      if (refusal) return reply.status(409).send(refusal);

      const price = overridePrice ?? (await provider.getQuote(trade.symbol)).price;

      try {
        const result = await fillOpenOrder(db, trade, price);
        const executed = result.trade;

        await db.transaction(async (tx) => {
          await recordAdminAction(tx, {
            adminUserId: adminId,
            action: 'trade.force_execute',
            targetType: 'trade',
            targetId: id,
            before: { status: trade.status, price: trade.price },
            after: { status: 'executed', price },
            metadata: { overrideUsed: overridePrice !== undefined },
          });
        });

        // Emit on the in-process bus so the achievement engine (and any
        // other domain-event consumer) treats an admin-driven force-execute
        // the same as a normal fill. Also broadcast `trade_executed` over
        // the per-game WebSocket so connected clients refresh their
        // portfolio / activity panels without waiting for a manual refresh.
        // Mirrors the emit + broadcast pair in routes/trading.ts.
        if (bus || registry) {
          // The trades table has no gameId/userId columns; resolve both
          // via gamePlayers in one lookup so we don't issue two queries.
          const [player] = await db
            .select({ gameId: gamePlayers.gameId, userId: gamePlayers.userId })
            .from(gamePlayers)
            .where(eq(gamePlayers.id, trade.gamePlayerId))
            .limit(1);
          if (player) {
            if (bus) {
              void bus.emit({
                type: 'trade.executed',
                gameId: player.gameId,
                gamePlayerId: trade.gamePlayerId,
                symbol: trade.symbol,
                direction: trade.direction as TradeDirection,
                quantity: trade.quantity,
                price: Number(executed.price),
                tradeId: id,
                executedAt: executed.executedAt!,
                origin: 'admin',
              });
              const [updated] = await db
                .select({ cashBalance: gamePlayers.cashBalance })
                .from(gamePlayers)
                .where(eq(gamePlayers.id, trade.gamePlayerId))
                .limit(1);
              void emitTradeEvents({
                bus,
                db,
                provider,
                gameId: player.gameId,
                gamePlayerId: trade.gamePlayerId,
                cashAfter: Number(updated?.cashBalance ?? 0),
                symbol: trade.symbol,
                direction: trade.direction as 'buy' | 'sell',
                quantity: trade.quantity,
                result,
                executedAt: executed.executedAt!,
              }).catch((err) => {
                request.log?.error({ err }, 'failed to emit trade follow-on events');
              });
            }
            if (registry) {
              registry.broadcast(player.gameId, {
                event: 'trade_executed',
                data: {
                  playerId: player.userId,
                  symbol: trade.symbol,
                  direction: trade.direction as TradeDirection,
                  quantity: trade.quantity,
                  price: Number(executed.price),
                  executedAt: executed.executedAt!,
                },
              });
            }
          }
        }

        return reply.status(200).send(executed);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.status(409).send({ error: 'execute_failed', message: msg });
      }
    });

    /**
     * Why an open order may not be force-executed, or null. The stored game
     * status can lag the clock, so the dates decide ({@link statusAt}). A leg
     * of an unfilled bracket would sell shares the bracket never bought and
     * cancel its sibling, leaving the entry with no exits.
     */
    async function forceExecuteRefusal(trade: typeof trades.$inferSelect): Promise<{ error: string; message: string } | null> {
      const { games } = schema;
      const [game] = await db
        .select({ id: games.id, startDate: games.startDate, endDate: games.endDate, status: games.status })
        .from(gamePlayers)
        .innerJoin(games, eq(gamePlayers.gameId, games.id))
        .where(eq(gamePlayers.id, trade.gamePlayerId))
        .limit(1);
      const status = game ? statusAt(game, new Date().toISOString()) : null;
      if (status !== 'active') {
        return { error: 'game_not_active', message: `Orders can only be filled in an active game; this game is ${status ?? 'gone'}.` };
      }
      if (!holdsOwnReservation(trade) && trade.parentTradeId != null) {
        const [entry] = await db
          .select({ status: trades.status })
          .from(trades)
          .where(eq(trades.id, trade.parentTradeId))
          .limit(1);
        if (entry?.status !== 'executed') {
          return {
            error: 'bracket_entry_not_filled',
            message: 'This take-profit or stop-loss leg waits for its bracket entry to fill; fill or cancel the entry first.',
          };
        }
      }
      return null;
    }

    app.post('/admin/trades/:id/reverse', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Undo an executed trade; refuses if it would violate cash/holding invariants.', security: [{ bearerAuth: [] }], params: idParams },
    }, async (request, reply) => {
      const { id } = request.params;
      const adminId = request.user.id;

      const [trade] = await db.select().from(trades).where(eq(trades.id, id)).limit(1);
      if (!trade) return reply.status(404).send({ error: 'Trade not found' });
      if (trade.status !== 'executed' || trade.price == null) {
        return reply.status(409).send({ error: 'invalid_status', message: 'Only executed trades can be reversed.' });
      }

      const price = Number(trade.price);
      const amount = price * trade.quantity;
      const undoingBuy = trade.direction === 'buy';

      try {
        await db.transaction(async (tx) => {
          // Read inside the transaction, so the refusals below describe the
          // rows the guarded writes are about to change.
          const [pl] = await tx
            .select({ cashBalance: gamePlayers.cashBalance })
            .from(gamePlayers)
            .where(eq(gamePlayers.id, trade.gamePlayerId))
            .limit(1);
          if (!pl) throw new AdminRefusal(404, { error: 'Player not found for this trade' });
          const [hold] = await tx
            .select({ quantity: portfolios.quantity, reservedQuantity: portfolios.reservedQuantity })
            .from(portfolios)
            .where(and(eq(portfolios.gamePlayerId, trade.gamePlayerId), eq(portfolios.symbol, trade.symbol)))
            .limit(1);
          const currentQty = hold?.quantity ?? 0;
          const reserved = hold?.reservedQuantity ?? 0;
          const currentCash = Number(pl.cashBalance);

          // Undoing a buy refunds cash and removes shares; undoing a sell
          // charges cash and hands the shares back.
          const newCash = undoingBuy ? currentCash + amount : currentCash - amount;
          const newQty = undoingBuy ? currentQty - trade.quantity : currentQty + trade.quantity;

          if (newCash < 0 || newQty < 0) {
            throw new AdminRefusal(409, {
              error: 'would_violate_invariants',
              message: 'Reversing this trade would push cash or holdings negative.',
              projected: { cashBalance: newCash, quantity: newQty },
            });
          }
          if (newQty < reserved) {
            throw new AdminRefusal(409, {
              error: 'shares_reserved',
              message: `Open sell orders hold ${reserved} of these ${currentQty} share(s). Cancel those orders before reversing this buy.`,
              reservedQuantity: reserved,
            });
          }

          await reverseFill(
            tx,
            {
              gamePlayerId: trade.gamePlayerId,
              symbol: trade.symbol,
              direction: trade.direction as TradeDirection,
              quantity: trade.quantity,
              price,
            },
            new Date().toISOString(),
          );

          // Guarded on the status and price the amount was computed from, so two
          // reversals cannot both apply, nor one undo a price an edit replaced.
          const flipped = await tx
            .update(trades)
            .set({ status: 'cancelled', cancelledAt: new Date().toISOString(), cancelReason: 'admin_reverse' })
            .where(and(eq(trades.id, id), eq(trades.status, 'executed'), eq(trades.price, price)))
            .returning({ id: trades.id });
          if (flipped.length === 0) throw new AdminRefusal(409, RACE_LOST);

          await recordAdminAction(tx, {
            adminUserId: adminId,
            action: 'trade.reverse',
            targetType: 'trade',
            targetId: id,
            before: { status: 'executed', cashBalance: currentCash, quantity: currentQty },
            after: { status: 'cancelled', cashBalance: newCash, quantity: newQty },
          });
        });
      } catch (err) {
        if (err instanceof AdminRefusal) return reply.status(err.status).send(err.body);
        // A guarded write lost to an order or trade that committed after the read.
        if (err instanceof TradeError && (err.code === 'INSUFFICIENT_SHARES' || err.code === 'INSUFFICIENT_FUNDS')) {
          return reply.status(409).send(RACE_LOST);
        }
        throw err;
      }

      return reply.status(204).send();
    });

    app.patch('/admin/trades/:id/price', {
      onRequest: rawApp.requireAdmin,
      schema: { tags: ['Admin'], summary: 'Adjust the recorded fill price; cash delta is applied and a buy\'s holding cost re-derived. Refuses if cash would go negative or the holding does not match its trades.', security: [{ bearerAuth: [] }], params: idParams, body: priceBody },
    }, async (request, reply) => {
      const { id } = request.params;
      const { price: newPrice } = request.body;
      const adminId = request.user.id;

      const [trade] = await db.select().from(trades).where(eq(trades.id, id)).limit(1);
      if (!trade) return reply.status(404).send({ error: 'Trade not found' });
      if (trade.status !== 'executed' || trade.price == null) {
        return reply.status(409).send({ error: 'invalid_status', message: 'Only executed trades support price edits.' });
      }

      const oldPrice = Number(trade.price);
      // Buy: paid more = cash goes down. Sell: received more = cash goes up.
      const cashDelta = trade.direction === 'buy'
        ? (oldPrice - newPrice) * trade.quantity
        : (newPrice - oldPrice) * trade.quantity;

      try {
        await db.transaction(async (tx) => {
          // Read inside the transaction, so the refusal describes the balance
          // the guarded write below is about to change.
          const [pl] = await tx
            .select({ cashBalance: gamePlayers.cashBalance })
            .from(gamePlayers)
            .where(eq(gamePlayers.id, trade.gamePlayerId))
            .limit(1);
          if (!pl) throw new AdminRefusal(404, { error: 'Player not found for this trade' });
          const newCash = Number(pl.cashBalance) + cashDelta;
          if (newCash < 0) {
            throw new AdminRefusal(409, {
              error: 'would_violate_invariants',
              message: 'Editing price would push cash negative.',
              projected: { cashBalance: newCash },
            });
          }

          if (cashDelta >= 0) await creditCash(tx, trade.gamePlayerId, cashDelta);
          else await debitCash(tx, trade.gamePlayerId, -cashDelta);

          // A buy's price is folded into the holding's average cost; a sell's is not.
          if (trade.direction === 'buy') {
            const position = { gamePlayerId: trade.gamePlayerId, symbol: trade.symbol };
            if (!(await repriceBuyInHolding(tx, position, id, newPrice))) {
              throw new AdminRefusal(409, RACE_LOST);
            }
          }

          // Guarded on the status and price the delta was computed from, so an
          // edit cannot apply to a trade a reversal or another edit changed since.
          const edited = await tx
            .update(trades)
            .set({ price: newPrice })
            .where(and(eq(trades.id, id), eq(trades.status, 'executed'), eq(trades.price, oldPrice)))
            .returning({ id: trades.id });
          if (edited.length === 0) throw new AdminRefusal(409, RACE_LOST);

          await recordAdminAction(tx, {
            adminUserId: adminId,
            action: 'trade.edit_price',
            targetType: 'trade',
            targetId: id,
            before: { price: oldPrice },
            after: { price: newPrice },
            metadata: { cashDelta },
          });
        });
      } catch (err) {
        if (err instanceof AdminRefusal) return reply.status(err.status).send(err.body);
        if (err instanceof HoldingHistoryMismatchError) {
          return reply.status(409).send({ error: 'holding_history_mismatch', message: err.message });
        }
        // The guarded debit lost to a trade that committed after the read.
        if (err instanceof TradeError && err.code === 'INSUFFICIENT_FUNDS') {
          return reply.status(409).send(RACE_LOST);
        }
        throw err;
      }

      return reply.status(204).send();
    });
  };
}
