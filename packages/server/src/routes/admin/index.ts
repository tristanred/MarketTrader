import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/index.js';
import type { StockProvider } from '../../providers/index.js';
import type { SystemSettingsService } from '../../services/system-settings.js';
import type { ConfigOverridesService } from '../../services/config-overrides.js';
import type { OrderAnnouncer } from '../../services/order-announcer.js';
import type { Limits } from '../../limits/index.js';
import type { GameLifecycle } from '../../services/game-lifecycle.js';
import { adminUsersRoutes } from './users.js';
import { adminGamesRoutes } from './games.js';
import { adminPortfoliosRoutes } from './portfolios.js';
import { adminTradesRoutes } from './trades.js';
import { adminSystemRoutes } from './system.js';
import { adminAuditRoutes } from './audit.js';
import { adminConfigRoutes } from './config.js';
import { adminLimitsRoutes } from './limits.js';

/**
 * Composes every `/admin/*` sub-route into one plugin. The caller (app.ts) is
 * responsible for first registering `registerAdminGuard(app, db)` so each
 * route can attach `rawApp.requireAdmin` as its `onRequest` pre-handler.
 *
 * `configOverrides` backs `/admin/config` and must be the service that loaded
 * this app's runtime config, so an override lands on the config the app reads.
 * `lifecycle` backs the game routes' status transitions.
 * `limits` and `wsConnectionCount` back `/admin/limits` and
 * `/admin/users/:id/limits`; the counter reads the live socket registries.
 *
 * `announcer` is the app's {@link OrderAnnouncer}: an admin's cancels and
 * force-executes are announced like the player's own.
 */
export function adminRoutes(
  db: Db,
  provider: StockProvider,
  systemSettings: SystemSettingsService,
  configOverrides: ConfigOverridesService,
  limits: Limits,
  wsConnectionCount: (userId: string) => number,
  lifecycle: GameLifecycle,
  announcer: OrderAnnouncer,
) {
  return async function (app: FastifyInstance): Promise<void> {
    await app.register(adminUsersRoutes(db));
    await app.register(adminGamesRoutes(db, lifecycle, announcer));
    await app.register(adminPortfoliosRoutes(db, provider, announcer));
    await app.register(adminTradesRoutes(db, provider, announcer));
    await app.register(adminSystemRoutes(db, systemSettings));
    await app.register(adminConfigRoutes(configOverrides));
    await app.register(adminLimitsRoutes(db, limits, wsConnectionCount));
    await app.register(adminAuditRoutes(db));
  };
}
