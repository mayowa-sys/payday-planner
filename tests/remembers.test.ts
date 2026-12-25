// The planner that remembers has to survive a restart, keep visitors apart, close a month
// safely when Meko fails halfway, and go easy on Meko's one-time free allowance.
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOUSEHOLD } from '../src/household.js';
import { type ContextStore, MemoryStore } from '../src/meko.js';
import type { Plan } from '../src/plan.js';
import { Planner } from '../src/planner.js';
import { makeServer } from '../src/server.js';
import { STORY } from '../src/story.js';

const open: ReturnType<typeof makeServer>[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

/** Starts a server on `store`. Starting a second one on the same store is a restart: only Meko's side survives. */
async function serve(store: ContextStore, options: Record<string, unknown> = {}) {
  const server = (makeServer as (o?: unknown) => ReturnType<typeof makeServer>)({ store, label: 'test', llm: null, ...options });
  open.push(server);
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, ip = '10.0.0.1') => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) });
    return { status: r.status, data: (await r.json()) as any };
  };
  const say = (household: string, n: number, ip?: string) => post('/api/tell', { household, session: n, said: STORY[n - 1]!.turns[0]!.said }, ip);
  return { base, post, say, join: async (ip?: string) => (await post('/api/household', {}, ip)).data.id as string };
}

const amount = (plan: Plan, name: string) => plan.lines.find((l) => l.name === name)?.amount;

describe('a restart', () => {
  it('keeps December: January still knows the rent and the loans', async () => {
    const store = new MemoryStore();
    const before = await serve(store);
    const id = await before.join();
    const december = (await before.say(id, 1)).data.plan as Plan;

    const after = await serve(store);
    const back = await after.post('/api/household', { household: id });
    expect(back.data).toMatchObject({ id, sessions: [{ number: 1, closed: false }] });
    expect(back.data.sessions[0].plan).toEqual(december);

    const recall = await after.post('/api/recall', { household: id, session: 2, query: STORY[1]!.opener });
    const texts = recall.data.memory.map((m: { text: string }) => m.text).join('\n');
    expect(texts).toMatch(/Rent/);
    expect(texts).toMatch(/FairMoney/);
    const january = (await after.say(id, 2)).data.plan as Plan;
    expect(january.cashIn).toBe(540_000);

    // And again between January and February: both earlier months come back as they were.
    const again = await serve(store);
    const both = (await again.post('/api/household', { household: id })).data.sessions;
    expect(both.map((s: { number: number; closed: boolean }) => [s.number, s.closed])).toEqual([[1, true], [2, false]]);
    expect(both[0].plan).toEqual(december);
    expect(both[1].plan).toEqual(january);
    expect((await again.say(id, 3)).data.plan.cashIn).toBe(690_000);
  });

  it('plays the same three months with restarts as without', async () => {
    const play = async (restart: boolean) => {
      const store = new MemoryStore();
      let server = await serve(store);
      const id = await server.join();
      const plans: Plan[] = [];
      for (const s of STORY) {
        if (restart) server = await serve(store);
        plans.push((await server.say(id, s.number)).data.plan);
      }
      return plans.map((p) => p.lines.map((l) => [l.name, l.amount]));
    };
    expect(await play(true)).toEqual(await play(false));
  });
});

describe('visitors', () => {
  it('each get their own household, even at the same moment', async () => {
    const server = await serve(new MemoryStore());
    const [ada, bola] = await Promise.all([server.join(), server.join()]);
    expect(ada).not.toBe(bola);
    await Promise.all([server.say(ada!, 1), server.say(bola!, 1)]);
    await server.say(ada!, 2);
    const seen = (await server.post('/api/household', { household: bola })).data.sessions;
    expect(seen.map((s: { number: number }) => s.number)).toEqual([1]);
    const mine = (await server.post('/api/memory', { household: bola })).data;
    expect(new Set(mine.working.map((m: { metadata: { run: string } }) => m.metadata.run))).toEqual(new Set([bola]));
  });

  it('never see what another household said, not even in search results', async () => {
    const server = await serve(new MemoryStore());
    const [ada, bola] = [await server.join(), await server.join()];
    await server.say(ada, 1);
    await server.say(ada, 2);
    const recall = await server.post('/api/recall', { household: bola, session: 1, query: STORY[1]!.opener });
    expect(recall.data.memory).toEqual([]);
    expect(JSON.stringify(recall.data)).not.toMatch(/rent|FairMoney/i);
  });

  it('starting over makes a new household and deletes nothing', async () => {
    const store = new MemoryStore();
    const server = await serve(store);
    const id = await server.join();
    await server.say(id, 1);
    const kept = store.memories.length;
    const next = await server.join();
    expect(next).not.toBe(id);
    expect((await server.post('/api/reset', {})).status).toBe(404);
    expect(store.memories.length).toBe(kept);
    expect((await server.post('/api/household', { household: id })).data.sessions).toHaveLength(1);
  });

  it('can still open an old link with no household in it, and get a clear message from an old page', async () => {
    const server = await serve(new MemoryStore());
    expect((await fetch(server.base + '/')).status).toBe(200);
    expect(await server.join()).toMatch(/^[0-9a-z]{8}-[0-9a-f]{32}$/);
    const old = await server.post('/api/tell', { session: 1, said: STORY[0]!.turns[0]!.said });
    expect(old).toMatchObject({ status: 400, data: { error: expect.stringMatching(/reload/i) } });
    expect((await server.post('/api/household', { household: '../../etc' })).status).toBe(400);
  });

  it('recall holds up when many other households share the datapack', async () => {
    const store = new MemoryStore();
    const server = await serve(store, { limits: false });
    const counts: number[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await server.join();
      await server.say(id, 1);
      counts.push((await server.post('/api/recall', { household: id, session: 2, query: 'What bills are due every month?' })).data.memory.length);
    }
    expect(counts.at(-1)).toBe(counts[0]);
    expect(counts[0]).toBeGreaterThan(3);
  });
});

describe('months stay in order', () => {
  it('February will not open before December and January have a plan', async () => {
    const store = new MemoryStore();
    const server = await serve(store);
    const id = await server.join();
    const early = await server.say(id, 3);
    expect(early.status).toBe(409);
    expect(early.data.error).toMatch(/December/);
    expect(store.memories).toHaveLength(0);
  });

  it('two clicks on January at once close December once', async () => {
    const store = new MemoryStore();
    const server = await serve(store);
    const id = await server.join();
    await server.say(id, 1);
    await Promise.all([1, 2, 3].map(() => server.post('/api/recall', { household: id, session: 2, query: 'rent' })));
    expect(store.memories.filter((m) => m.metadata?.app === 'payday-planner-history')).toHaveLength(1);
    expect(store.memories.filter((m) => m.metadata?.key === 'goal:rent')).toHaveLength(2);
  });
});

describe('closing a month', () => {
  /** Plays December, then closes it with Meko failing once at the nth write or promote. Returns the balances after a retry. */
  async function closeWithFailureAt(n: number) {
    const store = new MemoryStore();
    const planner = new Planner(store, HOUSEHOLD);
    const session = await planner.startSession(1, '2026-12', 'December');
    const { plan } = await planner.tell(session, 'x', STORY[0]!.turns[0]!.facts);
    let calls = 0;
    for (const name of ['addMemory', 'promote'] as const) {
      const real = store[name].bind(store) as (a: never) => Promise<never>;
      (store as unknown as Record<string, unknown>)[name] = async (a: never) => {
        if (++calls === n) throw new Error('Meko went away');
        return real(a);
      };
    }
    const failed = await planner.closeMonth(session, plan).then(() => false, () => true);
    if (failed) await planner.closeMonth(session, plan);
    const profile = await planner.profile();
    return {
      failed,
      goals: Object.fromEntries(profile.goals.map((g) => [g.name, g.saved])),
      debts: Object.fromEntries(profile.debts.map((d) => [d.lender, d.balance])),
      history: (await planner.history()).length,
    };
  }

  it('gives the same balances whichever step fails first', async () => {
    const { failed: _none, ...clean } = await closeWithFailureAt(0);
    let failures = 0;
    for (let n = 1; n <= 12; n++) {
      const { failed, ...after } = await closeWithFailureAt(n);
      if (failed) failures++;
      expect(after, `failure at step ${n}`).toEqual(clean);
    }
    expect(failures).toBeGreaterThan(3);
  });
});

describe("Meko's one-time allowance", () => {
  function counted() {
    const store = new MemoryStore();
    const search = vi.spyOn(store, 'contextSearch');
    const papers = vi.spyOn(store, 'searchKnowledge');
    return { store, search, papers };
  }

  it('one full play searches once per session', async () => {
    const { store, search } = counted();
    const server = await serve(store);
    const id = await server.join();
    for (const s of STORY) {
      await server.post('/api/recall', { household: id, session: s.number, query: s.opener });
      await server.say(id, s.number);
    }
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('looks a paper up once, however many visitors ask why', async () => {
    const { store, papers } = counted();
    const server = await serve(store);
    for (let i = 0; i < 3; i++) {
      const id = await server.join();
      await server.say(id, 1);
      const before = papers.mock.calls.length;
      const why = await server.post('/api/explain', { household: id, session: 1, line: 'Rent' });
      expect(why.data.documents[0].source).toMatch(/^Tenancy agreement/);
      expect(why.data.notes[0].paper.source).toMatch(/fees schedule/);
      if (i > 0) expect(papers.mock.calls.length).toBe(before);
    }
  });

  it('stops one visitor at the daily limit without stopping others', async () => {
    const server = await serve(new MemoryStore(), { limits: { visitor: { searches: 2, turns: 2, memories: 1_000 }, site: { searches: 100, turns: 100, memories: 10_000 } } });
    const id = await server.join('10.0.0.7');
    expect((await server.say(id, 1, '10.0.0.7')).status).toBe(200);
    expect((await server.say(id, 1, '10.0.0.7')).status).toBe(200);
    const over = await server.say(id, 1, '10.0.0.7');
    expect(over).toMatchObject({ status: 429, data: { error: expect.stringMatching(/limit/i) } });
    // Starting over doesn't get round it, and someone else is not affected.
    expect((await server.say(await server.join('10.0.0.7'), 1, '10.0.0.7')).status).toBe(429);
    expect((await server.say(await server.join('10.0.0.8'), 1, '10.0.0.8')).status).toBe(200);
  });

  it('still recalls by name once the searches are used up', async () => {
    const { store, search } = counted();
    const server = await serve(store, { limits: { visitor: { searches: 0, turns: 50, memories: 1_000 }, site: { searches: 100, turns: 100, memories: 10_000 } } });
    const id = await server.join();
    await server.say(id, 1);
    const r = await server.post('/api/recall', { household: id, session: 2, query: STORY[1]!.opener });
    expect(r.data.searched).toBe(false);
    expect(r.data.memory.map((m: { text: string }) => m.text).join('\n')).toMatch(/Rent[\s\S]*loan/);
    expect(search).not.toHaveBeenCalled();
  });

  it('opening a page or an address writes nothing', async () => {
    const store = new MemoryStore();
    const server = await serve(store);
    for (const path of ['/', '/api/info']) expect((await fetch(server.base + path)).status).toBe(200);
    for (const path of ['/api/documents', '/api/memory', '/api/quality', '/api/household']) expect((await fetch(server.base + path)).status).toBe(405);
    await server.join();
    expect(store.memories).toHaveLength(0);
    expect(store.documents.size).toBe(0);
    expect(store.conversations.size).toBe(0);
  });
});
