import type { StockProvider } from '../providers/index.js';
import type { SystemSettingsService } from '../services/system-settings.js';
import type { GlobalClientRegistry } from './global-registry.js';
import type { IndexQuote, LiveWsMessage } from '@markettrader/shared';
import type { FastifyBaseLogger } from 'fastify';
import { startIntervalWorker, type IntervalWorker } from '../workers/interval-worker.js';

const MAJOR_INDICES = ['^GSPC', '^IXIC', '^DJI'] as const;

export interface IndicesBroadcasterOptions {
  intervalMs?: number;
  /** Receives a tick that rejected; the loop keeps running. */
  logger?: Pick<FastifyBaseLogger, 'error'>;
}

/**
 * Polls the active {@link StockProvider} for major indices and the
 * configured ticker-tape symbols, then broadcasts the batched results to
 * every connected `/ws/live` client. Runs independently of game state.
 *
 * Re-reads the symbol list when {@link SystemSettingsService} emits a
 * `'change'` event, so admin edits propagate without a restart.
 *
 * Ticks run on {@link startIntervalWorker}: a slow upstream skips a fire rather
 * than stacking ticks, and {@link IndicesBroadcaster.stop} waits for the tick in
 * flight, whose quote-cache writes would otherwise race the database close.
 */
export class IndicesBroadcaster {
  private symbols: string[] = [];
  private worker: IntervalWorker | null = null;
  private readonly intervalMs: number;
  private readonly logger: Pick<FastifyBaseLogger, 'error'> | undefined;
  private readonly onSettingsChange = (newSymbols: string[]) => {
    this.symbols = mergeSymbols(MAJOR_INDICES, newSymbols);
  };

  constructor(
    private readonly provider: StockProvider,
    private readonly settings: SystemSettingsService,
    private readonly registry: GlobalClientRegistry,
    options: IndicesBroadcasterOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5000;
    this.logger = options.logger;
  }

  /** Loads the tape symbols, then starts the loop; the first tick fires after one interval. */
  async start(): Promise<void> {
    const tape = await this.settings.getTickerTapeSymbols();
    const tapeSymbols = tape?.symbols ?? [];
    this.symbols = mergeSymbols(MAJOR_INDICES, tapeSymbols);
    this.settings.on('change', this.onSettingsChange);
    this.worker = startIntervalWorker(
      'indices-broadcaster',
      () => this.tick(),
      this.intervalMs,
      (err) => this.logger?.error({ err }, 'indices broadcast tick failed'),
    );
  }

  /** Stops the loop and resolves once the tick in flight, if any, has finished. */
  async stop(): Promise<void> {
    this.settings.off('change', this.onSettingsChange);
    const worker = this.worker;
    this.worker = null;
    await worker?.stop();
  }

  private async tick(): Promise<void> {
    const quotes: IndexQuote[] = [];
    let indexFailures = 0;
    await Promise.all(
      this.symbols.map(async (symbol) => {
        try {
          const q = await this.provider.getQuote(symbol);
          quotes.push({
            symbol,
            last: q.price,
            changeAbs: q.change,
            changePct: q.changePercent,
          });
        } catch {
          if ((MAJOR_INDICES as readonly string[]).includes(symbol)) {
            indexFailures += 1;
          }
        }
      }),
    );

    const unavailable = indexFailures === MAJOR_INDICES.length;
    const message: LiveWsMessage = {
      event: 'indices',
      data: {
        quotes,
        at: new Date().toISOString(),
        ...(unavailable ? { unavailable: true } : {}),
      },
    };
    this.registry.broadcast(message);
  }
}

function mergeSymbols(...lists: ReadonlyArray<readonly string[]>): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const s of list) {
      if (!out.includes(s)) out.push(s);
    }
  }
  return out;
}
