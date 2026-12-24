import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { DEMO_DATAPACK, MekoStore } from '../src/meko.js';
import { makeServer } from '../src/server.js';
import { STORY } from '../src/story.js';
import { fakeMeko } from './fake-meko.js';

const PACK = '00000000-0000-4000-8000-000000000000';

/** A stand-in Meko server: answers every tool call with `reply`, after `failFirst` connection failures. */
function scriptedMeko(reply: (name: string, args: Record<string, unknown>) => unknown, failFirst = 0, failWith = 'UND_ERR_CONNECT_TIMEOUT', pack = PACK) {
  const calls: string[] = [];
  let failures = 0;
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    if (failures < failFirst) {
      failures++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: failWith } });
    }
    const body = JSON.parse(init.body) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    calls.push(body.params?.name ?? body.method);
    if (!('id' in body)) return new Response(null, { status: 202 });
    const result = body.method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify(reply(body.params!.name!, body.params!.arguments ?? {})) }] } : {};
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
  }) as unknown as typeof fetch;
  return { store: new MekoStore('https://meko.test/mcp', 'test-key', pack, fetchImpl), calls };
}

describe('MekoStore', () => {
  it('sends again when the connection failed before anything reached Meko', async () => {
    const { store, calls } = scriptedMeko(() => ({ results: [{ id: 'm1' }] }), 2);
    expect(await store.addMemory({ text: 'Rent is due in March', agentId: 'coordinator' })).toBe('m1');
    expect(calls.filter((c) => c === 'memory_add')).toHaveLength(1);
  });

  it('does not resend when the request may have arrived', async () => {
    const { store } = scriptedMeko(() => ({ results: [{ id: 'm1' }] }), 1, 'ECONNRESET');
    await expect(store.addMemory({ text: 'x', agentId: 'coordinator' })).rejects.toThrow('fetch failed');
  });

  it('keeps deleting until Meko says nothing is left', async () => {
    let left = 3;
    const { store, calls } = scriptedMeko((name, args) => {
      if (name === 'conversation_create') return { id: 'c1' };
      if (name === 'datapack_list') return { items: [{ datapack_id: PACK, datapack_name: 'payday-planner-metrics' }] };
      return args.agent_id === 'bills-agent' ? { deleted_count: 1, complete: --left === 0 } : { deleted_count: 0, complete: true };
    }, 0, undefined, 'payday-planner-metrics');
    await store.clear();
    expect(left).toBe(0);
    expect(calls.filter((c) => c === 'memory_delete_all')).toHaveLength(6);
  });

  it('refuses to clear the datapack visitors use', async () => {
    const { store, calls } = scriptedMeko(() => ({ complete: true, id: 'c1', items: [{ datapack_id: PACK, datapack_name: DEMO_DATAPACK }] }), 0, undefined, DEMO_DATAPACK);
    await expect(store.clear()).rejects.toThrow(/Refusing/);
    expect(calls).toHaveLength(0);
  });

  it('stops paging once the rest is older than the household', async () => {
    const day = (d: number) => new Date(Date.UTC(2026, 11, d)).toISOString();
    const pages = [[day(24), day(23)], [day(22), day(10)], [day(9), day(8)], [day(7), day(6)]];
    const asked: unknown[] = [];
    const { store } = scriptedMeko((name, args) => {
      if (name !== 'memory_get_all') return { id: 'c1' };
      asked.push(args.page);
      return { memories: pages[Number(args.page) - 1]!.map((created_at) => ({ id: created_at, memory: 'x', created_at })), total_pages: 4 };
    });
    expect(await store.allMemories({ agentId: 'coordinator', since: Date.UTC(2026, 11, 20) })).toHaveLength(4);
    expect(asked).toEqual([1, 2]);
    expect(await store.allMemories({ agentId: 'coordinator' })).toHaveLength(8);
  });
});

describe('the web app on a Meko endpoint', () => {
  it('stops, starts again, and carries on from what Meko holds', async () => {
    const meko = fakeMeko();
    const url = await meko.listen();
    const start = async () => {
      const app = makeServer({ store: new MekoStore(url, 'local-test', PACK), label: 'fake', llm: null });
      await new Promise<void>((r) => app.listen(0, r));
      const post = async (path: string, body: unknown) => {
        const r = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return (await r.json()) as any;
      };
      return { post, stop: () => new Promise((r) => (app.closeAllConnections(), app.close(r))) };
    };
    let app = await start();
    const { id } = await app.post('/api/household', {});
    const plans = [];
    for (const s of STORY) {
      const recalled = await app.post('/api/recall', { household: id, session: s.number, query: s.opener });
      expect(recalled.memory.length > 0).toBe(s.number > 1);
      plans.push((await app.post('/api/tell', { household: id, session: s.number, said: s.turns[0]!.said })).plan);
      await app.stop();
      app = await start();
      const back = await app.post('/api/household', { household: id });
      expect(back.sessions.map((x: { plan: unknown }) => x.plan)).toEqual(plans);
    }
    await app.stop();
    meko.server.close();
    // Nothing was deleted, and no datapack was touched.
    expect(meko.calls.some((c) => /delete|datapack_/.test(c.name))).toBe(false);
  });
});
