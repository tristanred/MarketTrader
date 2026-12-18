import { env } from '../../env.js';
import type { LlmClient } from './interface.js';
import { OpenRouterClient } from './openrouter.js';
import { ScriptedLlmClient } from './scripted.js';

/**
 * The LLM client for this process, or null (feature off) when no key is set —
 * and always under `NODE_ENV=test`, so a developer's key can never make a test
 * spend free-tier budget. Tests that need one inject a fake through `buildApp`;
 * `LLM_PROVIDER=mock` builds the scripted one, which needs no key.
 */
export function createLlmClient(): LlmClient | null {
  if (env.LLM_PROVIDER === 'mock') return new ScriptedLlmClient();
  if (env.OPENROUTER_API_KEY === '' || env.NODE_ENV === 'test') return null;
  // The frontend origin is the app's public URL (production refuses the dev default).
  return new OpenRouterClient({ apiKey: env.OPENROUTER_API_KEY, appUrl: env.CORS_ORIGIN });
}
