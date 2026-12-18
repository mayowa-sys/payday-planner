import { describe, expect, it } from 'vitest';
import { MekoStore } from '../src/meko.js';

const PACK = '00000000-0000-4000-8000-000000000000';

/** A stand-in Meko server: answers every tool call with `reply`, after `failFirst` connection failures. */
function fakeMeko(reply: (name: string, args: Record<string, unknown>) => unknown, failFirst = 0, failWith = 'UND_ERR_CONNECT_TIMEOUT') {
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
  return { store: new MekoStore('https://meko.test/mcp', 'test-key', PACK, fetchImpl), calls };
}

describe('MekoStore', () => {
  it('sends again when the connection failed before anything reached Meko', async () => {
    const { store, calls } = fakeMeko(() => ({ results: [{ id: 'm1' }] }), 2);
    expect(await store.addMemory({ text: 'Rent is due in March', agentId: 'coordinator' })).toBe('m1');
    expect(calls.filter((c) => c === 'memory_add')).toHaveLength(1);
  });

  it('does not resend when the request may have arrived', async () => {
    const { store } = fakeMeko(() => ({ results: [{ id: 'm1' }] }), 1, 'ECONNRESET');
    await expect(store.addMemory({ text: 'x', agentId: 'coordinator' })).rejects.toThrow('fetch failed');
  });

});
