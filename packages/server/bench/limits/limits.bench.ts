import type { LimitBasis, LimitKey } from '@markettrader/shared';
import { describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import type { RequestAccount } from '../../src/limits/account.js';
import { parseCidrList } from '../../src/limits/cidr.js';
import { KeyedLock } from '../../src/limits/keyed-lock.js';
import { isMatureUser, isPrivilegedConnection } from '../../src/limits/policy.js';
import { LimitResolver, type LimitSubject } from '../../src/limits/resolver.js';
import { SlidingWindowCounter } from '../../src/limits/sliding-window.js';
import { UsageTracker, type UsageSubject } from '../../src/limits/usage-tracker.js';
import { bench } from '../helpers/bench.js';
import { benchOptions } from '../helpers/options.js';

// A row marked "(1,000 calls)" loops inside the iteration. One call of these
// takes well under a microsecond, about what the runner's own clock reads
// around an iteration cost, so a row of single calls would time the runner.
const BATCH = 1000;

const PRIVILEGED_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '127.0.0.0/8',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.64/26',
  '185.60.112.0/22',
  '64.233.160.0/19',
  '1.1.1.0/24',
  '192.0.2.17',
  '8.8.8.8',
  '2001:db8::/32',
  'fd00::/8',
  'fe80::/10',
  '2606:4700::/32',
  '2a03:2880::/29',
  '::1',
].join(',');

const IPV4_INSIDE = '198.51.100.23';
const IPV4_OUTSIDE = '93.184.216.34';
const IPV4_MAPPED_INSIDE = '::ffff:10.20.30.40';
const IPV6_INSIDE = '2001:db8:85a3::8a2e:370:7334';
const IPV6_OUTSIDE = '2400:cb00:2048::6814:155';

// The bench config runs the app with limits off; the resolver rows need them on.
const config = RuntimeConfig.fromEnvironment({
  LIMITS_ENABLED: true,
  LIMITS_MATURITY_DAYS: 7,
  LIMITS_PRIVILEGED_CIDRS: PRIVILEGED_CIDRS,
});

// `LIMITS_PRIVILEGED_CIDRS` is empty unless a deployment sets it.
const configWithoutCidrs = RuntimeConfig.fromEnvironment({
  LIMITS_ENABLED: true,
  LIMITS_MATURITY_DAYS: 7,
  LIMITS_PRIVILEGED_CIDRS: '',
});

const MATURE: RequestAccount = { id: 'user-mature', createdAt: '2024-01-01T00:00:00.000Z', isAdmin: false };
const NEW: RequestAccount = { id: 'user-new', createdAt: new Date().toISOString(), isAdmin: false };
const ADMIN: RequestAccount = { id: 'user-admin', createdAt: MATURE.createdAt, isAdmin: true };
const OVERRIDDEN: RequestAccount = { id: 'user-overridden', createdAt: MATURE.createdAt, isAdmin: false };

// Answers from a map, as `LimitOverridesService.get` does once a user's
// overrides are cached, which is every request after their first.
const overrideValues = new Map<string, Map<LimitKey, number>>([
  [OVERRIDDEN.id, new Map<LimitKey, number>([['trades', 500]])],
]);
const overrides = { get: async (userId: string, key: LimitKey) => overrideValues.get(userId)?.get(key) };
const resolver = new LimitResolver(config, overrides);
const resolverWithoutCidrs = new LimitResolver(configWithoutCidrs, overrides);

async function resolveBatch(subject: LimitSubject, expected: LimitBasis, using = resolver): Promise<void> {
  let matched = 0;
  for (let i = 0; i < BATCH; i++) {
    if ((await using.resolve(subject, 'trades')).basis === expected) matched++;
  }
  if (matched !== BATCH) throw new Error(`${matched} of ${BATCH} resolved as ${expected}`);
}

// An hour's window, so a key hit when the file loads is still counted whenever
// its row runs. The window's length does not change what a hit or a peek does.
const WINDOW_MS = 3_600_000;
const USER_IDS = Array.from({ length: BATCH }, (_, i) => `user-${String(i).padStart(4, '0')}`);
const hotCounter = new SlidingWindowCounter(WINDOW_MS);
const spreadCounter = new SlidingWindowCounter(WINDOW_MS);
hotCounter.hit(MATURE.id);
for (const id of USER_IDS) spreadCounter.hit(id);

const ROUTE = 'GET /games/:id';
const ONE_SUBJECT: UsageSubject = { type: 'user', id: MATURE.id };
const SUBJECTS: UsageSubject[] = USER_IDS.map((id) => ({ type: 'user', id }));
const steadyTracker = new UsageTracker();

const NUMERIC_KEYS = [
  'LIMIT_TRADES_PER_MINUTE',
  'LIMIT_API_REQUESTS_PER_MINUTE',
  'LIMITS_PROBATION_PERCENT',
  'LIMITS_PRIVILEGED_MULTIPLIER',
] as const;
const NUMERIC_KEYS_SUM = NUMERIC_KEYS.reduce((sum, key) => sum + config.get(key), 0);

const lock = new KeyedLock();
const guarded = async (): Promise<number> => 1;

function matchBatch(ip: string, expected: boolean): void {
  let matched = 0;
  for (let i = 0; i < BATCH; i++) if (parseCidrList(PRIVILEGED_CIDRS).matches(ip)) matched++;
  if (matched !== (expected ? BATCH : 0)) throw new Error(`${ip}: ${matched} of ${BATCH} matched`);
}

describe('LimitResolver.resolve (limits on, 20 privileged CIDRs unless noted)', () => {
  bench('mature user (1,000 calls)', () => resolveBatch({ account: MATURE, ip: IPV4_OUTSIDE }, 'base'), benchOptions());
  bench(
    'mature user on a privileged address (1,000 calls)',
    () => resolveBatch({ account: MATURE, ip: IPV4_INSIDE }, 'base'),
    benchOptions(),
  );
  bench(
    'mature user, no privileged CIDRs configured (1,000 calls)',
    () => resolveBatch({ account: MATURE, ip: IPV4_OUTSIDE }, 'base', resolverWithoutCidrs),
    benchOptions(),
  );
  bench('user on probation (1,000 calls)', () => resolveBatch({ account: NEW, ip: IPV4_OUTSIDE }, 'probation'), benchOptions());
  bench('admin (1,000 calls)', () => resolveBatch({ account: ADMIN, ip: IPV4_OUTSIDE }, 'admin'), benchOptions());
  bench(
    'user with an override (1,000 calls)',
    () => resolveBatch({ account: OVERRIDDEN, ip: IPV4_OUTSIDE }, 'override'),
    benchOptions(),
  );
});

describe('SlidingWindowCounter', () => {
  bench(
    'hit: one key (1,000 calls)',
    () => {
      let total = 0;
      for (let i = 0; i < BATCH; i++) total = hotCounter.hit(MATURE.id);
      if (!(total > 0)) throw new Error('hits not counted');
    },
    benchOptions(),
  );

  bench(
    'peek: one key (1,000 calls)',
    () => {
      let total = 0;
      for (let i = 0; i < BATCH; i++) total += hotCounter.peek(MATURE.id);
      if (!(total > 0)) throw new Error('nothing to peek at');
    },
    benchOptions(),
  );

  bench(
    'hit: 1,000 keys in turn (one prune pass)',
    () => {
      let total = 0;
      for (const id of USER_IDS) total += spreadCounter.hit(id);
      if (total < BATCH || spreadCounter.size !== BATCH) throw new Error('hits not counted');
    },
    benchOptions(),
  );

  bench(
    'peek: 1,000 keys in turn',
    () => {
      let total = 0;
      for (const id of USER_IDS) total += spreadCounter.peek(id);
      if (total < BATCH) throw new Error('nothing to peek at');
    },
    benchOptions(),
  );
});

describe('UsageTracker', () => {
  bench(
    'recordRequest: one subject and route, row already buffered (1,000 calls)',
    () => {
      for (let i = 0; i < BATCH; i++) steadyTracker.recordRequest(ONE_SUBJECT, ROUTE);
    },
    benchOptions(),
  );

  // swap() empties the tracker, so it cannot be timed alone: this row and the
  // next fill a fresh tracker each iteration and differ only by the swap.
  bench(
    'recordRequest: 1,000 subjects into an empty tracker',
    () => {
      const tracker = new UsageTracker();
      for (const subject of SUBJECTS) tracker.recordRequest(subject, ROUTE);
    },
    benchOptions(),
  );

  bench(
    'recordRequest: 1,000 subjects into an empty tracker, then swap()',
    () => {
      const tracker = new UsageTracker();
      for (const subject of SUBJECTS) tracker.recordRequest(subject, ROUTE);
      if (tracker.swap().requests.length !== BATCH) throw new Error('swap lost rows');
    },
    benchOptions(),
  );
});

describe('privileged addresses and probation', () => {
  bench('parseCidrList().matches: IPv4 inside (1,000 calls)', () => matchBatch(IPV4_INSIDE, true), benchOptions());
  bench('parseCidrList().matches: IPv4 outside (1,000 calls)', () => matchBatch(IPV4_OUTSIDE, false), benchOptions());
  bench(
    'parseCidrList().matches: IPv4-mapped IPv6 inside (1,000 calls)',
    () => matchBatch(IPV4_MAPPED_INSIDE, true),
    benchOptions(),
  );
  bench('parseCidrList().matches: IPv6 inside (1,000 calls)', () => matchBatch(IPV6_INSIDE, true), benchOptions());
  bench('parseCidrList().matches: IPv6 outside (1,000 calls)', () => matchBatch(IPV6_OUTSIDE, false), benchOptions());

  bench(
    'isPrivilegedConnection: inside (1,000 calls)',
    () => {
      let privileged = 0;
      for (let i = 0; i < BATCH; i++) if (isPrivilegedConnection(IPV4_INSIDE, config)) privileged++;
      if (privileged !== BATCH) throw new Error('address not privileged');
    },
    benchOptions(),
  );

  bench(
    'isPrivilegedConnection: outside (1,000 calls)',
    () => {
      let privileged = 0;
      for (let i = 0; i < BATCH; i++) if (isPrivilegedConnection(IPV4_OUTSIDE, config)) privileged++;
      if (privileged !== 0) throw new Error('address privileged');
    },
    benchOptions(),
  );

  bench(
    'isPrivilegedConnection: no CIDRs configured (1,000 calls)',
    () => {
      let privileged = 0;
      for (let i = 0; i < BATCH; i++) if (isPrivilegedConnection(IPV4_OUTSIDE, configWithoutCidrs)) privileged++;
      if (privileged !== 0) throw new Error('address privileged');
    },
    benchOptions(),
  );

  bench(
    'isMatureUser: mature (1,000 calls)',
    () => {
      let mature = 0;
      for (let i = 0; i < BATCH; i++) if (isMatureUser(MATURE, config)) mature++;
      if (mature !== BATCH) throw new Error('account not mature');
    },
    benchOptions(),
  );

  bench(
    'isMatureUser: on probation (1,000 calls)',
    () => {
      let mature = 0;
      for (let i = 0; i < BATCH; i++) if (isMatureUser(NEW, config)) mature++;
      if (mature !== 0) throw new Error('new account is mature');
    },
    benchOptions(),
  );
});

describe('locks and config', () => {
  bench(
    'KeyedLock.run: uncontended (1,000 calls)',
    async () => {
      let ran = 0;
      for (let i = 0; i < BATCH; i++) ran += await lock.run(IPV4_OUTSIDE, guarded);
      if (ran !== BATCH || lock.size !== 0) throw new Error('lock did not run every call');
    },
    benchOptions(),
  );

  bench(
    'RuntimeConfig.get (1,000 calls)',
    () => {
      let sum = 0;
      for (let i = 0; i < BATCH / NUMERIC_KEYS.length; i++) {
        for (const key of NUMERIC_KEYS) sum += config.get(key);
      }
      if (sum !== (BATCH / NUMERIC_KEYS.length) * NUMERIC_KEYS_SUM) throw new Error('config values changed');
    },
    benchOptions(),
  );
});
