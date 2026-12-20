import type { LeaderboardHistoryResponse, LeaderboardHistorySeries, Trade } from '@markettrader/shared';
import { describe } from 'vitest';
import { delta24hPct } from '@/components/game/arena/LeaderboardPanel';
import { analyseHistory } from '@/components/leaderboard/analyse-history';
import { buildFieldEnvelope } from '@/components/leaderboard/PortfolioRaceChart';
import { deriveStats } from '@/components/leaderboard/StandingsTable';
import { groupTrades } from '@/components/TradeHistoryTable';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

const PLAYERS = 50;
const POINTS = 500;
const STARTED_AT = Date.UTC(2026, 4, 1);
const HOUR_MS = 3_600_000;
const STARTING_BALANCE = 10_000;

/** Hourly snapshots of every player's value on a random walk, ranked at each hour as the server ranks them. */
function buildHistory(players: number, points: number): LeaderboardHistoryResponse {
  const random = mulberry32(players * 1009 + points);
  const series: LeaderboardHistorySeries[] = Array.from({ length: players }, (_, p) => ({
    playerId: `u-${p}`,
    username: `player${p}`,
    points: [],
  }));
  const values = series.map(() => STARTING_BALANCE);
  for (let i = 0; i < points; i++) {
    const t = new Date(STARTED_AT + i * HOUR_MS).toISOString();
    for (let p = 0; p < players; p++) values[p] = cents((values[p] ?? 0) * (0.98 + random() * 0.04));
    const byValue = values.map((v, p) => ({ v, p })).sort((a, b) => b.v - a.v);
    byValue.forEach(({ v, p }, at) => series[p]?.points.push({ t, v, r: at + 1 }));
  }
  return {
    range: 'all',
    startedAt: new Date(STARTED_AT).toISOString(),
    endedAt: new Date(STARTED_AT + (points - 1) * HOUR_MS).toISOString(),
    series,
  };
}

const history = buildHistory(PLAYERS, POINTS);
const onePlayer = history.series[0];
requireInput(onePlayer !== undefined && onePlayer.points.length === POINTS, 'a player with 500 points');
requireInput(analyseHistory(history).length > 0, 'the history has highlights');
requireInput(delta24hPct(onePlayer.points) !== null, 'a 24h change can be computed');
requireInput(deriveStats(onePlayer).bestDayPct !== null, 'a player has a best day');

// GameLeaderboardPage asks the server for at most this many points per player.
const PAGE_POINTS = 240;
const pageHistory = buildHistory(PLAYERS, PAGE_POINTS);

const PLOT = { left: 60, top: 40, width: 920, height: 280 };

/** The race chart's value view of `shown`: the `toX` and `toY` it hands {@link buildFieldEnvelope}. */
function valueView(shown: LeaderboardHistoryResponse): { toX: (tIso: string) => number; toY: (v: number) => number } {
  const startMs = new Date(shown.startedAt).getTime();
  const endMs = new Date(shown.endedAt).getTime();
  const values = shown.series.flatMap((s) => s.points.map((p) => p.v));
  const yMin = Math.min(...values);
  const yMax = Math.max(...values);
  return {
    toX: (tIso) => PLOT.left + ((new Date(tIso).getTime() - startMs) / (endMs - startMs)) * PLOT.width,
    toY: (v) => PLOT.top + (1 - (v - yMin) / (yMax - yMin)) * PLOT.height,
  };
}

const view = valueView(history);
const pageView = valueView(pageHistory);
for (const [shown, { toX, toY }] of [[history, view], [pageHistory, pageView]] as const) {
  requireInput(buildFieldEnvelope(shown.series, toX, toY)?.startsWith('M') === true, 'the field has an envelope');
}

const TRADES = 500;

/** Fills across 12 symbols at a few price levels each, so some share a row and some do not. */
function buildTrades(count: number): Trade[] {
  const random = mulberry32(count);
  return Array.from({ length: count }, (_, i): Trade => {
    const symbol = Math.floor(random() * 12);
    return {
      id: `t-${i}`,
      gamePlayerId: 'gp-0',
      symbol: `SYM${symbol}`,
      direction: random() < 0.6 ? 'buy' : 'sell',
      quantity: 1 + Math.floor(random() * 50),
      price: 50 + symbol * 10 + Math.floor(random() * 8) * 0.25,
      executedAt: new Date(STARTED_AT + Math.floor(random() * POINTS * HOUR_MS)).toISOString(),
    };
  });
}

const trades = buildTrades(TRADES);
const groupCount = groupTrades(trades).length;
requireInput(groupCount > 1 && groupCount < TRADES, 'some fills share a row and some do not');

describe('leaderboard page: 50 players × 500 points', () => {
  bench('analyseHistory', () => keep(analyseHistory(history)), benchOptions());
  bench('delta24hPct: one player', () => keep(delta24hPct(onePlayer.points)), benchOptions());
  bench('deriveStats: one player', () => keep(deriveStats(onePlayer)), benchOptions());
  bench(
    'deriveStats: every player (one standings table)',
    () => {
      for (const series of history.series) keep(deriveStats(series));
    },
    benchOptions(),
  );
  bench(
    'buildFieldEnvelope: all 50 series',
    () => keep(buildFieldEnvelope(history.series, view.toX, view.toY)),
    benchOptions(),
  );
});

describe(`leaderboard page: 50 players × ${PAGE_POINTS} points, the most the page requests`, () => {
  bench('analyseHistory', () => keep(analyseHistory(pageHistory)), benchOptions());
  bench(
    'buildFieldEnvelope: all 50 series',
    () => keep(buildFieldEnvelope(pageHistory.series, pageView.toX, pageView.toY)),
    benchOptions(),
  );
});

describe('trade history: groupTrades', () => {
  bench(`${TRADES} trades into ${groupCount} rows`, () => keep(groupTrades(trades)), benchOptions());
});
