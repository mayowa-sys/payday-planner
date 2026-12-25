import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/meko.js';
import { makeServer } from '../src/server.js';
import { STORY } from '../src/story.js';

// Always the in-memory store, even when a real Meko key is set in the environment.
const server = makeServer({ store: new MemoryStore(), label: 'test', llm: null });
let base = '';
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
const post = async (path: string, body: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, data: (await r.json()) as any };
};
const join = async () => (await post('/api/household', {})).data.id as string;

describe('web app', () => {
  it('serves the page and plays the story end to end', async () => {
    expect((await fetch(base + '/')).status).toBe(200);
    const household = await join();
    for (const s of STORY) {
      for (const t of s.turns) expect((await post('/api/tell', { household, session: s.number, said: t.said })).status).toBe(200);
    }
    const recall = await post('/api/recall', { household, session: 3, query: 'rent and loans' });
    expect(recall.data.memory.length).toBeGreaterThan(0);
    const why = await post('/api/explain', { household, session: 3, line: 'Baby things' });
    expect(why.data.because[0].text).toMatch(/baby/i);
    const w = await post('/api/what-if', { household, session: 3, facts: STORY[2]!.whatIf!.facts });
    expect(w.data.changes.length).toBeGreaterThan(0);
  });

  it('refuses free text without a model and bad what-ifs', async () => {
    const household = await join();
    expect((await post('/api/tell', { household, session: 1, said: 'random words' })).status).toBe(400);
    expect((await post('/api/what-if', { household, session: 1, facts: [{ kind: 'income', value: { who: 'x', amount: -1 } }] })).status).toBe(400);
    expect((await fetch(base + '/../package.json')).status).toBe(404);
  });
});
