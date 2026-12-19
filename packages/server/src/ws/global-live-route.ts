import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/index.js';
import type { GlobalClientRegistry } from './global-registry.js';
import { env } from '../env.js';
import type { WsLimitDeps } from './limits.js';
import { createWsSessions } from './session.js';

/**
 * Registers `/ws/live` — a global authenticated socket used for app-wide
 * chrome data (indices, ticker-tape config). Distinct from
 * `/games/:id/live` which is game-scoped.
 *
 * Admission, the connection cap and the revalidation sweep are the shared
 * session's ({@link createWsSessions}); this route adds no authorization
 * beyond an enabled account and accepts no client frames: any data frame
 * closes the socket with 4400.
 *
 * @param wsLimits - Per-user socket limits (`wsConnections`).
 * @param revalidateIntervalMs - Overrides `WS_REVALIDATE_INTERVAL_MS`; tests
 *   pass a small value to observe a sweep without waiting.
 */
export function globalLiveRoute(
  db: Db,
  registry: GlobalClientRegistry,
  wsLimits: WsLimitDeps,
  revalidateIntervalMs: number = env.WS_REVALIDATE_INTERVAL_MS,
) {
  return async function (app: FastifyInstance): Promise<void> {
    const sessions = createWsSessions<null>(
      app,
      db,
      wsLimits,
      {
        name: 'global ws',
        sweepName: 'global-ws-revalidation',
        upgradesPerMinute: 20,
        registry: {
          add: (socket, userId) => registry.add(userId, socket),
          remove: (socket) => registry.remove(socket),
          sockets: () => registry.sockets(),
        },
        authorize: async () => ({ ok: true, grant: null }),
      },
      revalidateIntervalMs,
    );

    app.get('/ws/live', { websocket: true, config: sessions.routeConfig }, (socket, request) =>
      sessions.accept(socket, request),
    );
  };
}
