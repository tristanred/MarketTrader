import type { StockHistoryBar, Trade } from '@markettrader/shared';
import { describe } from 'vitest';
import { foldTick, toCandles, toLinePoints, toVolumeBars, tradesToMarkers } from '@/lib/chart-data';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

const FIRST_BAR = Date.UTC(2026, 4, 1, 13, 30) / 1000;
const BAR_SECONDS = 300;
const SYMBOL = 'AAPL';

function buildBars(count: number): StockHistoryBar[] {
  const random = mulberry32(count);
  const bars: StockHistoryBar[] = [];
  let close = 180;
  for (let i = 0; i < count; i++) {
    const open = close;
    close = cents(Math.max(1, open * (0.995 + random() * 0.01)));
    bars.push({
      time: FIRST_BAR + i * BAR_SECONDS,
      open,
      high: cents(Math.max(open, close) * (1 + random() * 0.002)),
      low: cents(Math.min(open, close) * (1 - random() * 0.002)),
      close,
      volume: Math.floor(random() * 2_000_000),
    });
  }
  return bars;
}

const barSets = [1_000, 5_000].map((count) => ({ count, bars: buildBars(count) }));
for (const { count, bars } of barSets) {
  requireInput(toCandles(bars).length === count, `${count} bars make ${count} candles`);
  requireInput(toLinePoints(bars).length === count, `${count} bars make ${count} line points`);
  requireInput(toVolumeBars(bars).length === count, `${count} bars carry volume`);
}

const tailCandle = toCandles(buildBars(1))[0];
requireInput(tailCandle !== undefined, 'a tail candle to fold ticks into');
const tailTime = tailCandle.time as number;
const tickInside = { time: tailTime + 60, price: tailCandle.close * 1.001 };
const tickPast = { time: tailTime + BAR_SECONDS + 60, price: tailCandle.close * 1.001 };
requireInput(
  foldTick(tailCandle, tickInside, BAR_SECONDS).time === tailCandle.time,
  'a tick inside the bucket extends the tail candle',
);
requireInput(
  foldTick(tailCandle, tickPast, BAR_SECONDS).time === tailTime + BAR_SECONDS,
  'a tick past the bucket opens the next candle',
);

const MARKER_POINTS = 5_000;
const MARKER_TRADES = 500;
const pointTimes = buildBars(MARKER_POINTS).map((b) => b.time);

function buildTrades(count: number): Trade[] {
  const random = mulberry32(count);
  const spanSeconds = MARKER_POINTS * BAR_SECONDS;
  return Array.from({ length: count }, (_, i): Trade => ({
    id: `t-${i}`,
    gamePlayerId: 'gp-0',
    symbol: SYMBOL,
    direction: random() < 0.5 ? 'buy' : 'sell',
    quantity: 1 + Math.floor(random() * 50),
    price: cents(150 + random() * 60),
    executedAt: new Date((FIRST_BAR + random() * spanSeconds) * 1000).toISOString(),
  }));
}

const trades = buildTrades(MARKER_TRADES);
requireInput(
  tradesToMarkers(trades, SYMBOL, pointTimes).length === MARKER_TRADES,
  'every trade lands on a rendered point',
);

describe('chart data: history bars to series', () => {
  for (const { count, bars } of barSets) {
    const n = count.toLocaleString('en-US');
    bench(`toCandles: ${n} bars`, () => keep(toCandles(bars)), benchOptions());
    bench(`toLinePoints: ${n} bars`, () => keep(toLinePoints(bars)), benchOptions());
    bench(`toVolumeBars: ${n} bars`, () => keep(toVolumeBars(bars)), benchOptions());
  }
});

describe('chart data: live ticks and trade markers', () => {
  bench('foldTick: tick inside the tail candle', () => keep(foldTick(tailCandle, tickInside, BAR_SECONDS)), benchOptions());
  bench('foldTick: tick opens the next candle', () => keep(foldTick(tailCandle, tickPast, BAR_SECONDS)), benchOptions());
  bench(
    'tradesToMarkers: 500 trades of the symbol over 5,000 points',
    () => keep(tradesToMarkers(trades, SYMBOL, pointTimes)),
    benchOptions(),
  );
});
