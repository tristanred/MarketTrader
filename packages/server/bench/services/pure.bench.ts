import type { LeaderboardHistoryPoint, StockDetails, StockQuote, TradeDirection } from '@markettrader/shared';
import { describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import type { StockFundamentals } from '../../src/providers/interface.js';
import { DAILY_PICKS_COUNT, sampleDailyPicks } from '../../src/services/discover/picks.js';
import { checkGameBounds } from '../../src/services/game-bounds.js';
import { statusAt, type GameRecord } from '../../src/services/game-lifecycle.js';
import { replayPosition, type ReplayTrade } from '../../src/services/holdings.js';
import { generateInviteCode } from '../../src/services/invite-code.js';
import { lttb } from '../../src/services/leaderboard-history.js';
import {
  isRegularSessionOpen,
  lastCompletedTradingSession,
  mostRecentTradingSession,
  nextSessionClose,
} from '../../src/services/market-calendar.js';
import { SweepRotation } from '../../src/services/order-lifecycle.js';
import { computeFeatures, rsi } from '../../src/services/stock-analysis/features.js';
import { buildAnalysisPrompt, type AnalysisInput } from '../../src/services/stock-analysis/prompt.js';
import { isTradableSymbol } from '../../src/services/symbol.js';
import {
  computeNewAvgCostBasis,
  computeUnrealizedPnL,
  validateBuy,
  validateSell,
} from '../../src/services/trade.js';
import { bracketExitIssues, stopPriceIssue } from '../../src/services/working-order.js';
import { dailySeries } from '../../tests/helpers/bars.js';
import { bench } from '../helpers/bench.js';
import { benchOptions } from '../helpers/options.js';

// A row marked "(1,000 calls)" loops inside the iteration. One call of those
// functions takes from a few nanoseconds to a fraction of a microsecond, no more
// than the runner's two clock reads around an iteration, so a row of single
// calls would time the runner.
const BATCH = 1000;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = mulberry32(20260311);

function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const a = out[i];
    const b = out[j];
    if (a === undefined || b === undefined) continue;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

function randomWalk(length: number, start: number, step: number): number[] {
  let value = start;
  return Array.from({ length }, () => {
    value *= 1 + (random() - 0.5) * step;
    return value;
  });
}

const HISTORY_START_MS = Date.parse('2026-01-05T14:30:00.000Z');

let replayedQuantity = 0;
const POSITION_TRADES: ReplayTrade[] = Array.from({ length: 200 }, (_, i) => {
  const selling = replayedQuantity > 0 && random() < 0.45;
  const quantity = selling
    ? 1 + Math.floor(random() * replayedQuantity)
    : 1 + Math.floor(random() * 50);
  replayedQuantity += selling ? -quantity : quantity;
  const filledAt = HISTORY_START_MS + i * MINUTE_MS;
  return {
    id: `trade-${String(i).padStart(4, '0')}`,
    direction: selling ? 'sell' : 'buy',
    quantity,
    price: 150 + random() * 20,
    executedAt: new Date(filledAt).toISOString(),
    placedAt: new Date(filledAt - 2_000).toISOString(),
  };
});
const REPLAYED_QUANTITY = replayedQuantity;

interface Fill {
  held: number;
  avgCost: number;
  quantity: number;
  price: number;
  cash: number;
}

const FILLS: Fill[] = Array.from({ length: BATCH }, () => {
  const price = 5 + random() * 495;
  const quantity = 1 + Math.floor(random() * 200);
  return {
    held: quantity + Math.floor(random() * 500),
    avgCost: price * (0.8 + random() * 0.4),
    quantity,
    price,
    cash: quantity * price * 2,
  };
});

interface Exits {
  direction: TradeDirection;
  entry: number;
  above: number;
  below: number;
}

const EXITS: Exits[] = Array.from({ length: BATCH }, (_, i) => {
  const entry = Math.round((5 + random() * 495) * 100) / 100;
  return {
    direction: i % 2 === 0 ? 'buy' : 'sell',
    entry,
    above: Math.round(entry * 110) / 100,
    below: Math.round(entry * 90) / 100,
  };
});

const SWEEP_MAX = 50;
const SWEEP_SYMBOLS = shuffled(
  Array.from({ length: 500 }, (_, i) => `S${i.toString(36).toUpperCase().padStart(3, '0')}`),
);
const rotation = new SweepRotation();

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const TICKERS: string[] = Array.from({ length: BATCH }, (_, i) => {
  const length = 1 + Math.floor(random() * 5);
  let ticker = '';
  for (let c = 0; c < length; c++) ticker += LETTERS[Math.floor(random() * LETTERS.length)] ?? 'A';
  return i % 25 === 0 ? `${ticker}.B` : ticker;
});

const ACTIVE_GAME: GameRecord = {
  id: 'bench-game',
  startDate: '2026-03-01T14:30:00.000Z',
  endDate: '2026-04-01T20:00:00.000Z',
  status: 'active',
};
const ACTIVE_GAME_ZONELESS: GameRecord = {
  ...ACTIVE_GAME,
  startDate: '2026-03-01 14:30:00',
  endDate: '2026-04-01 20:00:00',
};
const GAME_NOW = '2026-03-11T15:00:00.000Z';

// Fixed instants, so the calendar walks the same days whenever this runs:
// a Wednesday at 11:00 in New York, and the Saturday after it.
const MID_SESSION = new Date('2026-03-11T15:00:00.000Z');
const SATURDAY = new Date('2026-03-14T15:00:00.000Z');
const WEDNESDAY_CLOSE_MS = Date.UTC(2026, 2, 11, 20, 0);
const MONDAY_CLOSE_MS = Date.UTC(2026, 2, 16, 20, 0);

const config = RuntimeConfig.fromEnvironment();
const NEW_GAME = {
  startDate: new Date(Date.now() + DAY_MS).toISOString(),
  endDate: new Date(Date.now() + 31 * DAY_MS).toISOString(),
  startingBalance: 100_000,
};

const GAME_IDS = Array.from({ length: BATCH }, (_, i) => `7f1c6a52-0f6e-4f43-9d0b-${String(i).padStart(12, '0')}`);

const HISTORY_TARGET = 240;
const HISTORY_VALUES = randomWalk(10_000, 1_000_000, 0.01);
const HISTORY: LeaderboardHistoryPoint[] = HISTORY_VALUES.map((v, i) => ({
  t: new Date(HISTORY_START_MS + i * 5 * MINUTE_MS).toISOString(),
  v,
  r: 1 + (i % 50),
}));

const CLOSES = randomWalk(250, 180, 0.04);
const BARS = dailySeries(CLOSES);
const FEATURES = computeFeatures(BARS);
if (!FEATURES) throw new Error('250 bars produced no features');

const QUOTE: StockQuote = {
  symbol: 'AAPL',
  price: 187.42,
  change: 1.37,
  changePercent: 0.74,
  fetchedAt: GAME_NOW,
  marketState: 'REGULAR',
  volume: 48_211_300,
  open: 186.1,
  high: 188.03,
  low: 185.77,
};
const DETAILS: StockDetails = {
  symbol: 'AAPL',
  previousClose: 186.05,
  avgVolume: 55_402_100,
  exchange: 'NASDAQ',
  companyName: 'Apple Inc.',
  fetchedAt: GAME_NOW,
};
const FUNDAMENTALS: StockFundamentals = {
  sector: 'Technology',
  industry: 'Consumer Electronics',
  businessSummary:
    'Apple Inc. designs, manufactures, and markets smartphones, personal computers, tablets, wearables, and accessories worldwide. '.repeat(4),
  employees: 164_000,
  marketCap: 2.91e12,
  trailingPE: 29.4,
  forwardPE: 26.8,
  pegRatio: 2.1,
  priceToBook: 46.2,
  priceToSales: 7.5,
  beta: 1.24,
  trailingEps: 6.37,
  forwardEps: 6.99,
  dividendYield: 0.0052,
  payoutRatio: 0.151,
  fiftyTwoWeekLow: 164.08,
  fiftyTwoWeekHigh: 199.62,
  fiftyDayAverage: 184.3,
  twoHundredDayAverage: 181.9,
  totalRevenue: 3.83e11,
  revenueGrowth: 0.021,
  earningsGrowth: 0.107,
  grossMargins: 0.452,
  operatingMargins: 0.301,
  profitMargins: 0.2631,
  returnOnEquity: 1.5190000000000001,
  freeCashflow: 8.27e10,
  totalDebt: 1.08e11,
  totalCash: 6.7e10,
  debtToEquity: 145.8,
  currentRatio: 1.07,
  shortPercentOfFloat: 0.0068,
  analystRecommendation: 'strong_buy',
  analystTargetMean: 201.5,
  analystCount: 38,
  nextEarningsDate: '2026-04-30',
  exDividendDate: '2026-05-09',
};
const ANALYSIS_INPUT: AnalysisInput = {
  symbol: 'AAPL',
  asOf: GAME_NOW,
  quote: QUOTE,
  details: DETAILS,
  features: FEATURES,
  fundamentals: FUNDAMENTALS,
};

describe('holdings and trade arithmetic', () => {
  bench(
    'replayPosition: 200 executed trades',
    () => {
      if (replayPosition(POSITION_TRADES).quantity !== REPLAYED_QUANTITY) throw new Error('replay disagrees with the trades');
    },
    benchOptions(),
  );

  bench(
    'computeNewAvgCostBasis (1,000 calls)',
    () => {
      let sum = 0;
      for (const f of FILLS) sum += computeNewAvgCostBasis(f.held, f.avgCost, f.quantity, f.price);
      if (!(sum > 0)) throw new Error('no cost basis computed');
    },
    benchOptions(),
  );

  bench(
    'computeUnrealizedPnL (1,000 calls)',
    () => {
      let sum = 0;
      for (const f of FILLS) sum += computeUnrealizedPnL(f.held, f.avgCost, f.price);
      if (!Number.isFinite(sum)) throw new Error('no P&L computed');
    },
    benchOptions(),
  );

  bench(
    'validateBuy: affordable (1,000 calls)',
    () => {
      for (const f of FILLS) validateBuy(f.cash, f.price, f.quantity);
    },
    benchOptions(),
  );

  bench(
    'validateSell: shares held (1,000 calls)',
    () => {
      for (const f of FILLS) validateSell(f.held, f.quantity);
    },
    benchOptions(),
  );
});

describe('order validation', () => {
  bench(
    'bracketExitIssues: valid exits (1,000 calls)',
    () => {
      let issues = 0;
      for (const e of EXITS) {
        const long = e.direction === 'buy';
        issues += bracketExitIssues(e.direction, e.entry, long ? e.above : e.below, long ? e.below : e.above).length;
      }
      if (issues !== 0) throw new Error(`${issues} valid exits refused`);
    },
    benchOptions(),
  );

  bench(
    'bracketExitIssues: both exits refused (1,000 calls)',
    () => {
      let issues = 0;
      for (const e of EXITS) {
        const long = e.direction === 'buy';
        issues += bracketExitIssues(e.direction, e.entry, long ? e.below : e.above, long ? e.above : e.below).length;
      }
      if (issues !== 2 * BATCH) throw new Error(`${issues} issues, expected ${2 * BATCH}`);
    },
    benchOptions(),
  );

  bench(
    'stopPriceIssue: stop can rest (1,000 calls)',
    () => {
      let refused = 0;
      for (const e of EXITS) {
        if (stopPriceIssue(e.direction, e.direction === 'buy' ? e.above : e.below, e.entry) !== null) refused++;
      }
      if (refused !== 0) throw new Error(`${refused} resting stops refused`);
    },
    benchOptions(),
  );

  bench(
    'stopPriceIssue: stop already crossed (1,000 calls)',
    () => {
      let refused = 0;
      for (const e of EXITS) {
        if (stopPriceIssue(e.direction, e.direction === 'buy' ? e.below : e.above, e.entry) !== null) refused++;
      }
      if (refused !== BATCH) throw new Error(`${refused} crossed stops refused, expected ${BATCH}`);
    },
    benchOptions(),
  );

  bench(
    'isTradableSymbol (1,000 calls)',
    () => {
      let tradable = 0;
      for (const ticker of TICKERS) if (isTradableSymbol(ticker)) tradable++;
      if (tradable !== BATCH) throw new Error(`${tradable} of ${BATCH} tickers accepted`);
    },
    benchOptions(),
  );

  bench(
    'SweepRotation.take: 500 symbols, 50 per sweep',
    () => {
      if (rotation.take(SWEEP_SYMBOLS, SWEEP_MAX).length !== SWEEP_MAX) throw new Error('sweep not capped');
    },
    benchOptions(),
  );
});

describe('game lifecycle', () => {
  bench(
    'statusAt: ISO dates',
    () => {
      if (statusAt(ACTIVE_GAME, GAME_NOW) !== 'active') throw new Error('game not active');
    },
    benchOptions(),
  );

  bench(
    'statusAt: zone-less dates (as Postgres returns them)',
    () => {
      if (statusAt(ACTIVE_GAME_ZONELESS, GAME_NOW) !== 'active') throw new Error('game not active');
    },
    benchOptions(),
  );

  bench(
    'checkGameBounds: accepted (1,000 calls)',
    () => {
      let refused = 0;
      for (let i = 0; i < BATCH; i++) if (checkGameBounds(NEW_GAME, config) !== null) refused++;
      if (refused !== 0) throw new Error(`${refused} games refused`);
    },
    benchOptions(),
  );

  bench(
    'generateInviteCode',
    () => {
      if (generateInviteCode().length !== 8) throw new Error('code not generated');
    },
    benchOptions(),
  );

  bench(
    'sampleDailyPicks (1,000 calls)',
    () => {
      let picked = 0;
      for (const gameId of GAME_IDS) picked += sampleDailyPicks(gameId, '2026-03-11').length;
      if (picked !== BATCH * DAILY_PICKS_COUNT) throw new Error(`${picked} picks sampled`);
    },
    benchOptions(),
  );

  bench(
    'lttb: 10,000 points to 240',
    () => {
      if (lttb(HISTORY, HISTORY_TARGET).length !== HISTORY_TARGET) throw new Error('history not downsampled');
    },
    benchOptions(),
  );
});

describe('market calendar', () => {
  bench(
    'isRegularSessionOpen: mid-session',
    () => {
      if (!isRegularSessionOpen(MID_SESSION)) throw new Error('session not open');
    },
    benchOptions(),
  );

  bench(
    'mostRecentTradingSession: mid-session',
    () => {
      if (mostRecentTradingSession(MID_SESSION).isoDate !== '2026-03-11') throw new Error('wrong session');
    },
    benchOptions(),
  );

  bench(
    'mostRecentTradingSession: Saturday (walks back to Friday)',
    () => {
      if (mostRecentTradingSession(SATURDAY).isoDate !== '2026-03-13') throw new Error('wrong session');
    },
    benchOptions(),
  );

  bench(
    'lastCompletedTradingSession: mid-session',
    () => {
      if (lastCompletedTradingSession(MID_SESSION).isoDate !== '2026-03-10') throw new Error('wrong session');
    },
    benchOptions(),
  );

  bench(
    'nextSessionClose: mid-session',
    () => {
      if (nextSessionClose(MID_SESSION).getTime() !== WEDNESDAY_CLOSE_MS) throw new Error('wrong close');
    },
    benchOptions(),
  );

  bench(
    'nextSessionClose: Saturday (walks forward to Monday)',
    () => {
      if (nextSessionClose(SATURDAY).getTime() !== MONDAY_CLOSE_MS) throw new Error('wrong close');
    },
    benchOptions(),
  );
});

describe('stock analysis', () => {
  bench(
    'computeFeatures: 250 daily bars',
    () => {
      if (computeFeatures(BARS)?.bars !== BARS.length) throw new Error('features not computed');
    },
    benchOptions(),
  );

  bench(
    'rsi: 14 periods over 250 closes',
    () => {
      if (rsi(CLOSES, 14) === undefined) throw new Error('rsi not computed');
    },
    benchOptions(),
  );

  bench(
    'buildAnalysisPrompt: every block present',
    () => {
      if (!buildAnalysisPrompt(ANALYSIS_INPUT).user.endsWith('<missing>none</missing>')) {
        throw new Error('prompt is missing a block');
      }
    },
    benchOptions(),
  );
});
