// The planner's only link to Meko: one MCP endpoint (streamable HTTP, JSON-RPC).
//
// Every agent reads and writes the household's context through `ContextStore`.
// `MekoStore` talks to Meko Cloud or a local Meko; `MemoryStore` is an in-memory
// stand-in with the same rules (memories start private to the agent that wrote
// them; promoted memories are shared), used by tests and offline demos.

export interface Memory {
  id: string;
  text: string;
  agentId: string;
  shared: boolean;
  score?: number;
  metadata?: Record<string, unknown>;
}

export interface ContextHits {
  memory: Memory[];
  knowledge: { text: string; source?: string; score?: number }[];
  conversation: { text: string; score?: number }[];
}

export interface ContextStore {
  readonly kind: 'meko' | 'memory';
  addMemory(m: { text: string; agentId: string; conversationId?: string; metadata?: Record<string, unknown> }): Promise<string>;
  searchMemory(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Memory[]>;
  allMemories(q: { agentId: string; conversationId?: string }): Promise<Memory[]>;
  promote(p: { memoryIds: string[]; agentId: string; conversationId?: string }): Promise<void>;
  contextSearch(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<ContextHits>;
  createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string>;
  addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Record<string, unknown> }): Promise<void>;
  putArtifact(a: { filename: string; content: string; contentType: string; agentId: string; conversationId?: string }): Promise<string>;
  trackTokens(t: { conversationId: string; name: string; model: string; inputTokens: number; outputTokens: number }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Meko over MCP

export class MekoError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export class MekoStore implements ContextStore {
  readonly kind = 'meko' as const;
  private session: string | null = null;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly datapackId?: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Calls one Meko MCP tool and returns its result as JSON. */
  async tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.session) await this.initialize();
    const withPack = this.datapackId && args.datapack_id === undefined ? { ...args, datapack_id: this.datapackId } : args;
    const result = (await this.rpc('tools/call', { name, arguments: withPack })) as {
      content?: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
    let parsed: Record<string, unknown> = result.structuredContent ?? {};
    if (!result.structuredContent && text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { text };
      }
    }
    if (result.isError) {
      const code = typeof parsed.code === 'string' ? parsed.code : undefined;
      throw new MekoError(`Meko ${name} failed: ${text || JSON.stringify(parsed)}`.slice(0, 400), code);
    }
    return parsed;
  }

  private async initialize(): Promise<void> {
    await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'payday-planner', version: '0.1.0' },
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const message = await this.post({ jsonrpc: '2.0', id, method, params });
    if (!message) throw new MekoError(`Meko sent no reply to ${method}.`);
    if (message.error) throw new MekoError(`Meko ${method}: ${message.error.message}`);
    return message.result;
  }

  private async post(body: Record<string, unknown>): Promise<{ result?: unknown; error?: { message: string } } | null> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.apiKey}`,
      'user-agent': 'payday-planner/0.1',
    };
    if (this.session) headers['mcp-session-id'] = this.session;
    const response = await this.fetchImpl(this.url, { method: 'POST', headers, body: JSON.stringify(body) });
    const session = response.headers.get('mcp-session-id');
    if (session) this.session = session;
    if (response.status === 202 || !('id' in body)) return null;
    if (!response.ok) throw new MekoError(`Meko answered HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const type = response.headers.get('content-type') ?? '';
    const raw = await response.text();
    if (type.includes('text/event-stream')) {
      // Take the JSON-RPC reply out of the SSE stream.
      for (const line of raw.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = JSON.parse(line.slice(5).trim()) as { id?: unknown };
        if (data.id === body.id) return data as { result?: unknown; error?: { message: string } };
      }
      return null;
    }
    return JSON.parse(raw) as { result?: unknown; error?: { message: string } };
  }

  async addMemory(m: { text: string; agentId: string; conversationId?: string; metadata?: Record<string, unknown> }): Promise<string> {
    const out = await this.tool('memory_add', { text: m.text, agent_id: m.agentId, conversation_id: m.conversationId, metadata: m.metadata });
    return String(pick(out, ['memory_id', 'id']) ?? firstId(out) ?? '');
  }

  async searchMemory(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Memory[]> {
    const out = await this.tool('memory_search', { query: q.query, agent_id: q.agentId, conversation_id: q.conversationId, limit: q.limit ?? 8 });
    return toMemories(listIn(out, ['results', 'memories', 'data']), q.agentId);
  }

  async allMemories(q: { agentId: string; conversationId?: string }): Promise<Memory[]> {
    const out = await this.tool('memory_get_all', { agent_id: q.agentId, conversation_id: q.conversationId, page_size: 100 });
    return toMemories(listIn(out, ['results', 'memories', 'data']), q.agentId);
  }

  async promote(p: { memoryIds: string[]; agentId: string; conversationId?: string }): Promise<void> {
    if (p.memoryIds.length === 0) return;
    await this.tool('memory_promote', { memory_ids: p.memoryIds, agent_id: p.agentId, conversation_id: p.conversationId });
  }

  async contextSearch(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<ContextHits> {
    const out = await this.tool('context_search', { query: q.query, agent_id: q.agentId, conversation_id: q.conversationId, limit: q.limit ?? 8 });
    const textOf = (x: Record<string, unknown>) => String(x.text ?? x.memory ?? x.content ?? x.chunk ?? '');
    return {
      memory: toMemories(listIn(out, ['memory', 'memories']), q.agentId),
      knowledge: listIn(out, ['knowledge_base', 'knowledge']).map((x) => ({ text: textOf(x), source: x.filename as string | undefined, score: num(x.score) })),
      conversation: listIn(out, ['conversation', 'conversations']).map((x) => ({ text: textOf(x), score: num(x.score) })),
    };
  }

  async createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string> {
    const out = await this.tool('conversation_create', { agent_id: c.agentId, session_id: c.sessionId, title: c.title });
    return String(pick(out, ['conversation_id', 'id']) ?? firstId(out) ?? c.sessionId);
  }

  async addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Record<string, unknown> }): Promise<void> {
    await this.tool('conversation_add_message', {
      conversation_id: m.conversationId,
      agent_id: m.agentId,
      input: m.input,
      output: m.output,
      reasoning: m.reasoning,
      plan: m.plan,
      metadata: m.metadata,
    });
  }

  async putArtifact(a: { filename: string; content: string; contentType: string; agentId: string; conversationId?: string }): Promise<string> {
    const out = await this.tool('artifact_put', {
      filename: a.filename,
      content_base64: Buffer.from(a.content).toString('base64'),
      content_type: a.contentType,
      agent_id: a.agentId,
      conversation_id: a.conversationId,
    });
    return String(pick(out, ['content_hash', 'hash']) ?? '');
  }

  async trackTokens(t: { conversationId: string; name: string; model: string; inputTokens: number; outputTokens: number }): Promise<void> {
    await this.tool('track_token_usage', {
      conversation_id: t.conversationId,
      name: t.name,
      model: t.model,
      input_tokens: t.inputTokens,
      output_tokens: t.outputTokens,
      total_tokens: t.inputTokens + t.outputTokens,
    });
  }
}

const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const pick = (o: Record<string, unknown>, keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);
function firstId(o: Record<string, unknown>): unknown {
  const data = o.data as Record<string, unknown> | undefined;
  return data && typeof data === 'object' ? pick(data, ['memory_id', 'conversation_id', 'id']) : undefined;
}
function listIn(o: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
  for (const k of keys) {
    const v = o[k];
    if (Array.isArray(v)) return v as Record<string, unknown>[];
    if (v && typeof v === 'object') {
      const inner = listIn(v as Record<string, unknown>, ['results', 'items', 'memories']);
      if (inner.length) return inner;
    }
  }
  return [];
}
function toMemories(list: Record<string, unknown>[], agentId: string): Memory[] {
  return list.map((x) => ({
    id: String(x.id ?? x.memory_id ?? ''),
    text: String(x.memory ?? x.text ?? x.content ?? ''),
    agentId: String(x.agent_id ?? agentId),
    shared: Boolean(x.promoted ?? x.shared ?? x.is_promoted ?? false),
    score: num(x.score),
    metadata: (x.metadata as Record<string, unknown> | undefined) ?? undefined,
  }));
}

// ---------------------------------------------------------------------------
// In-memory stand-in with Meko's sharing rules

interface StoredMemory extends Memory {
  conversationId?: string;
  at: number;
}

export class MemoryStore implements ContextStore {
  readonly kind = 'memory' as const;
  readonly memories: StoredMemory[] = [];
  readonly conversations = new Map<string, { title: string; agentId: string; messages: { agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Record<string, unknown> }[] }>();
  readonly artifacts = new Map<string, { filename: string; content: string }>();
  readonly tokens: { name: string; model: string; inputTokens: number; outputTokens: number }[] = [];
  private seq = 0;

  async addMemory(m: { text: string; agentId: string; conversationId?: string; metadata?: Record<string, unknown> }): Promise<string> {
    const id = `mem_${++this.seq}`;
    this.memories.push({ id, text: m.text, agentId: m.agentId, shared: false, metadata: m.metadata, conversationId: m.conversationId, at: this.seq });
    return id;
  }

  /** What an agent can see: its own private memories plus everything promoted. */
  private visible(agentId: string): StoredMemory[] {
    return this.memories.filter((m) => m.shared || m.agentId === agentId);
  }

  async searchMemory(q: { query: string; agentId: string; limit?: number }): Promise<Memory[]> {
    return rank(this.visible(q.agentId), q.query).slice(0, q.limit ?? 8);
  }

  async allMemories(q: { agentId: string }): Promise<Memory[]> {
    return this.visible(q.agentId).map((m) => ({ ...m }));
  }

  async promote(p: { memoryIds: string[]; agentId: string }): Promise<void> {
    for (const m of this.memories) if (p.memoryIds.includes(m.id) && m.agentId === p.agentId) m.shared = true;
  }

  async contextSearch(q: { query: string; agentId: string; limit?: number }): Promise<ContextHits> {
    const conversation = [...this.conversations.values()].flatMap((c) => c.messages.map((m) => ({ text: `${m.input} → ${m.output}`, score: overlap(q.query, `${m.input} ${m.output}`) })));
    return {
      memory: await this.searchMemory(q),
      knowledge: [],
      conversation: conversation.filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, q.limit ?? 8),
    };
  }

  async createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string> {
    if (!this.conversations.has(c.sessionId)) this.conversations.set(c.sessionId, { title: c.title, agentId: c.agentId, messages: [] });
    return c.sessionId;
  }

  async addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Record<string, unknown> }): Promise<void> {
    this.conversations.get(m.conversationId)?.messages.push({ agentId: m.agentId, input: m.input, output: m.output, reasoning: m.reasoning, plan: m.plan, metadata: m.metadata });
  }

  async putArtifact(a: { filename: string; content: string }): Promise<string> {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(a.content).digest('hex');
    this.artifacts.set(hash, { filename: a.filename, content: a.content });
    return hash;
  }

  async trackTokens(t: { name: string; model: string; inputTokens: number; outputTokens: number }): Promise<void> {
    this.tokens.push({ name: t.name, model: t.model, inputTokens: t.inputTokens, outputTokens: t.outputTokens });
  }
}

const WORD = /[a-z0-9₦]+/g;
function overlap(query: string, text: string): number {
  const q = new Set(query.toLowerCase().match(WORD) ?? []);
  const t = new Set(text.toLowerCase().match(WORD) ?? []);
  let hits = 0;
  for (const w of q) if (w.length > 2 && t.has(w)) hits++;
  return q.size ? hits / q.size : 0;
}
function rank(list: StoredMemory[], query: string): Memory[] {
  return list
    .map((m) => ({ ...m, score: overlap(query, m.text) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .map(({ conversationId: _c, at: _a, ...m }) => m);
}
