import type { GameWithLeaderboard, LeaderboardEntry } from '@markettrader/shared';
import { QueryClient, type QueryKey } from '@tanstack/react-query';
import { describe } from 'vitest';
import { achievementKeys } from '@/api/achievements';
import { applyGameEvent, isAnotherPlayersOrder, type GameEvent, type GameEventScope } from '@/api/game-events';
import { gameKeys } from '@/api/games';
import { leaderboardHistoryKeys } from '@/api/leaderboard-history';
import { tradeKeys } from '@/api/trades';
import {
  classifyClose,
  WS_INVALID_FRAME_CLOSE_CODE,
  WS_LIMIT_EXCEEDED_CLOSE_CODE,
  WS_POLICY_CLOSE_CODE,
  type CloseKind,
} from '@/lib/wsAuth';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

const GAME = 'g-bench';
const OTHER_GAME = 'g-other';
const ME = 'u-0';
const THEM = 'u-1';
const scope: GameEventScope = { gameId: GAME, viewerUserId: ME };

/** Standings for `players` players; a different `seed` gives every one of them different figures. */
function standings(players: number, seed: number): LeaderboardEntry[] {
  const random = mulberry32(players * 31 + seed);
  return Array.from({ length: players }, (_, i) => {
    const cashBalance = cents(random() * 10_000);
    return {
      playerId: `u-${i}`,
      gamePlayerId: `gp-${i}`,
      username: `player${i}`,
      cashBalance,
      totalValue: cents(cashBalance + random() * 20_000),
      rank: 0,
    };
  })
    .sort((a, b) => b.totalValue - a.totalValue)
    .map((entry, i) => ({ ...entry, rank: i + 1 }));
}

function gameDetail(leaderboard: LeaderboardEntry[]): GameWithLeaderboard {
  return {
    id: GAME,
    name: 'Bench game',
    startDate: '2026-05-01T00:00:00Z',
    endDate: '2026-07-01T00:00:00Z',
    startingBalance: 10_000,
    allowShortSelling: false,
    allowLimitOrders: true,
    allowStopOrders: true,
    allowBracketOrders: true,
    allowGTC: true,
    achievementsEnabled: true,
    visibility: 'private',
    inviteCode: null,
    status: 'active',
    createdBy: ME,
    createdAt: '2026-04-30T00:00:00Z',
    leaderboard,
    viewerGamePlayerId: 'gp-0',
  };
}

const detailKey = gameKeys.detail(GAME);
const historyKeys: QueryKey[] = [
  leaderboardHistoryKeys.forGame(GAME, '5d', 60),
  leaderboardHistoryKeys.forGame(GAME, 'all', 240),
];
const ownKeys: QueryKey[] = [
  tradeKeys.working(GAME),
  tradeKeys.pending(GAME),
  tradeKeys.history(GAME),
  tradeKeys.portfolio(GAME),
  detailKey,
];
const untouchedKeys: QueryKey[] = [
  achievementKeys.game(GAME),
  achievementKeys.player(GAME, 'gp-0'),
  gameKeys.detail(OTHER_GAME),
  tradeKeys.working(OTHER_GAME),
  leaderboardHistoryKeys.forGame(OTHER_GAME, '5d', 60),
  achievementKeys.game(OTHER_GAME),
];
const placeholder = { seeded: true };

/**
 * The cache a game page holds, as tests/api/gameEvents.test.ts seeds it. Every
 * query is data only: with no observer and no query function, invalidating one
 * marks it stale and can start no fetch, so a row times the cache work alone.
 */
function seededClient(leaderboard: LeaderboardEntry[]): QueryClient {
  const qc = new QueryClient();
  for (const key of [...historyKeys, ...ownKeys, ...untouchedKeys]) qc.setQueryData(key, placeholder);
  qc.setQueryData(detailKey, gameDetail(leaderboard));
  qc.setQueryData(gameKeys.detail(OTHER_GAME), gameDetail(leaderboard));
  return qc;
}

const isStale = (qc: QueryClient, key: QueryKey) => qc.getQueryState(key)?.isInvalidated === true;

function holdsBoard(qc: QueryClient, board: LeaderboardEntry[]): boolean {
  const held = qc.getQueryData<GameWithLeaderboard>(detailKey)?.leaderboard;
  return (
    held !== undefined &&
    held.length === board.length &&
    board.every((entry, i) => held[i]?.playerId === entry.playerId && held[i]?.totalValue === entry.totalValue)
  );
}

/**
 * Stands in for the refetch an invalidation asks of a mounted query: writes the
 * same data back, which clears the stale mark. Without it only a row's first
 * iteration would invalidate anything; the rest would find the marks already set.
 */
function landRefetches(qc: QueryClient, keys: QueryKey[]): void {
  for (const key of keys) qc.setQueryData(key, qc.getQueryData(key));
}

const BOARD_SIZES = [10, 50, 200];
const boards = BOARD_SIZES.map((players) => {
  // Two boards with different figures for every player: the same board written
  // twice is equal to what the cache holds, and structural sharing keeps the old one.
  const frames: [LeaderboardEntry[], LeaderboardEntry[]] = [standings(players, 1), standings(players, 2)];
  const qc = seededClient(standings(players, 0));
  for (const frame of frames) {
    applyGameEvent(qc, scope, { event: 'leaderboard_update', data: frame });
    requireInput(holdsBoard(qc, frame), `a ${players}-entry board is written into the game query`);
    requireInput(historyKeys.every((k) => isStale(qc, k)), 'a board marks the leaderboard history stale');
    landRefetches(qc, historyKeys);
    requireInput(!historyKeys.some((k) => isStale(qc, k)), 'a landed refetch clears the stale mark');
  }
  return { players, frames, qc };
});

const viewerClient = seededClient(standings(50, 0));
const ownEvents: { name: string; event: GameEvent }[] = [
  { name: 'trade_executed', event: { event: 'trade_executed', data: { playerId: ME } } },
  { name: 'portfolio_changed', event: { event: 'portfolio_changed', data: { playerId: ME } } },
];
for (const { name, event } of ownEvents) {
  applyGameEvent(viewerClient, scope, event);
  requireInput(ownKeys.every((k) => isStale(viewerClient, k)), `the viewer's ${name} marks their 5 queries stale`);
  landRefetches(viewerClient, ownKeys);
  requireInput(!ownKeys.some((k) => isStale(viewerClient, k)), 'a landed refetch clears the stale mark');
}
requireInput(
  viewerClient.isFetching() === 0 && boards.every((b) => b.qc.isFetching() === 0),
  'no event started a fetch',
);

const theirOrder: GameEvent = { event: 'order_placed', data: { playerId: THEM } };
const ownOrder: GameEvent = { event: 'order_placed', data: { playerId: ME } };
requireInput(isAnotherPlayersOrder(scope, theirOrder) && !isAnotherPlayersOrder(scope, ownOrder), 'orders are told apart');

const OPENED_AT = 1_780_000_000_000;
const closes: { kind: CloseKind; code: number; openedAt: number; closedAt: number }[] = [
  { kind: 'credential-stale', code: WS_POLICY_CLOSE_CODE, openedAt: OPENED_AT, closedAt: OPENED_AT + 900_000 },
  { kind: 'refused', code: WS_POLICY_CLOSE_CODE, openedAt: OPENED_AT, closedAt: OPENED_AT + 40 },
  { kind: 'invalid-frame', code: WS_INVALID_FRAME_CLOSE_CODE, openedAt: OPENED_AT, closedAt: OPENED_AT + 60_000 },
  { kind: 'limit-exceeded', code: WS_LIMIT_EXCEEDED_CLOSE_CODE, openedAt: 0, closedAt: OPENED_AT },
  { kind: 'dropped', code: 1006, openedAt: OPENED_AT, closedAt: OPENED_AT + 60_000 },
];
for (const c of closes) {
  requireInput(classifyClose(c.code, c.openedAt, c.closedAt) === c.kind, `a ${c.kind} close is classified as one`);
}

describe('game events: applyGameEvent (each iteration first lands the refetches the last one asked for)', () => {
  for (const { players, frames, qc } of boards) {
    let turn: 0 | 1 = 0;
    bench(
      `leaderboard_update: ${players} entries`,
      () => {
        landRefetches(qc, historyKeys);
        turn = turn === 0 ? 1 : 0;
        applyGameEvent(qc, scope, { event: 'leaderboard_update', data: frames[turn] });
      },
      benchOptions(),
    );
  }
  for (const { name, event } of ownEvents) {
    bench(
      `${name} for the viewer: 5 queries go stale`,
      () => {
        landRefetches(viewerClient, ownKeys);
        applyGameEvent(viewerClient, scope, event);
      },
      benchOptions(),
    );
  }
  bench('baseline: landing 2 refetches, no event', () => landRefetches(viewerClient, historyKeys), benchOptions());
  bench('baseline: landing 5 refetches, no event', () => landRefetches(viewerClient, ownKeys), benchOptions());
});

describe('game events: whose order', () => {
  bench("isAnotherPlayersOrder: another player's order_placed", () => keep(isAnotherPlayersOrder(scope, theirOrder)), benchOptions());
  bench("isAnotherPlayersOrder: the viewer's own order_placed", () => keep(isAnotherPlayersOrder(scope, ownOrder)), benchOptions());
});

describe('wsAuth: classifyClose', () => {
  for (const c of closes) {
    bench(c.kind, () => keep(classifyClose(c.code, c.openedAt, c.closedAt)), benchOptions());
  }
});
