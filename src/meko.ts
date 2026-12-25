// The planner's only link to Meko: one MCP endpoint (streamable HTTP, JSON-RPC).
//
// How Meko behaves (checked against Meko Cloud, Dec 2026):
// - Every tool needs a conversation_id; memories belong to the datapack, so any
//   agent in any conversation of the datapack can read them. agent_id records
//   who wrote a memory.
// - memory_add keeps the text exactly; memory_get_all does not return metadata.
//   So structured data rides inside the text as a tag, ⟦pp:{...}⟧, which this
//   module adds on write and strips on read. Callers only see clean text plus
//   metadata.
// - memory_promote moves memories out of working memory into the datapack's
//   knowledge (listed with memory_get_all promoted=true). The planner promotes
//   each closed month's summary there as household history.
//
// `MekoStore` talks to Meko; `MemoryStore` is an in-memory stand-in with the
// same rules, for tests and offline demos.

export interface Memory {
  id: string;
  text: string;
  agentId: string;
  /** True once promoted to the datapack's knowledge. */
  shared: boolean;
  score?: number;
  metadata?: Record<string, unknown>;
}

export interface ContextHits {
  memory: Memory[];
  knowledge: { text: string; source?: string; score?: number }[];
  conversation: { text: string; score?: number }[];
}

export interface Passage {
  text: string;
  /** The document's title (its first heading). */
  source?: string;
  documentId?: string;
  score?: number;
}

/** One saved exchange, with the reasoning logged beside it. */
export interface Turn {
  input: string;
  output: string;
  reasoning: string;
}

export interface Quality {
  /** Percentage of recent searches that found a strong match (null if Meko gave none). */
  pct: number | null;
  searches: number | null;
  strong: number | null;
  /** Open to-dos: what Meko says would answer the weak searches. */
  todos: { id: string; title: string; searches: number; examples: { query: string; count: number }[] }[];
}

export interface ContextStore {
  readonly kind: 'meko' | 'memory';
  addMemory(m: { text: string; agentId: string; conversationId?: string; metadata?: Record<string, unknown> }): Promise<string>;
  searchMemory(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Memory[]>;
  /** Working memory (not promoted), oldest first. `since` (epoch ms) lets the store skip older ones. */
  allMemories(q: { agentId: string; conversationId?: string; since?: number }): Promise<Memory[]>;
  /** Memories promoted to the datapack's knowledge, oldest first. */
  promotedMemories(q: { conversationId?: string; since?: number }): Promise<Memory[]>;
  promote(p: { memoryIds: string[]; agentId: string; conversationId?: string }): Promise<void>;
  contextSearch(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<ContextHits>;
  createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string>;
  addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Record<string, unknown> }): Promise<void>;
  /** The turns saved in a conversation, oldest first. Meko saves them in the background, so the newest can be missing for a few seconds. */
  conversationTurns(q: { conversationId: string; agentId: string }): Promise<Turn[]>;
  putArtifact(a: { filename: string; content: string; contentType: string; agentId: string; conversationId?: string }): Promise<string>;
  trackTokens(t: { conversationId: string; name: string; model: string; inputTokens: number; outputTokens: number }): Promise<void>;
  /** Adds a document to the datapack's knowledge base (chunked and indexed for search). Unchanged files are not sent twice. */
  uploadDocument(d: { filename: string; content: string; agentId: string; conversationId?: string }): Promise<{ key: string; alreadyUploaded: boolean }>;
  /** Indexing state of an uploaded document: e.g. "pending", "indexed", "failed". */
  documentState(d: { key: string; conversationId?: string }): Promise<string>;
  /** Passages from the knowledge base's documents. */
  searchKnowledge(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Passage[]>;
  /** Meko's self-learning report on the datapack: how well recent searches were answered and what to add. Null when not available. */
  quality(q: { conversationId?: string }): Promise<Quality | null>;
  /** Empties a measurement datapack's working memory. Never the live site's: visitors' households are in it. */
  clear(): Promise<void>;
}

// --- Tags: structured data inside memory text -------------------------------

const TAG = /\s*⟦pp:(\{.*\})⟧\s*$/s;

export function tagged(text: string, metadata?: Record<string, unknown>): string {
  return metadata && Object.keys(metadata).length ? `${text} ⟦pp:${JSON.stringify(metadata)}⟧` : text;
}

export function untagged(raw: string): { text: string; metadata?: Record<string, unknown> } {
  const m = TAG.exec(raw);
  if (!m) return { text: raw };
  try {
    return { text: raw.slice(0, m.index), metadata: JSON.parse(m[1]!) as Record<string, unknown> };
  } catch {
    return { text: raw };
  }
}

// --- Meko over MCP ----------------------------------------------------------

export class MekoError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

type Obj = Record<string, unknown>;
type P<K extends keyof ContextStore> = ContextStore[K] extends (a: infer A) => unknown ? A : never;

export const DEMO_DATAPACK = 'payday-planner-demo';

export class MekoStore implements ContextStore {
  readonly kind = 'meko' as const;
  private session: string | null = null;
  private nextId = 1;
  private datapack: Promise<string> | null = null;
  private fallbackConversation: Promise<string> | null = null;

  /**
   * @param datapackIdOrName a datapack id, or a name to find or create.
   */
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly datapackIdOrName: string = DEMO_DATAPACK,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Calls one Meko MCP tool in the planner's datapack and returns its result as JSON. */
  async tool(name: string, args: Obj): Promise<Obj> {
    const datapack_id = args.datapack_id ?? (await this.datapackId());
    const conversation_id = args.conversation_id ?? (await this.conversation());
    return this.raw(name, { ...args, datapack_id, conversation_id });
  }

  /** The datapack the planner writes to: found by name, created if missing. */
  datapackId(): Promise<string> {
    this.datapack ??= (async () => {
      if (/^[0-9a-f-]{36}$/i.test(this.datapackIdOrName)) return this.datapackIdOrName;
      // Finding the datapack needs a conversation too; open one in the default datapack.
      const setup = await this.raw('conversation_create', { agent_id: 'coordinator', session_id: 'payday-planner-setup', title: 'Payday Planner: setup' });
      const conversation_id = String(setup.id ?? setup.conversation_id);
      const list = await this.raw('datapack_list', { query: this.datapackIdOrName, limit: 50, conversation_id });
      const items = (Array.isArray(list) ? list : ((list.items ?? list.datapacks ?? list.results ?? []) as Obj[])) as Obj[];
      const found = items.find((d) => d.datapack_name === this.datapackIdOrName || d.name === this.datapackIdOrName);
      if (found) return String(found.datapack_id ?? found.id);
      const made = await this.raw('datapack_create', { name: this.datapackIdOrName, description: 'Payday Planner: household memory for the ContextCon demo', conversation_id });
      const id = made.datapack_id ?? made.id;
      if (typeof id !== 'string') throw new MekoError('Meko did not return a datapack id.');
      return id;
    })();
    this.datapack.catch(() => (this.datapack = null));
    return this.datapack;
  }

  /** Meko needs a conversation for every call; reads outside a session use this one. */
  private conversation(): Promise<string> {
    this.fallbackConversation ??= this.createConversation({ agentId: 'coordinator', sessionId: 'payday-planner-reads', title: 'Payday Planner: reads outside a session' });
    this.fallbackConversation.catch(() => (this.fallbackConversation = null));
    return this.fallbackConversation;
  }

  private async raw(name: string, args: Obj): Promise<Obj> {
    if (!this.session) await this.initialize();
    const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const result = (await this.rpc('tools/call', { name, arguments: clean })) as {
      content?: { type: string; text?: string }[];
      structuredContent?: Obj;
      isError?: boolean;
    };
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
    let parsed: Obj = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Obj;
      } catch {
        parsed = { text };
      }
    } else if (result.structuredContent) {
      parsed = (result.structuredContent.result as Obj | undefined) ?? result.structuredContent;
    }
    // Meko reports some failures as a normal reply: {"error": "...", "detail": "..."}.
    if (!result.isError && typeof parsed.error === 'string' && !Array.isArray(parsed)) {
      throw new MekoError(`Meko ${name}: ${parsed.error}${parsed.detail ? ` (${String(parsed.detail)})` : ''}`, parsed.error);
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

  /**
   * Sends one request. When the connection itself fails (nothing reached Meko), it tries
   * again, up to twice: resending cannot store anything twice. Any other failure, where
   * the request may have arrived, is not retried.
   */
  private async send(headers: Record<string, string>, body: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.fetchImpl(this.url, { method: 'POST', headers, body });
      } catch (e) {
        const code = String((e as { cause?: { code?: unknown } }).cause?.code ?? '');
        if (attempt >= 2 || !CONNECT_FAILED.has(code)) throw e;
        await new Promise((r) => setTimeout(r, 1_000 * (attempt + 1)));
      }
    }
  }

  private async post(body: Obj): Promise<{ result?: unknown; error?: { message: string } } | null> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.apiKey}`,
      'user-agent': 'payday-planner/0.1',
    };
    if (this.session) headers['mcp-session-id'] = this.session;
    const response = await this.send(headers, JSON.stringify(body));
    const session = response.headers.get('mcp-session-id');
    if (session) this.session = session;
    if (response.status === 202 || !('id' in body)) return null;
    if (!response.ok) throw new MekoError(`Meko answered HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const type = response.headers.get('content-type') ?? '';
    const raw = await response.text();
    if (type.includes('text/event-stream')) {
      for (const line of raw.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = JSON.parse(line.slice(5).trim()) as { id?: unknown };
        if (data.id === body.id) return data as { result?: unknown; error?: { message: string } };
      }
      return null;
    }
    return JSON.parse(raw) as { result?: unknown; error?: { message: string } };
  }

  async addMemory(m: { text: string; agentId: string; conversationId?: string; metadata?: Obj }): Promise<string> {
    const out = await this.tool('memory_add', { text: tagged(m.text, m.metadata), agent_id: m.agentId, conversation_id: m.conversationId });
    const first = (out.results as Obj[] | undefined)?.[0];
    return String(first?.id ?? out.id ?? out.memory_id ?? '');
  }

  async searchMemory(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Memory[]> {
    const out = await this.tool('memory_search', { query: q.query, agent_id: q.agentId, conversation_id: q.conversationId, limit: q.limit ?? 8 });
    return ((out.results as Obj[] | undefined) ?? []).map(toMemory);
  }

  async allMemories(q: { agentId: string; conversationId?: string; since?: number }): Promise<Memory[]> {
    return this.pages(q.conversationId, false, q.since);
  }

  async promotedMemories(q: { conversationId?: string; since?: number }): Promise<Memory[]> {
    return (await this.pages(q.conversationId, true, q.since)).map((m) => ({ ...m, shared: true }));
  }

  private async pages(conversationId: string | undefined, promoted: boolean, since?: number): Promise<Memory[]> {
    const all: Memory[] = [];
    for (let page = 1; page <= 200; page++) {
      const out = await this.tool('memory_get_all', { conversation_id: conversationId, promoted, page, page_size: 100 });
      const list = ((promoted ? out.promoted_memories : out.memories) as Obj[] | undefined) ?? [];
      all.push(...list.map(toMemory));
      if (page >= Number(out.total_pages ?? 1) || list.length === 0) break;
      // Meko lists the newest first. Once a page ends before `since`, the rest is older still.
      const times = list.map((x) => Date.parse(String(x.created_at)));
      const newestFirst = times.every((t, i) => Number.isFinite(t) && (i === 0 || t <= times[i - 1]!));
      if (since !== undefined && newestFirst && times.at(-1)! < since) break;
    }
    return all.sort((a, b) => String(a.metadata?.created ?? '').localeCompare(String(b.metadata?.created ?? '')));
  }

  async promote(p: { memoryIds: string[]; agentId: string; conversationId?: string }): Promise<void> {
    if (p.memoryIds.length === 0) return;
    await this.tool('memory_promote', { memory_ids: p.memoryIds, agent_id: p.agentId, conversation_id: p.conversationId });
  }

  async contextSearch(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<ContextHits> {
    const out = await this.tool('context_search', { query: q.query, agent_id: q.agentId, conversation_id: q.conversationId, limit: q.limit ?? 20 });
    const r = (out.results as Obj | undefined) ?? {};
    const conv = r.conversation as Obj | Obj[] | undefined;
    const hits = (Array.isArray(conv) ? conv : ((conv?.hits as Obj[] | undefined) ?? [])) as Obj[];
    const textOf = (x: Obj) => String(x.text ?? x.memory ?? x.chunk_text ?? x.content ?? x.chunk ?? x.output ?? '');
    return {
      memory: ((r.memory as Obj[] | undefined) ?? []).map(toMemory),
      knowledge: ((r.knowledge_base as Obj[] | undefined) ?? [])
        .map((x) => {
          const raw = textOf(x);
          return { text: untagged(raw.replace(/^Section: .+\n+/, '')).text.trim(), source: (/^Section: (.+)$/m.exec(raw)?.[1] ?? (x.filename as string | undefined))?.trim(), score: num(x.rerank_score ?? x.score) };
        })
        .filter((k) => k.text),
      conversation: hits.map((x) => ({ text: textOf(x), score: num(x.score) })),
    };
  }

  async createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string> {
    // conversation_create is the one call that doesn't need a conversation.
    const out = await this.raw('conversation_create', { agent_id: c.agentId, session_id: c.sessionId, title: c.title, datapack_id: await this.datapackId() });
    return String(out.id ?? out.conversation_id ?? c.sessionId);
  }

  async addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Obj }): Promise<void> {
    await this.tool('conversation_add_message', {
      conversation_id: m.conversationId,
      agent_id: m.agentId,
      input: m.input,
      output: m.output,
      reasoning: m.reasoning,
      plan: m.plan ? m.plan.split('\n') : undefined,
      metadata: m.metadata ? JSON.stringify(m.metadata) : undefined,
    });
  }

  async conversationTurns(q: { conversationId: string; agentId: string }): Promise<Turn[]> {
    const turns: Turn[] = [];
    // Only the agent that opened a conversation can read it.
    for (let page = 0; page < 20; page++) {
      const out = await this.tool('conversation_get', { conversation_id: q.conversationId, agent_id: q.agentId, include_messages: true, limit: 100, offset: page * 100 });
      const messages = (out.messages as Obj[] | undefined) ?? [];
      turns.push(...messages.map((m) => ({ input: String(m.input ?? ''), output: String(m.output ?? ''), reasoning: String(m.reasoning ?? '') })));
      if (messages.length < 100) break;
    }
    return turns;
  }

  async putArtifact(a: { filename: string; content: string; contentType: string; agentId: string; conversationId?: string }): Promise<string> {
    const out = await this.tool('artifact_put', {
      filename: a.filename,
      content_base64: Buffer.from(a.content).toString('base64'),
      content_type: a.contentType,
      agent_id: a.agentId,
      conversation_id: a.conversationId,
    });
    return String(out.content_hash ?? out.hash ?? '');
  }

  async uploadDocument(d: { filename: string; content: string; agentId: string; conversationId?: string }): Promise<{ key: string; alreadyUploaded: boolean }> {
    const { createHash } = await import('node:crypto');
    const bytes = Buffer.from(d.content, 'utf8');
    const out = await this.tool('knowledgebase_upload_document', {
      filename: d.filename,
      size: bytes.length,
      content_hash: createHash('sha256').update(bytes).digest('hex'),
      content_head_base64: bytes.subarray(0, 3072).toString('base64'),
      agent_id: d.agentId,
      conversation_id: d.conversationId,
    });
    const key = String(out.key ?? (out.fields as Obj | undefined)?.key ?? '');
    if (out.already_uploaded) return { key, alreadyUploaded: true };
    if (typeof out.url !== 'string' || !out.fields) throw new MekoError('Meko did not return an upload form.');
    // A presigned S3 POST: the policy fields first, the file last.
    const form = new FormData();
    for (const [k, v] of Object.entries(out.fields as Obj)) form.append(k, String(v));
    form.append('file', new Blob([bytes], { type: 'text/markdown' }), d.filename);
    const res = await this.fetchImpl(out.url, { method: 'POST', body: form });
    if (!res.ok) throw new MekoError(`Upload of ${d.filename} failed: HTTP ${res.status}`);
    return { key, alreadyUploaded: false };
  }

  async documentState(d: { key: string; conversationId?: string }): Promise<string> {
    const out = await this.tool('knowledgebase_document_status', { document_key: d.key, conversation_id: d.conversationId });
    return String(out.state ?? out.status ?? 'unknown');
  }

  async searchKnowledge(q: { query: string; agentId: string; conversationId?: string; limit?: number }): Promise<Passage[]> {
    const out = await this.tool('knowledgebase_search', { query: q.query, agent_id: q.agentId, conversation_id: q.conversationId, limit: q.limit ?? 5 });
    const list = (Array.isArray(out) ? out : ((out.results ?? out.hits ?? out.items ?? []) as Obj[])) as Obj[];
    return list.map((x) => {
      const raw = String(x.chunk_text ?? x.text ?? x.chunk ?? x.content ?? '');
      const title = /^Section: (.+)$/m.exec(raw)?.[1];
      return {
        text: untagged(raw.replace(/^Section: .+\n+/, '')).text.trim(),
        source: title?.trim(),
        documentId: typeof x.document_id === 'string' ? x.document_id : undefined,
        score: num(x.rerank_score ?? x.score),
      };
    });
  }

  async quality(q: { conversationId?: string }): Promise<Quality | null> {
    const out = await this.tool('selflearning_status', { datapack_id: await this.datapackId(), conversation_id: q.conversationId, last: '14d' });
    const qv = (out.quality ?? {}) as Obj;
    const todos = ((out.todos ?? []) as Obj[])
      .filter((t) => t.state === 'todo')
      .map((t) => ({
        id: String(t.id ?? ''),
        title: String(t.title ?? ''),
        searches: Number(t.searches ?? 0),
        examples: ((t.examples ?? []) as Obj[]).map((e) => ({ query: String(e.label ?? ''), count: Number(e.count ?? 1) })),
      }));
    return { pct: num(qv.pct) ?? null, searches: num(qv.searches) ?? null, strong: num(qv.high) ?? null, todos };
  }


  /** Only ever clears a named measurement datapack: never the live site's, never one passed in by id. */
  async clear(): Promise<void> {
    if (!this.datapackIdOrName.startsWith('payday-planner-metrics')) throw new MekoError('Refusing to clear a datapack that is not kept for measurements.');
    // memory_delete_all deletes one agent's memories, and a large delete can take several calls.
    for (const agent_id of ['coordinator', 'bills-agent', 'debt-agent', 'savings-agent']) {
      for (let call = 1; ; call++) {
        const out = await this.tool('memory_delete_all', { agent_id });
        if (out.complete !== false) break;
        if (call >= 50) throw new MekoError(`Meko still holds memories written by ${agent_id} after ${call} delete calls.`);
      }
    }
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

/** Errors raised before a request is sent, so it is safe to send again. */
const CONNECT_FAILED = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** One Meko memory record → Memory. Only these fields leave this module (no account details). */
function toMemory(x: Obj): Memory {
  const { text, metadata } = untagged(String(x.memory ?? x.data ?? x.text ?? ''));
  return {
    id: String(x.id ?? x.memory_id ?? ''),
    text,
    agentId: String(x.agent_id ?? ''),
    shared: Boolean(x.promoted_to_kb_at),
    score: num(x.score),
    metadata: { ...metadata, created: x.created_at },
  };
}

// --- In-memory stand-in with Meko's rules -----------------------------------

interface Stored {
  id: string;
  raw: string;
  agentId: string;
  promoted: boolean;
  at: number;
}

export class MemoryStore implements ContextStore {
  readonly kind = 'memory' as const;
  private readonly stored: Stored[] = [];
  readonly conversations = new Map<string, { title: string; agentId: string; messages: { agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Obj }[] }>();
  readonly artifacts = new Map<string, { filename: string; content: string }>();
  readonly tokens: { name: string; model: string; inputTokens: number; outputTokens: number }[] = [];
  private seq = 0;

  /** Everything stored, decoded: for tests. */
  get memories(): Memory[] {
    return this.stored.map(decode);
  }

  async addMemory(m: P<'addMemory'>): Promise<string> {
    const id = `mem_${++this.seq}`;
    this.stored.push({ id, raw: tagged(m.text, m.metadata), agentId: m.agentId, promoted: false, at: this.seq });
    return id;
  }

  async searchMemory(q: P<'searchMemory'>): Promise<Memory[]> {
    return rank(this.stored.filter((m) => !m.promoted), q.query).slice(0, q.limit ?? 8);
  }

  async allMemories(_q: P<'allMemories'>): Promise<Memory[]> {
    return this.stored.filter((m) => !m.promoted).map(decode);
  }

  async promotedMemories(_q?: P<'promotedMemories'>): Promise<Memory[]> {
    return this.stored.filter((m) => m.promoted).map(decode);
  }

  async promote(p: P<'promote'>): Promise<void> {
    for (const m of this.stored) if (p.memoryIds.includes(m.id)) m.promoted = true;
  }

  async contextSearch(q: P<'contextSearch'>): Promise<ContextHits> {
    const conversation = [...this.conversations.values()].flatMap((c) => c.messages.map((m) => ({ text: `${m.input} → ${m.output}`, score: overlap(q.query, `${m.input} ${m.output}`) })));
    return {
      memory: await this.searchMemory(q),
      knowledge: rank(this.stored.filter((m) => m.promoted), q.query).map((m) => ({ text: m.text, score: m.score })),
      conversation: conversation.filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, q.limit ?? 8),
    };
  }

  async createConversation(c: { agentId: string; sessionId: string; title: string }): Promise<string> {
    if (!this.conversations.has(c.sessionId)) this.conversations.set(c.sessionId, { title: c.title, agentId: c.agentId, messages: [] });
    return c.sessionId;
  }

  async addMessage(m: { conversationId: string; agentId: string; input: string; output: string; reasoning?: string; plan?: string; metadata?: Obj }): Promise<void> {
    this.conversations.get(m.conversationId)?.messages.push({ agentId: m.agentId, input: m.input, output: m.output, reasoning: m.reasoning, plan: m.plan, metadata: m.metadata });
  }

  async conversationTurns(q: { conversationId: string }): Promise<Turn[]> {
    return (this.conversations.get(q.conversationId)?.messages ?? []).map((m) => ({ input: m.input, output: m.output, reasoning: m.reasoning ?? '' }));
  }

  async putArtifact(a: { filename: string; content: string }): Promise<string> {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(a.content).digest('hex');
    this.artifacts.set(hash, { filename: a.filename, content: a.content });
    return hash;
  }

  readonly documents = new Map<string, { filename: string; content: string }>();

  async uploadDocument(d: { filename: string; content: string }): Promise<{ key: string; alreadyUploaded: boolean }> {
    const { createHash } = await import('node:crypto');
    const key = createHash('sha256').update(d.content).digest('hex');
    const alreadyUploaded = this.documents.has(key);
    this.documents.set(key, { filename: d.filename, content: d.content });
    return { key, alreadyUploaded };
  }

  async documentState(d: { key: string }): Promise<string> {
    return this.documents.has(d.key) ? 'indexed' : 'unknown';
  }

  async searchKnowledge(q: { query: string; limit?: number }): Promise<Passage[]> {
    // Like Meko with small files: one passage per document, titled by its first heading.
    return [...this.documents.entries()]
      .map(([documentId, doc]) => {
        const title = /^#\s+(.+)$/m.exec(doc.content)?.[1]?.trim();
        const text = doc.content.replace(/^#\s+.+\n+/, '').trim();
        return { text, source: title, documentId, score: overlap(q.query, `${title ?? ''} ${text}`) };
      })
      .filter((p) => p.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, q.limit ?? 5);
  }

  async quality(): Promise<Quality | null> {
    return null;
  }

  async clear(): Promise<void> {
    this.stored.splice(0, this.stored.length, ...this.stored.filter((m) => m.promoted));
  }

  async trackTokens(t: { name: string; model: string; inputTokens: number; outputTokens: number }): Promise<void> {
    this.tokens.push({ name: t.name, model: t.model, inputTokens: t.inputTokens, outputTokens: t.outputTokens });
  }
}

function decode(s: Stored): Memory {
  const { text, metadata } = untagged(s.raw);
  return { id: s.id, text, agentId: s.agentId, shared: s.promoted, metadata };
}

const WORD = /[a-z0-9₦]+/g;
function overlap(query: string, text: string): number {
  const q = new Set(query.toLowerCase().match(WORD) ?? []);
  const t = new Set(text.toLowerCase().match(WORD) ?? []);
  let hits = 0;
  for (const w of q) if (w.length > 2 && t.has(w)) hits++;
  return q.size ? hits / q.size : 0;
}
function rank(list: Stored[], query: string): Memory[] {
  return list
    .map((s) => ({ ...decode(s), at: s.at }))
    .map((m) => ({ ...m, score: overlap(query, m.text) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .map(({ at: _a, ...m }) => m);
}
