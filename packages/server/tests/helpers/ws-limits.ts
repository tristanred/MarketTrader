import type { Db } from '../../src/db/index.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { createLimits } from '../../src/limits/index.js';
import type { WsLimitDeps } from '../../src/ws/limits.js';

/** Anything that can count a user's live sockets — both client registries qualify. */
interface SocketCounter {
  countForUser(userId: string): number;
}

/**
 * The {@link WsLimitDeps} a bare socket app needs, counting sockets across
 * `registries` the way `buildApp` does. Limits are lifted unless `config` is
 * given, matching the `createTestAppWithDb` default; a lifted limit resolves
 * before any database read.
 */
export function wsLimitsFor(
  db: Db,
  registries: readonly SocketCounter[],
  config?: RuntimeConfig,
): WsLimitDeps {
  const runtimeConfig = config ?? RuntimeConfig.fromEnvironment();
  return {
    limits: createLimits({ db, config: runtimeConfig, disabled: config === undefined }),
    config: runtimeConfig,
    countUserSockets: (userId) =>
      registries.reduce((sum, registry) => sum + registry.countForUser(userId), 0),
  };
}
