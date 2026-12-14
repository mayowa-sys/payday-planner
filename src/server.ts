// The demo web app: play the three sessions, talk to the planner, ask "why?" and "what if?".
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmFromEnv, storeFromEnv } from './config.js';
import { HOUSEHOLD } from './household.js';
import { checkFact } from './llm.js';
import type { ContextStore } from './meko.js';
import type { Plan } from './plan.js';
import { AGENTS, Planner, type Session, type TurnResult } from './planner.js';
import { STORY } from './story.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const KNOWLEDGE = fileURLToPath(new URL('../knowledge/', import.meta.url));

/** The household's papers, uploaded to Meko's knowledge base once per server. */
let documents: Promise<{ filename: string; state: string; agent: string }[]> | null = null;
function loadDocuments() {
  documents ??= (async () => {
    const files = (await readdir(KNOWLEDGE)).filter((f) => f.endsWith('.md')).sort();
    const docs = await Promise.all(files.map(async (filename) => ({ filename, content: await readFile(join(KNOWLEDGE, filename), 'utf8') })));
    return state.planner.loadDocuments(docs);
  })();
  documents.catch((e) => {
    console.error(e);
    documents = null;
  });
  return documents;
}
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

interface State {
  store: ContextStore;
  label: string;
  planner: Planner;
  sessions: Map<number, { session: Session; plan?: Plan; log: { said: string; result: Omit<TurnResult, 'plan'> }[]; closed: boolean }>;
}

const llm = llmFromEnv(process.env);
let state = fresh();

function fresh(): State {
  const { store, label } = storeFromEnv(process.env);
  return { store, label, planner: new Planner(store, HOUSEHOLD, llm), sessions: new Map() };
}

async function open(n: number) {
  let s = state.sessions.get(n);
  if (s) return s;
  const story = STORY.find((x) => x.number === n);
  if (!story) throw new HttpError(404, 'No such session.');
  // Close earlier months first, so this session starts where the last one ended.
  for (const prev of state.sessions.values()) {
    if (!prev.closed && prev.plan && prev.session.number < n) {
      await state.planner.closeMonth(prev.session, prev.plan);
      prev.closed = true;
    }
  }
  await loadDocuments().catch(() => null); // the plan still works without them; "why" just cites less
  s = { session: await state.planner.startSession(n, story.month, story.title), log: [], closed: false };
  state.sessions.set(n, s);
  return s;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function api(path: string, body: Record<string, unknown>): Promise<unknown> {
  switch (path) {
    case '/api/info':
      return { store: state.label, kind: state.store.kind, model: llm ? process.env.LLM_MODEL || 'default' : null, story: STORY, agents: AGENTS };
    case '/api/reset':
      state = fresh();
      documents = null;
      if (!process.env.MEKO_DATAPACK_ID) await state.store.clear();
      return { ok: true };
    case '/api/recall': {
      const s = await open(Number(body.session));
      return state.planner.recall(s.session, String(body.query ?? '').slice(0, 500));
    }
    case '/api/tell': {
      const s = await open(Number(body.session));
      if (s.closed) throw new HttpError(409, 'That month is closed. Start the next session.');
      const said = String(body.said ?? '').slice(0, 2000);
      const story = STORY.find((x) => x.number === s.session.number);
      // Scripted turns carry their facts; free text goes to the model.
      const scripted = story?.turns.find((t) => t.said === said);
      if (!scripted && !llm) throw new HttpError(400, 'No model key is set (LLM_API_KEY), so only the scripted lines work.');
      const result = await state.planner.tell(s.session, said, scripted?.facts);
      s.plan = result.plan;
      const { plan: _p, ...rest } = result;
      s.log.push({ said, result: rest });
      return result;
    }
    case '/api/explain': {
      const s = await open(Number(body.session));
      if (!s.plan) throw new HttpError(400, 'No plan yet in this session.');
      return state.planner.explain(s.plan, String(body.line ?? ''));
    }
    case '/api/what-if': {
      const s = await open(Number(body.session));
      const facts = (Array.isArray(body.facts) ? body.facts : []).map(checkFact);
      if (!facts.length || facts.some((f) => f === null)) throw new HttpError(400, 'Each what-if fact must be valid.');
      return state.planner.whatIf(s.session.month, facts as NonNullable<(typeof facts)[number]>[]);
    }
    case '/api/documents':
      return { documents: await loadDocuments() };
    case '/api/quality':
      // Meko's self-learning report: how well recent searches in this datapack were answered.
      return { quality: await state.store.quality({}) };
    case '/api/memory':
      // This run's working memory (facts and notes, with the agent that wrote each) and promoted history.
      return { working: await state.planner.workingMemory(), history: await state.planner.history() };
    default:
      throw new HttpError(404, 'Not found.');
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 65_536) throw new HttpError(413, 'Too large.');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Bad JSON.');
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function makeServer() {
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    try {
      if (path.startsWith('/api/')) {
        if (req.method !== 'POST' && !['/api/info', '/api/memory', '/api/documents', '/api/quality'].includes(path)) throw new HttpError(405, 'Use POST.');
        return send(res, 200, await api(path, req.method === 'POST' ? await readBody(req) : {}));
      }
      const file = normalize(join(PUBLIC, path === '/' ? 'index.html' : path));
      if (!file.startsWith(PUBLIC)) throw new HttpError(404, 'Not found.');
      const data = await readFile(file).catch(() => null);
      if (!data) throw new HttpError(404, 'Not found.');
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: e instanceof HttpError ? e.message : 'Something went wrong.' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 8110);
  makeServer().listen(port, () => console.log(`Payday Planner on http://localhost:${port} (${state.label})`));
}
