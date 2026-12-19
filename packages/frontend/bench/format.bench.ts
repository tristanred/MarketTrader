import type { DiscoverItem, DiscoverList, DiscoverSectionKind } from '@markettrader/shared';
import { describe } from 'vitest';
import { byChangeDesc, heatStyle, teaserItems } from '@/lib/discover';
import { getDayCounter } from '@/lib/gameDay';
import { parseInviteCode } from '@/lib/inviteCode';
import { formatRetryAfter } from '@/lib/limits';
import { cn, formatCompactNumber, formatPct, formatUSD } from '@/lib/utils';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

function buildItems(count: number, seed: number): DiscoverItem[] {
  const random = mulberry32(seed);
  return Array.from({ length: count }, (_, i): DiscoverItem => {
    // One stock in ten had no quote when the list was generated.
    const quoted = random() >= 0.1;
    return {
      symbol: `S${seed}N${i}`,
      name: `Company ${i}`,
      price: quoted ? cents(5 + random() * 500) : null,
      changePct: quoted ? cents(random() * 16 - 8) : null,
    };
  });
}

const SECTION_KINDS: DiscoverSectionKind[] = ['picks', 'gainers', 'losers', 'active', 'trending'];
const discoverList: DiscoverList = {
  gameId: 'g-bench',
  sessionDate: '2026-06-01',
  generatedAt: '2026-06-01T20:15:00.000Z',
  sections: SECTION_KINDS.map((kind, i) => ({ kind, items: buildItems(10, i + 1) })),
};
requireInput(teaserItems(discoverList).length === 3, 'the list fills the teaser');

const SORTED_ITEMS = 200;
const unsorted = buildItems(SORTED_ITEMS, 99);
requireInput(
  unsorted.some((item) => item.changePct === null) && unsorted.some((item) => item.changePct !== null),
  'the sort sees stocks with and without a quote',
);

requireInput(heatStyle(2.5) !== undefined, 'a 2.5% move is tinted');

const GAME_START = '2026-05-01T13:30:00.000Z';
const GAME_END = '2026-06-30T20:00:00.000Z';
const NOW = new Date('2026-05-20T15:00:00.000Z');
requireInput(getDayCounter(GAME_START, GAME_END, NOW).dayCurrent === 20, 'day 20 of the game');

const RETRY_SECONDS = [45, 180, 172_800];
const BARE_CODE = 'ab12-cd34';
const JOIN_LINK = 'https://markettrader.example/join/AB12CD34?from=invite';
requireInput(parseInviteCode(BARE_CODE) === 'AB12CD34' && parseInviteCode(JOIN_LINK) === 'AB12CD34', 'both inputs hold a code');

const active: boolean = true;
const className: string | undefined = 'opacity-40';

describe('format: numbers', () => {
  bench('formatUSD', () => keep(formatUSD(1_234_567.891)), benchOptions());
  bench('formatPct', () => keep(formatPct(-12.3456)), benchOptions());
  bench('formatCompactNumber', () => keep(formatCompactNumber(7_950_000)), benchOptions());
  bench(
    'formatRetryAfter: seconds, minutes and days (3 calls)',
    () => {
      for (const seconds of RETRY_SECONDS) keep(formatRetryAfter(seconds));
    },
    benchOptions(),
  );
});

describe('format: class names', () => {
  bench(
    'cn: 4 arguments, one conditional',
    () =>
      keep(
        cn(
          'rounded-chip px-2 py-0.5 font-mono text-[10px] uppercase transition-colors',
          active && 'border border-accent bg-accent-bg text-accent',
          'hover:border-text',
          className,
        ),
      ),
    benchOptions(),
  );
});

describe('format: discover', () => {
  bench('teaserItems: 5 sections of 10', () => keep(teaserItems(discoverList)), benchOptions());
  bench('heatStyle', () => keep(heatStyle(2.5)), benchOptions());
  bench(
    `byChangeDesc: sort ${SORTED_ITEMS} items (the array is copied each iteration, so every sort starts unsorted)`,
    () => keep([...unsorted].sort(byChangeDesc)),
    benchOptions(),
  );
});

describe('format: game day and invite codes', () => {
  bench('getDayCounter: fixed now', () => keep(getDayCounter(GAME_START, GAME_END, NOW)), benchOptions());
  bench('parseInviteCode: bare code with a dash', () => keep(parseInviteCode(BARE_CODE)), benchOptions());
  bench('parseInviteCode: /join/ link', () => keep(parseInviteCode(JOIN_LINK)), benchOptions());
});
