import type { EnrichedHolding, PlayerPortfolio } from '@markettrader/shared';
import { describe } from 'vitest';
import {
  derivePositionView,
  findHolding,
  holdingsAtCost,
  liveTotalValue,
  resolveMarketPrice,
  valueHolding,
  type PriceInputs,
  type QuotedPrice,
} from '@/lib/positionView';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

const PORTFOLIO_OBSERVED_AT = 1_780_000_000_000;
const TICK_OBSERVED_AT = PORTFOLIO_OBSERVED_AT + 5_000;

interface PricedPortfolio {
  portfolio: PlayerPortfolio;
  livePrices: Record<string, QuotedPrice>;
  unquotedByServer: number;
}

function buildPortfolio(holdingCount: number): PricedPortfolio {
  const random = mulberry32(holdingCount);
  const holdings: EnrichedHolding[] = [];
  const livePrices: Record<string, QuotedPrice> = {};
  let unquotedByServer = 0;
  for (let i = 0; i < holdingCount; i++) {
    const symbol = `SYM${i}`;
    const quantity = 1 + Math.floor(random() * 200);
    const avgCostBasis = cents(20 + random() * 400);
    // Every fifth holding came without a server quote, so the live tick is its only price.
    const unavailable = i % 5 === 4;
    if (unavailable) unquotedByServer += 1;
    const currentPrice = unavailable ? avgCostBasis : cents(avgCostBasis * (0.8 + random() * 0.4));
    holdings.push({
      symbol,
      quantity,
      reservedQuantity: i % 3 === 0 ? Math.floor(quantity / 2) : 0,
      avgCostBasis,
      currentPrice,
      marketValue: quantity * currentPrice,
      unrealizedPnL: (currentPrice - avgCostBasis) * quantity,
      unrealizedPnLPercent: ((currentPrice - avgCostBasis) / avgCostBasis) * 100,
      priceStatus: unavailable ? 'unavailable' : i % 7 === 0 ? 'delayed' : 'live',
    });
    livePrices[symbol] = { price: cents(currentPrice * (0.97 + random() * 0.06)), observedAt: TICK_OBSERVED_AT };
  }
  const cashBalance = 25_000;
  const reservedCash = 1_500;
  const totalValue = holdings.reduce((sum, h) => sum + h.marketValue, cashBalance + reservedCash);
  return { portfolio: { cashBalance, holdings, totalValue, reservedCash }, livePrices, unquotedByServer };
}

const medium = { size: 30, ...buildPortfolio(30) };
const portfolios = [{ size: 5, ...buildPortfolio(5) }, medium, { size: 100, ...buildPortfolio(100) }];

const quotedHolding = medium.portfolio.holdings[0];
const unquotedHolding = medium.portfolio.holdings[4];
const lastHolding = medium.portfolio.holdings[medium.size - 1];
requireInput(
  quotedHolding !== undefined && unquotedHolding !== undefined && lastHolding !== undefined,
  'the 30-holding portfolio has holdings',
);

const everySource: PriceInputs = {
  live: { price: 187.42, observedAt: TICK_OBSERVED_AT },
  quote: { price: 187.1, observedAt: PORTFOLIO_OBSERVED_AT + 2_000 },
  details: { price: 186.95, stale: true, observedAt: PORTFOLIO_OBSERVED_AT + 1_000 },
  portfolioObservedAt: PORTFOLIO_OBSERVED_AT,
};
const tickOnly: PriceInputs = { live: { price: 187.42, observedAt: TICK_OBSERVED_AT } };
const noPrices: PriceInputs = {};

requireInput(resolveMarketPrice(everySource, quotedHolding)?.source === 'live', 'the newest of four sources wins');
requireInput(resolveMarketPrice(tickOnly)?.source === 'live', 'a lone tick is the price');
requireInput(valueHolding(quotedHolding, everySource).position.valuedAt === 'market', 'a quoted holding is valued at market');
requireInput(valueHolding(unquotedHolding, noPrices).position.valuedAt === 'cost', 'an unquoted holding is carried at cost');
requireInput(derivePositionView(undefined, tickOnly).price !== null, 'a symbol not held still has a price');
requireInput(findHolding(medium.portfolio, lastHolding.symbol) === lastHolding, 'the last holding is found');
for (const { size, portfolio, livePrices, unquotedByServer } of portfolios) {
  const total = liveTotalValue(portfolio, livePrices, PORTFOLIO_OBSERVED_AT);
  requireInput(Number.isFinite(total) && total !== portfolio.totalValue, `live ticks re-value the ${size}-holding portfolio`);
  requireInput(
    unquotedByServer > 0 && holdingsAtCost(portfolio) === unquotedByServer && holdingsAtCost(portfolio, livePrices) === 0,
    `live ticks price every holding of the ${size}-holding portfolio`,
  );
}

describe('positionView: one symbol', () => {
  bench(
    'resolveMarketPrice: live tick, quote, details and the holding price',
    () => keep(resolveMarketPrice(everySource, quotedHolding)),
    benchOptions(),
  );
  bench('resolveMarketPrice: live tick only', () => keep(resolveMarketPrice(tickOnly)), benchOptions());
  bench(
    'derivePositionView: a holding and four price sources',
    () => keep(derivePositionView(quotedHolding, everySource)),
    benchOptions(),
  );
  bench('derivePositionView: symbol not held', () => keep(derivePositionView(undefined, tickOnly)), benchOptions());
  bench('valueHolding: at the live tick', () => keep(valueHolding(quotedHolding, tickOnly)), benchOptions());
  bench('valueHolding: no quote, carried at cost', () => keep(valueHolding(unquotedHolding, noPrices)), benchOptions());
  bench(
    'findHolding: last of 30 holdings',
    () => keep(findHolding(medium.portfolio, lastHolding.symbol)),
    benchOptions(),
  );
});

describe('positionView: whole portfolio, a live tick for every holding', () => {
  for (const { size, portfolio, livePrices } of portfolios) {
    bench(
      `liveTotalValue: ${size} holdings`,
      () => keep(liveTotalValue(portfolio, livePrices, PORTFOLIO_OBSERVED_AT)),
      benchOptions(),
    );
  }
  for (const { size, portfolio, livePrices } of portfolios) {
    bench(`holdingsAtCost: ${size} holdings`, () => keep(holdingsAtCost(portfolio, livePrices)), benchOptions());
  }
});
