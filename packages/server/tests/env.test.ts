import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { validateProductionEnv, parseTrustProxy, type ProductionEnvCheck } from '../src/env.js';

const valid: ProductionEnvCheck = {
  JWT_SECRET: 'a'.repeat(32),
  CORS_ORIGIN: 'https://prod.example.com',
  DATABASE_URL: 'postgres://user:pw@db:5432/markettrader',
  TRUST_PROXY: 'loopback',
  STOCK_PROVIDER: 'yahoo',
  MARKET_STATUS_PROVIDER: 'yahoo',
  LLM_PROVIDER: 'openrouter',
  ALPACA_API_KEY_ID: '',
  ALPACA_API_SECRET_KEY: '',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
};

describe('validateProductionEnv', () => {
  it('accepts a fully valid production config', () => {
    expect(() => validateProductionEnv(valid)).not.toThrow();
  });

  it('rejects a JWT_SECRET shorter than 32 chars', () => {
    expect(() => validateProductionEnv({ ...valid, JWT_SECRET: 'short' }))
      .toThrow(/JWT_SECRET/);
  });

  it('rejects the dev-default CORS_ORIGIN', () => {
    expect(() =>
      validateProductionEnv({ ...valid, CORS_ORIGIN: 'http://localhost:5173' }),
    ).toThrow(/CORS_ORIGIN/);
  });

  it('accepts an absolute SQLite path', () => {
    expect(() =>
      validateProductionEnv({ ...valid, DATABASE_URL: '/var/lib/markettrader/app.db' }),
    ).not.toThrow();
  });

  it('accepts an absolute SQLite path in file: form', () => {
    expect(() =>
      validateProductionEnv({ ...valid, DATABASE_URL: 'file:/var/lib/markettrader/app.db' }),
    ).not.toThrow();
  });

  it('accepts a remote libsql URL', () => {
    expect(() =>
      validateProductionEnv({ ...valid, DATABASE_URL: 'libsql://db.turso.io' }),
    ).not.toThrow();
  });

  it('rejects a CWD-relative SQLite path', () => {
    // Resolved against process.cwd(), so starting the server from a different
    // directory silently opens a fresh, empty database and migrates it.
    expect(() => validateProductionEnv({ ...valid, DATABASE_URL: './dev.db' }))
      .toThrow(/DATABASE_URL/);
  });

  it('rejects an in-memory database', () => {
    expect(() => validateProductionEnv({ ...valid, DATABASE_URL: ':memory:' }))
      .toThrow(/DATABASE_URL/);
  });

  it('rejects the shared-cache in-memory form', () => {
    // normalizeLibsqlUrl rewrites ':memory:' to this, so the check has to
    // catch the expanded form too.
    expect(() =>
      validateProductionEnv({ ...valid, DATABASE_URL: 'file::memory:?cache=shared' }),
    ).toThrow(/DATABASE_URL/);
  });

  it('requires the Alpaca key pair when STOCK_PROVIDER=alpaca', () => {
    expect(() =>
      validateProductionEnv({ ...valid, STOCK_PROVIDER: 'alpaca' }),
    ).toThrow(/ALPACA_API_KEY_ID/);
  });

  it('requires the Alpaca key pair when MARKET_STATUS_PROVIDER=alpaca', () => {
    // Regression: the market-status factory used to skip this check, so a
    // boot with MARKET_STATUS_PROVIDER=alpaca and no key only failed at request
    // time with an opaque 502.
    expect(() =>
      validateProductionEnv({ ...valid, MARKET_STATUS_PROVIDER: 'alpaca' }),
    ).toThrow(/ALPACA_API_SECRET_KEY/);
  });

  it('rejects alpaca with only the key id and no secret', () => {
    expect(() =>
      validateProductionEnv({ ...valid, STOCK_PROVIDER: 'alpaca', ALPACA_API_KEY_ID: 'k' }),
    ).toThrow(/ALPACA_API_SECRET_KEY/);
  });

  it('accepts alpaca provider when the full key pair is set', () => {
    expect(() =>
      validateProductionEnv({
        ...valid,
        STOCK_PROVIDER: 'alpaca',
        ALPACA_API_KEY_ID: 'k',
        ALPACA_API_SECRET_KEY: 's',
      }),
    ).not.toThrow();
  });

  it('rejects TRUST_PROXY=true', () => {
    // Trusting every hop puts request.ip under client control, which is the
    // default rate-limit key — it lifts the cap on every throttled route.
    expect(() => validateProductionEnv({ ...valid, TRUST_PROXY: true }))
      .toThrow(/TRUST_PROXY/);
  });

  it('accepts a bounded TRUST_PROXY', () => {
    for (const trust of ['loopback', 'uniquelocal', '10.0.0.0/8', false] as const) {
      expect(() => validateProductionEnv({ ...valid, TRUST_PROXY: trust })).not.toThrow();
    }
  });

  it('reports all errors at once', () => {
    expect(() =>
      validateProductionEnv({
        JWT_SECRET: 'x',
        CORS_ORIGIN: 'http://localhost:5173',
        DATABASE_URL: ':memory:',
        TRUST_PROXY: 'loopback',
        STOCK_PROVIDER: 'alpaca',
        MARKET_STATUS_PROVIDER: 'yahoo',
        LLM_PROVIDER: 'openrouter',
        ALPACA_API_KEY_ID: '',
        ALPACA_API_SECRET_KEY: '',
        OTEL_EXPORTER_OTLP_ENDPOINT: '',
      }),
    ).toThrow(/JWT_SECRET[\s\S]*CORS_ORIGIN[\s\S]*DATABASE_URL[\s\S]*ALPACA/);
  });

  // A mock backend brings the /__e2e control routes with it, which let an admin
  // token rewrite prices and the market clock.
  it.each(['STOCK_PROVIDER', 'MARKET_STATUS_PROVIDER', 'LLM_PROVIDER'] as const)(
    'refuses %s=mock',
    (key) => {
      expect(() => validateProductionEnv({ ...valid, [key]: 'mock' })).toThrow(
        new RegExp(`${key} must not be "mock" in production`),
      );
    },
  );

  it('names every mocked backend in one error', () => {
    expect(() =>
      validateProductionEnv({ ...valid, STOCK_PROVIDER: 'mock', LLM_PROVIDER: 'mock' }),
    ).toThrow(/STOCK_PROVIDER, LLM_PROVIDER must not be "mock"/);
  });
});

describe('parseTrustProxy', () => {
  it('treats false and empty as trusting nothing', () => {
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('FALSE')).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('   ')).toBe(false);
  });

  it('parses true, which validateProductionEnv then refuses in production', () => {
    expect(parseTrustProxy('true')).toBe(true);
  });

  it('rejects a hop count', () => {
    // Fastify >= 5.12.7 treats a numeric trustProxy as trusting nothing, so behind
    // a proxy every client would share the proxy's rate-limit bucket.
    expect(() => parseTrustProxy('1')).toThrow(/hop count/);
    expect(() => parseTrustProxy('0')).toThrow(/hop count/);
  });

  it('accepts the proxy-addr presets', () => {
    expect(parseTrustProxy('loopback')).toBe('loopback');
    expect(parseTrustProxy('uniquelocal')).toBe('uniquelocal');
    expect(parseTrustProxy('linklocal')).toBe('linklocal');
  });

  it('accepts addresses and CIDR subnets, in either family', () => {
    expect(parseTrustProxy('127.0.0.1')).toBe('127.0.0.1');
    expect(parseTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(parseTrustProxy('::1/128')).toBe('::1/128');
  });

  it('accepts a mixed comma-separated list and normalizes the spacing', () => {
    expect(parseTrustProxy('loopback,10.0.0.0/8 , 192.168.1.4')).toBe(
      'loopback, 10.0.0.0/8, 192.168.1.4',
    );
  });

  it('throws at boot on an unparseable value', () => {
    // proxy-addr compiles its trust list lazily, so without this the process
    // boots clean and only misresolves request.ip once traffic arrives.
    expect(() => parseTrustProxy('lookback')).toThrow(/TRUST_PROXY/);
    expect(() => parseTrustProxy('10.0.0.999')).toThrow(/TRUST_PROXY/);
    expect(() => parseTrustProxy('10.0.0.0/33')).toThrow(/TRUST_PROXY/);
    expect(() => parseTrustProxy('loopback,nonsense')).toThrow(/TRUST_PROXY/);
  });
});

describe('env', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts STOCK_PROVIDER=mock', async () => {
    vi.stubEnv('STOCK_PROVIDER', 'mock');
    vi.stubEnv('DATABASE_URL', ':memory:');
    vi.stubEnv('JWT_SECRET', 'x'.repeat(32));
    const mod = await import('../src/env.js');
    expect(mod.env.STOCK_PROVIDER).toBe('mock');
  });

  it('defaults TRUST_PROXY to loopback', async () => {
    // This default is what src/index.ts ships with, and that file has no test
    // of its own — pin the value here.
    vi.stubEnv('TRUST_PROXY', undefined);
    vi.stubEnv('DATABASE_URL', ':memory:');
    vi.stubEnv('JWT_SECRET', 'x'.repeat(32));
    const mod = await import('../src/env.js');
    expect(mod.env.TRUST_PROXY).toBe('loopback');
  });

  it('reads TRUST_PROXY from the environment', async () => {
    vi.stubEnv('TRUST_PROXY', 'uniquelocal');
    vi.stubEnv('DATABASE_URL', ':memory:');
    vi.stubEnv('JWT_SECRET', 'x'.repeat(32));
    const mod = await import('../src/env.js');
    expect(mod.env.TRUST_PROXY).toBe('uniquelocal');
  });
});
