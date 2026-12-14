import { describe, expect, it } from 'vitest';
import { llmFromEnv } from '../src/config.js';
import { OpenAiCompatibleLlm } from '../src/llm.js';

function fakeFetch(statuses: number[]) {
  const bodies: Record<string, unknown>[] = [];
  const impl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const status = statuses.shift() ?? 200;
    const json = { model: 'z-ai/glm-5.3:free', choices: [{ message: { content: '[]' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
    return new Response(status === 200 ? JSON.stringify(json) : '{}', { status });
  }) as unknown as typeof fetch;
  return { impl, bodies };
}

describe('OpenAiCompatibleLlm', () => {
  it('waits and retries when the model is rate-limited, and reports the model that answered', async () => {
    const f = fakeFetch([429, 503, 200]);
    const llm = new OpenAiCompatibleLlm('https://openrouter.ai/api/v1', 'k', 'main:free', f.impl, ['backup:free'], [0, 0]);
    const reply = await llm.complete('sys', 'hi');
    expect(f.bodies).toHaveLength(3);
    expect(f.bodies[0]?.models).toEqual(['main:free', 'backup:free']);
    expect(reply.model).toBe('z-ai/glm-5.3:free');
  });

  it('gives up after the last retry', async () => {
    const f = fakeFetch([429, 429, 429]);
    const llm = new OpenAiCompatibleLlm('https://x/v1', 'k', 'm', f.impl, [], [0, 0]);
    await expect(llm.complete('sys', 'hi')).rejects.toThrow('HTTP 429');
  });

  it('does not retry a bad key', async () => {
    const f = fakeFetch([401]);
    const llm = new OpenAiCompatibleLlm('https://x/v1', 'k', 'm', f.impl, [], [0, 0]);
    await expect(llm.complete('sys', 'hi')).rejects.toThrow('HTTP 401');
    expect(f.bodies).toHaveLength(1);
  });

  it('sends no fallback list unless one is set or the endpoint is OpenRouter', async () => {
    const f = fakeFetch([200]);
    await new OpenAiCompatibleLlm('https://x/v1', 'k', 'm', f.impl).complete('s', 'u');
    expect(f.bodies[0]?.models).toBeUndefined();
    expect(llmFromEnv({ LLM_API_KEY: 'k', LLM_FALLBACK_MODELS: '' })).not.toBeNull();
  });
});
