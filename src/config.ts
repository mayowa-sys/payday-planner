import { type ContextStore, MekoStore, MemoryStore } from './meko.js';
import { type Llm, OpenAiCompatibleLlm } from './llm.js';

export function storeFromEnv(env: NodeJS.ProcessEnv): { store: ContextStore; label: string } {
  if (env.MEKO_API_KEY) {
    const url = env.MEKO_MCP_URL || 'https://mcp.mekodata.ai/mcp';
    return { store: new MekoStore(url, env.MEKO_API_KEY, env.MEKO_DATAPACK_ID || undefined), label: `Meko (${new URL(url).host})` };
  }
  return { store: new MemoryStore(), label: 'in-memory stand-in (set MEKO_API_KEY to use Meko)' };
}

export function llmFromEnv(env: NodeJS.ProcessEnv): Llm | null {
  if (!env.LLM_API_KEY) return null;
  const baseUrl = env.LLM_BASE_URL || 'https://openrouter.ai/api/v1';
  // On OpenRouter, other free models take over when the main one is rate-limited.
  const fallbacks = env.LLM_FALLBACK_MODELS !== undefined
    ? env.LLM_FALLBACK_MODELS.split(',').map((m) => m.trim()).filter(Boolean)
    : baseUrl.includes('openrouter.ai') ? ['google/gemma-4-26b-a4b-it:free', 'z-ai/glm-5.3:free'] : [];
  return new OpenAiCompatibleLlm(baseUrl, env.LLM_API_KEY, env.LLM_MODEL || 'google/gemma-4-31b-it:free', fetch, fallbacks);
}
