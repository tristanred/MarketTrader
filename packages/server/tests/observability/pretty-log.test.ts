import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import prettyLog, { formatLogLine, type LineColors } from '../../scripts/pretty-log.mjs';

const identity = (text: string): string => text;
const PLAIN: LineColors = {
  green: identity,
  cyan: identity,
  yellow: identity,
  red: identity,
  magenta: identity,
  bold: identity,
  dim: identity,
};

/** Wraps each colored span in its color's name, so a test can read which one was used. */
const TAGGED = Object.fromEntries(
  Object.keys(PLAIN).map((name) => [name, (text: string) => `<${name}>${text}</${name}>`]),
) as unknown as LineColors;

function line(log: Record<string, unknown>, colors: LineColors = PLAIN): string {
  return formatLogLine(log, 'msg', 'INFO', { colors });
}

const completed = (overrides: {
  req?: Record<string, unknown>;
  res?: Record<string, unknown>;
  responseTime?: number;
}): Record<string, unknown> => ({
  msg: 'request completed',
  reqId: 'req-2f',
  req: { method: 'GET', url: '/watchlists', ...overrides.req },
  res: { statusCode: 200, ...overrides.res },
  responseTime: overrides.responseTime ?? 1.198,
});

describe('formatLogLine', () => {
  it('puts a request on one line, in fixed columns', () => {
    expect(
      line(
        completed({
          req: { userId: '3f9a2c1e-0b1d-4c8e-9a53-2f1f0c6f7a10' },
          res: { contentLength: 412 },
        }),
      ),
    ).toBe('200 GET        1ms /watchlists                        412B 3f9a2c1e req-2f');
    expect(
      line(
        completed({
          req: { method: 'POST', url: '/games/8c1d/orders' },
          res: { statusCode: 422, contentLength: 87 },
          responseTime: 12.4,
        }),
      ),
    ).toBe('422 POST      12ms /games/8c1d/orders                  87B -        req-2f');
  });

  it('logs a websocket upgrade in the same columns, with no status, time or size', () => {
    expect(
      line({ msg: 'websocket upgrade', reqId: 'req-33', req: { method: 'GET', url: '/games/8c1d/live' } }),
    ).toBe(' WS GET          - /games/8c1d/live                      - -        req-33');
  });

  it('keeps any other record as its message, followed by its request id', () => {
    expect(line({ msg: 'quote upstream slow', reqId: 'req-32', ms: 790 })).toBe('quote upstream slow req-32');
    expect(line({ msg: 'Server listening at http://0.0.0.0:3000' })).toBe(
      'Server listening at http://0.0.0.0:3000',
    );
  });

  it.each([
    [200, 'green'],
    [304, 'cyan'],
    [404, 'yellow'],
    [503, 'red'],
  ])('colors a %i status %s', (statusCode, color) => {
    expect(line(completed({ res: { statusCode } }), TAGGED)).toContain(`<${color}>${statusCode}</${color}>`);
  });

  it('colors a slow request by how slow it is', () => {
    expect(line(completed({ responseTime: 99 }), TAGGED)).toContain('<dim>  99ms</dim>');
    expect(line(completed({ responseTime: 100 }), TAGGED)).toContain('<yellow> 100ms</yellow>');
    expect(line(completed({ responseTime: 1234 }), TAGGED)).toContain('<red>  1.2s</red>');
  });

  it('marks an upgrade in magenta and dims the trailing ids', () => {
    const upgrade = line({ msg: 'websocket upgrade', reqId: 'req-33', req: { method: 'GET', url: '/live' } }, TAGGED);
    expect(upgrade).toContain('<magenta> WS</magenta>');
    expect(upgrade).toContain('<bold>GET    </bold>');
    expect(upgrade).toContain('<dim>req-33</dim>');
  });

  it.each([
    [0, '0B'],
    [999, '999B'],
    [1234, '1.2kB'],
    [2_500_000, '2.5MB'],
  ])('writes %i bytes as %s', (contentLength, text) => {
    expect(line(completed({ res: { contentLength } }))).toContain(` ${text} `);
  });

  it('strips terminal control characters from what a client chose', () => {
    const escaped = line(completed({ req: { url: '/a\u001b[31mred\u0007' } }));
    expect(escaped).toContain('/a[31mred');
    expect(escaped).not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

/** What the transport prints for `records`, as pino would write them to it. */
async function printed(records: Record<string, unknown>[], colorize: boolean): Promise<string> {
  let output = '';
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      output += chunk.toString();
      done();
    },
  });
  const stream = prettyLog({ colorize, destination });
  for (const record of records) {
    stream.write(`${JSON.stringify({ time: 1_797_724_681_099, pid: 9829, hostname: 'host', ...record })}\n`);
  }
  await new Promise<void>((resolve) => stream.end(resolve));
  return output;
}

describe('the transport', () => {
  it('prints a request record as one line and hides what the line already shows', async () => {
    const output = await printed(
      [
        {
          level: 30,
          trace_id: '48b3c403ac2ecdf4ab1cffb8f9cce2bd',
          span_id: 'abee3d46a87c9016',
          trace_flags: '1',
          ...completed({ res: { contentLength: 412 } }),
        },
      ],
      false,
    );

    expect(output.trimEnd().split('\n')).toHaveLength(1);
    expect(output).toContain('INFO: 200 GET        1ms /watchlists                        412B -        req-2f');
    expect(output).not.toMatch(/9829|trace_id|48b3c403|statusCode|responseTime/);
  });

  it('keeps the other fields of a record on its line', async () => {
    const output = await printed([{ level: 40, msg: 'quote upstream slow', reqId: 'req-32', ms: 790 }], false);

    expect(output.trimEnd().split('\n')).toHaveLength(1);
    expect(output).toContain('WARN: quote upstream slow req-32 {"ms":790}');
  });

  it('colors each level as pino-pretty does by default', async () => {
    const output = await printed(
      [
        { level: 30, msg: 'a' },
        { level: 40, msg: 'b' },
        { level: 50, msg: 'c' },
      ],
      true,
    );

    expect(output).toContain('\u001b[32mINFO\u001b[39m');
    expect(output).toContain('\u001b[33mWARN\u001b[39m');
    expect(output).toContain('\u001b[31mERROR\u001b[39m');
  });
});
