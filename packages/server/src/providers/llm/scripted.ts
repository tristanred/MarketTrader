import type { LlmClient, LlmCompletion, LlmRequest } from './interface.js';

/** A well-formed stock-analysis answer, for scripts that only need "the model replied". */
export function validAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    verdict: 'BUY',
    confidence: 72,
    summary: 'Momentum and margins support the stock despite a full valuation.',
    bullPoints: ['Price above its 50- and 200-day averages', 'Revenue growing 14% a year'],
    bearPoints: ['Forward P/E of 31 is above its history', 'Earnings report in 9 days'],
    ...overrides,
  };
}

/** Wraps parsed content as a completion from a router-picked model. */
export function completion(content: unknown, reportedModel = 'vendor/backing-model:free'): LlmCompletion {
  return { content, reportedModel, usage: { promptTokens: 900, completionTokens: 300 } };
}

/** One scripted call: a completion, an error to throw, or a function producing either. */
export type ScriptedStep = LlmCompletion | Error | (() => Promise<LlmCompletion>);

/**
 * Scripted {@link LlmClient} (`LLM_PROVIDER=mock`, and the server suite's fake):
 * each call takes the next queued step and falls back to a valid answer when the
 * queue is empty. Never reaches the network.
 */
export class ScriptedLlmClient implements LlmClient {
  readonly calls: LlmRequest[] = [];
  private readonly steps: ScriptedStep[] = [];

  /** Queues the outcomes of the next calls, in order. */
  queue(...steps: ScriptedStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  /**
   * Queues a call that stays open until the returned `release` runs, then ends with
   * `outcome` (a valid answer by default) — for concurrency and slow-model tests.
   */
  hold(outcome: () => Promise<LlmCompletion> = async () => completion(validAnswer())): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queue(async () => {
      await gate;
      return outcome();
    });
    return release;
  }

  /** Drops every step still queued, so the next call gets the default answer. */
  reset(): void {
    this.steps.length = 0;
  }

  async complete(req: LlmRequest): Promise<LlmCompletion> {
    this.calls.push(req);
    const step = this.steps.shift();
    if (step === undefined) return completion(validAnswer());
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step();
    return step;
  }
}
