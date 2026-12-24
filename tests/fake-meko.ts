// A local stand-in for Meko's MCP endpoint, in the shapes Meko Cloud replies with, on top of
// MemoryStore. It outlives the web app, so a restart of the app can be tested for real.
import { createServer, type IncomingMessage } from 'node:http';
import { type Memory, MemoryStore, tagged } from '../src/meko.js';

type Args = Record<string, any>;

export function fakeMeko(options: { /** Meko saves turns in the background; how long that takes here. */ turnDelayMs?: number } = {}) {
  const store = new MemoryStore();
  const written = new Map<string, string>();
  const uploads = new Map<string, string>();
  const calls: { name: string; args: Args }[] = [];
  let base = '';

  const page = (list: Memory[], a: Args) => {
    const size = Math.min(100, a.page_size ?? 20);
    const newest = [...list].reverse();
    const start = ((a.page ?? 1) - 1) * size;
    return { rows: newest.slice(start, start + size).map((m) => record(m)), total: list.length, total_pages: Math.max(1, Math.ceil(list.length / size)) };
  };
  const record = (m: Memory) => ({ id: m.id, memory: tagged(m.text, m.metadata), agent_id: m.agentId, created_at: written.get(m.id), score: m.score });

  const tools: Record<string, (a: Args) => Promise<unknown>> = {
    conversation_create: async (a) => ({ id: await store.createConversation({ agentId: a.agent_id, sessionId: a.session_id, title: a.title }) }),
    conversation_add_message: async (a) => {
      const add = () => store.addMessage({ conversationId: a.conversation_id, agentId: a.agent_id, input: a.input, output: a.output, reasoning: a.reasoning, plan: a.plan?.join('\n'), metadata: a.metadata && JSON.parse(a.metadata) });
      if (options.turnDelayMs) setTimeout(add, options.turnDelayMs);
      else await add();
      return { status: 'accepted' };
    },
    conversation_get: async (a) => {
      const c = store.conversations.get(a.conversation_id);
      if (!c || c.agentId !== a.agent_id) return { error: 'not_found', detail: 'No such conversation for this agent.' };
      return { id: a.conversation_id, title: c.title, messages: a.include_messages ? c.messages.slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 100)).map((m) => ({ input: m.input, output: m.output, reasoning: m.reasoning })) : undefined };
    },
    memory_add: async (a) => {
      const id = await store.addMemory({ text: a.text, agentId: a.agent_id });
      written.set(id, new Date().toISOString());
      return { results: [{ id }] };
    },
    memory_get_all: async (a) => {
      const { rows, ...rest } = page(a.promoted ? await store.promotedMemories() : await store.allMemories({ agentId: a.agent_id }), a);
      return { [a.promoted ? 'promoted_memories' : 'memories']: rows, ...rest };
    },
    memory_promote: async (a) => (await store.promote({ memoryIds: a.memory_ids, agentId: a.agent_id }), { promoted: a.memory_ids.length }),
    context_search: async (a) => {
      const hits = await store.contextSearch({ query: a.query, agentId: a.agent_id, limit: a.limit });
      return { results: { memory: hits.memory.map(record), knowledge_base: hits.knowledge, conversation: { hits: hits.conversation } } };
    },
    artifact_put: async (a) => ({ content_hash: await store.putArtifact({ filename: a.filename, content: Buffer.from(a.content_base64, 'base64').toString() }) }),
    track_token_usage: async () => ({}),
    selflearning_status: async () => ({ quality: {}, todos: [] }),
    knowledgebase_upload_document: async (a) => {
      const key = String(a.content_hash);
      if (store.documents.has(key)) return { key, already_uploaded: true };
      uploads.set(key, a.filename);
      return { key, url: `${base}/upload`, fields: { key } };
    },
    knowledgebase_document_status: async (a) => ({ state: await store.documentState({ key: a.document_key }) }),
    knowledgebase_search: async (a) => ({ results: (await store.searchKnowledge({ query: a.query, limit: a.limit })).map((p) => ({ chunk_text: `Section: ${p.source}\n\n${p.text}`, document_id: p.documentId, score: p.score })) }),
  };

  const bodyOf = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  const server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    if (req.url === '/upload') {
      const form = await new Response(body, { headers: { 'content-type': String(req.headers['content-type']) } }).formData();
      const key = String(form.get('key'));
      store.documents.set(key, { filename: uploads.get(key) ?? key, content: await (form.get('file') as unknown as Blob).text() });
      return res.writeHead(204).end();
    }
    const call = JSON.parse(body.toString()) as { id?: number; method: string; params?: { name: string; arguments: Args } };
    if (!('id' in call)) return res.writeHead(202).end();
    let result: unknown = {};
    if (call.method === 'tools/call') {
      const { name, arguments: args } = call.params!;
      calls.push({ name, args });
      const tool = tools[name];
      const reply = tool ? await tool(args) : { error: 'unknown_tool', detail: name };
      result = { content: [{ type: 'text', text: JSON.stringify(reply) }] };
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake' }).end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
  });
  return {
    store,
    calls,
    server,
    /** Starts listening and returns the MCP address. */
    async listen(port = 0): Promise<string> {
      await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
      const address = server.address() as { port: number };
      base = `http://127.0.0.1:${address.port}`;
      return `${base}/mcp`;
    },
  };
}
