import { beforeEach, describe, expect, it } from 'vitest';
import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query';
import type { GameWithLeaderboard, LeaderboardEntry } from '@markettrader/shared';
import { applyGameEvent, isAnotherPlayersOrder, type GameEventScope } from '../../src/api/game-events';
import { gameKeys } from '../../src/api/games';
import { tradeKeys } from '../../src/api/trades';
import { leaderboardHistoryKeys } from '../../src/api/leaderboard-history';
import { achievementKeys } from '../../src/api/achievements';

const GAME = 'g1';
const OTHER_GAME = 'g2';
const ME = 'u-me';
const THEM = 'u-them';
const scope: GameEventScope = { gameId: GAME, viewerUserId: ME };

const detail: GameWithLeaderboard = {
  id: GAME,
  name: 'Test game',
  startDate: '2026-05-01T00:00:00Z',
  endDate: '2026-06-01T00:00:00Z',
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
  leaderboard: [
    { playerId: ME, gamePlayerId: 'gp-me', username: 'me', cashBalance: 10_000, totalValue: 10_000, rank: 1 },
    { playerId: THEM, gamePlayerId: 'gp-them', username: 'them', cashBalance: 10_000, totalValue: 10_000, rank: 2 },
  ],
  viewerGamePlayerId: 'gp-me',
};

const reordered: LeaderboardEntry[] = [
  { playerId: THEM, gamePlayerId: 'gp-them', username: 'them', cashBalance: 8_200, totalValue: 10_400, rank: 1 },
  { playerId: ME, gamePlayerId: 'gp-me', username: 'me', cashBalance: 10_000, totalValue: 10_000, rank: 2 },
];

/** Every cache entry a game event may touch, for both games. */
const keys = {
  detail: gameKeys.detail(GAME),
  portfolio: tradeKeys.portfolio(GAME),
  history: tradeKeys.history(GAME),
  pending: tradeKeys.pending(GAME),
  working: tradeKeys.working(GAME),
  leaderboardHistory5d: leaderboardHistoryKeys.forGame(GAME, '5d', 60),
  leaderboardHistoryAll: leaderboardHistoryKeys.forGame(GAME, 'all', 240),
  achievementsFeed: achievementKeys.game(GAME),
  achievementsMine: achievementKeys.player(GAME, 'gp-me'),
  otherDetail: gameKeys.detail(OTHER_GAME),
  otherWorking: tradeKeys.working(OTHER_GAME),
  otherLeaderboardHistory: leaderboardHistoryKeys.forGame(OTHER_GAME, '5d', 60),
  otherAchievements: achievementKeys.game(OTHER_GAME),
} satisfies Record<string, QueryKey>;
type Name = keyof typeof keys;

let qc: QueryClient;

beforeEach(() => {
  qc = new QueryClient();
  for (const [name, key] of Object.entries(keys)) {
    qc.setQueryData(key, name === 'detail' || name === 'otherDetail' ? detail : { seeded: name });
  }
});

/** Names of the seeded entries the event left invalidated, sorted. */
function staleAfter(...events: Parameters<typeof applyGameEvent>[2][]): Name[] {
  for (const e of events) applyGameEvent(qc, scope, e);
  return (Object.keys(keys) as Name[]).filter((n) => qc.getQueryState(keys[n])?.isInvalidated).sort();
}

const by = (playerId: string) => ({ playerId });

describe('applyGameEvent', () => {
  describe('leaderboard_update', () => {
    it('writes the entries where the leaderboard panel reads them and keeps the rest of the game', () => {
      applyGameEvent(qc, scope, { event: 'leaderboard_update', data: reordered });
      expect(qc.getQueryData<GameWithLeaderboard>(keys.detail)).toEqual({ ...detail, leaderboard: reordered });
      expect(qc.getQueryData<GameWithLeaderboard>(keys.otherDetail)).toEqual(detail);
    });

    it('marks every range of this game’s leaderboard history stale, and nothing else', () => {
      expect(staleAfter({ event: 'leaderboard_update', data: reordered })).toEqual([
        'leaderboardHistory5d',
        'leaderboardHistoryAll',
      ]);
    });

    // The viewer's own order refetches the game; another player's fill and its
    // standings can land while that GET is out, and the GET was answered first.
    it('is not overwritten by a game refetch that was already in flight', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(keys.detail, detail);
      const answers: ((game: GameWithLeaderboard) => void)[] = [];
      const observer = new QueryObserver(client, {
        queryKey: keys.detail,
        queryFn: () => new Promise<GameWithLeaderboard>((resolve) => answers.push(resolve)),
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => {});

      applyGameEvent(client, scope, { event: 'order_placed', data: by(ME) });
      expect(answers).toHaveLength(1);
      applyGameEvent(client, scope, { event: 'leaderboard_update', data: reordered });
      answers[0]?.(detail);
      await Promise.resolve();
      await Promise.resolve();

      expect(client.getQueryData<GameWithLeaderboard>(keys.detail)?.leaderboard).toEqual(reordered);
      // The game is fetched again from after the frame, so its other fields catch up too.
      expect(answers).toHaveLength(2);
      unsubscribe();
    });

    it('does not seed a game the cache has never loaded', () => {
      const empty = new QueryClient();
      applyGameEvent(empty, scope, { event: 'leaderboard_update', data: reordered });
      expect(empty.getQueryData(keys.detail)).toBeUndefined();
    });

    it('is idempotent', () => {
      const e = { event: 'leaderboard_update', data: reordered } as const;
      applyGameEvent(qc, scope, e);
      const once = qc.getQueryData(keys.detail);
      applyGameEvent(qc, scope, e);
      expect(qc.getQueryData(keys.detail)).toBe(once);
    });
  });

  describe('trade_executed', () => {
    // Another player's fill moves only the standings, and those arrive in the
    // leaderboard_update that follows it. It cannot change the viewer's cash,
    // holdings, orders or history, and refetching the game here would put
    // every viewer's GET behind every trade and undo the server's throttle.
    it("refreshes nothing of the viewer's own on another player's fill", () => {
      expect(staleAfter({ event: 'trade_executed', data: by(THEM) })).toEqual([]);
    });

    it("refreshes the viewer's history, portfolio and leaderboard row on their own fill", () => {
      expect(staleAfter({ event: 'trade_executed', data: by(ME) })).toEqual([
        'detail',
        'history',
        'pending',
        'portfolio',
        'working',
      ]);
    });
  });

  // The server will send order events only to the order's owner. Until it
  // does, another player's arrives with their id and must change nothing.
  describe("another player's order", () => {
    const theirs = [
      { event: 'order_placed', data: by(THEM) },
      { event: 'order_cancelled', data: by(THEM) },
      { event: 'order_triggered', data: by(THEM) },
    ] as const;

    it.each(theirs)('$event refreshes nothing and writes nothing', (e) => {
      expect(staleAfter(e)).toEqual([]);
      expect(qc.getQueryData(keys.detail)).toEqual(detail);
    });

    it.each(theirs)('$event is nobody’s own before sign-in', (e) => {
      applyGameEvent(qc, { gameId: GAME, viewerUserId: null }, e);
      expect((Object.keys(keys) as Name[]).filter((n) => qc.getQueryState(keys[n])?.isInvalidated)).toEqual([]);
    });

    it('is told apart from the viewer’s own', () => {
      expect(theirs.every((e) => isAnotherPlayersOrder(scope, e))).toBe(true);
      expect(theirs.some((e) => isAnotherPlayersOrder(scope, { ...e, data: by(ME) }))).toBe(false);
      expect(isAnotherPlayersOrder(scope, { event: 'trade_executed', data: by(THEM) })).toBe(false);
    });
  });

  describe("the viewer's own order", () => {
    it('order_placed refreshes their open orders, buying power and leaderboard row, not their executed history', () => {
      expect(staleAfter({ event: 'order_placed', data: by(ME) })).toEqual([
        'detail',
        'pending',
        'portfolio',
        'working',
      ]);
    });

    it('order_cancelled refreshes the same', () => {
      expect(staleAfter({ event: 'order_cancelled', data: by(ME) })).toEqual([
        'detail',
        'pending',
        'portfolio',
        'working',
      ]);
    });

    it('order_triggered refreshes the working list', () => {
      expect(staleAfter({ event: 'order_triggered', data: by(ME) })).toEqual(['working']);
    });
  });

  describe('portfolio_changed', () => {
    it("refreshes all of the viewer's own data: an admin or a reset changed it", () => {
      expect(staleAfter({ event: 'portfolio_changed', data: by(ME) })).toEqual([
        'detail',
        'history',
        'pending',
        'portfolio',
        'working',
      ]);
    });

    it("is ignored when it names someone else (the server sends it only to its player)", () => {
      expect(staleAfter({ event: 'portfolio_changed', data: by(THEM) })).toEqual([]);
    });
  });

  it("achievement_unlocked refreshes this game's feed and every player's view of it", () => {
    expect(staleAfter({ event: 'achievement_unlocked' })).toEqual(['achievementsFeed', 'achievementsMine']);
  });

  it('treats nothing as the viewer’s own before sign-in', () => {
    applyGameEvent(qc, { gameId: GAME, viewerUserId: null }, { event: 'trade_executed', data: by(ME) });
    expect(qc.getQueryState(keys.portfolio)?.isInvalidated).toBe(false);
  });
});
