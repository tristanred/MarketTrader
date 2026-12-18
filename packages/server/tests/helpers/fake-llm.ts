/** The server suite's fake LLM is the same scripted client `LLM_PROVIDER=mock` runs. */
export {
  ScriptedLlmClient as FakeLlmClient,
  completion,
  validAnswer,
} from '../../src/providers/llm/scripted.js';
