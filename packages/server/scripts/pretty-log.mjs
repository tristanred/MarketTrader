// @ts-check
// The development log printer: a pino transport around pino-pretty that prints
// each record as one line, and a request as fixed columns —
//
//   [20:58:01.099] INFO: 200 GET        1ms /watchlists       412B 3f9a2c1e req-2f
//
// pino runs a transport in a worker thread and can only send it serializable
// options, so the function that formats a line has to live in a module the
// worker imports. It is plain JavaScript because pino loads a `.ts` target only
// through ts-node. `src/index.ts` selects it in development unless LOG_VERBOSE.
import pretty from 'pino-pretty';

/** @typedef {(text: string) => string} Paint */
/** @typedef {{ green: Paint, cyan: Paint, yellow: Paint, red: Paint, magenta: Paint, bold: Paint, dim: Paint }} LineColors */

const SLOW_MS = 100;
const VERY_SLOW_MS = 1000;
const URL_WIDTH = 32;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

// A URL is the client's to choose and a terminal obeys escape sequences.
/** @param {unknown} value */
function printable(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/** @param {number} ms */
function duration(ms) {
  return ms < VERY_SLOW_MS ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** @param {number} bytes */
function size(bytes) {
  if (bytes < 1000) return `${bytes}B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)}kB`;
  return `${(bytes / 1_000_000).toFixed(1)}MB`;
}

/**
 * @param {number} statusCode
 * @param {LineColors} colors
 */
function statusPaint(statusCode, colors) {
  if (statusCode >= 500) return colors.red;
  if (statusCode >= 400) return colors.yellow;
  if (statusCode >= 300) return colors.cyan;
  return colors.green;
}

/**
 * @param {number} ms
 * @param {LineColors} colors
 */
function durationPaint(ms, colors) {
  if (ms >= VERY_SLOW_MS) return colors.red;
  if (ms >= SLOW_MS) return colors.yellow;
  return colors.dim;
}

/**
 * The message part of one log line. A record with `res` is a completed
 * request and one with only `req` a WebSocket upgrade; both become columns.
 * Any other record keeps its message, followed by its request id.
 *
 * @param {Record<string, unknown>} log
 * @param {string} messageKey
 * @param {string} _levelLabel
 * @param {{ colors: LineColors }} extras
 * @returns {string}
 */
export function formatLogLine(log, messageKey, _levelLabel, { colors }) {
  const reqId = typeof log.reqId === 'string' ? colors.dim(printable(log.reqId)) : '';
  const { req, res } = log;
  if (!isRecord(req)) {
    const message = printable(log[messageKey]);
    return reqId ? `${message} ${reqId}` : message;
  }

  const statusCode = isRecord(res) && typeof res.statusCode === 'number' ? res.statusCode : undefined;
  const elapsed = typeof log.responseTime === 'number' ? log.responseTime : undefined;
  const bytes = isRecord(res) && typeof res.contentLength === 'number' ? res.contentLength : undefined;
  const userId = typeof req.userId === 'string' ? printable(req.userId).slice(0, 8) : '-';

  return [
    statusCode === undefined ? colors.magenta(' WS') : statusPaint(statusCode, colors)(String(statusCode)),
    colors.bold(printable(req.method).padEnd(7)),
    elapsed === undefined
      ? colors.dim('-'.padStart(6))
      : durationPaint(elapsed, colors)(duration(elapsed).padStart(6)),
    printable(req.url).padEnd(URL_WIDTH),
    colors.dim((bytes === undefined ? '-' : size(bytes)).padStart(6)),
    colors.dim(userId.padEnd(8)),
    reqId,
  ].join(' ');
}

/**
 * pino transport: pino-pretty, one line per record. `ignore` lists what
 * {@link formatLogLine} has already put on the line, and the trace ids, which
 * are for the collector.
 *
 * @param {import('pino-pretty').PrettyOptions} [options]
 */
export default function prettyLog(options = {}) {
  return pretty({
    colorize: true,
    ...options,
    singleLine: true,
    ignore: 'pid,hostname,reqId,req,res,responseTime,trace_id,span_id,trace_flags',
    // pino-pretty paints the whole message cyan; `reset` leaves it to the columns' own
    // colors. Naming any custom color drops the level defaults, so they are repeated.
    customColors: 'fatal:bgRed,error:red,warn:yellow,info:green,debug:blue,trace:gray,message:reset',
    messageFormat: formatLogLine,
  });
}
