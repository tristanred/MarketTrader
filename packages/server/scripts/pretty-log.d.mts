import type { PrettyOptions, PrettyStream } from 'pino-pretty';

type Paint = (text: string) => string;

/** The colors a log line uses; pino-pretty passes its colorette instance. */
export interface LineColors {
  green: Paint;
  cyan: Paint;
  yellow: Paint;
  red: Paint;
  magenta: Paint;
  bold: Paint;
  dim: Paint;
}

export function formatLogLine(
  log: Record<string, unknown>,
  messageKey: string,
  levelLabel: string,
  extras: { colors: LineColors },
): string;

export default function prettyLog(options?: PrettyOptions): PrettyStream;
