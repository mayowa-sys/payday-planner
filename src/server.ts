// The demo web app: play the three sessions, talk to the planner, ask "why?" and "what if?".
//
// Each visitor has their own household, named by an id in the page's address. The server keeps
// nothing that Meko doesn't have, so it can stop and start at any time.
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmFromEnv, storeFromEnv } from './config.js';
import { HOUSEHOLD } from './household.js';
import { isHouseholdId, newHouseholdId } from './household-id.js';
import { DAILY, LimitReached, type Limits, Meter, metered } from './limits.js';
import { checkFact, type Llm } from './llm.js';
import type { ContextStore } from './meko.js';
import { AGENTS, Planner } from './planner.js';
import { STORY } from './story.js';
import { OutOfOrder, Visits } from './visit.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const KNOWLEDGE = fileURLToPath(new URL('../knowledge/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface AppOptions {
  store: ContextStore;
  label: string;
  llm: Llm | null;
  /** Daily limits per visitor and for the site; false for none. */
  limits: Limits | false;
}

function makeApi(options: AppOptions) {
  const { label, llm } = options;
  const meter = new Meter(options.limits);
  const store = metered(options.store, meter);
  const visits = new Visits(store, llm);

  /** The households' papers, uploaded to Meko's knowledge base once per server. They are the same for everyone. */
  let documents: ReturnType<Planner['loadDocuments']> | null = null;
  let documentsReady = false;
  function loadDocuments() {
    documents ??= (async () => {
      const files = (await readdir(KNOWLEDGE)).filter((f) => f.endsWith('.md')).sort();
      const docs = await Promise.all(files.map(async (filename) => ({ filename, content: await readFile(join(KNOWLEDGE, filename), 'utf8') })));
      return new Planner(store, HOUSEHOLD).loadDocuments(docs);
    })();
    documents.then(
      () => (documentsReady = true),
      (e) => {
        console.error(e);
        documents = null;
      },
    );
    return documents;
  }

  async function api(path: string, body: Record<string, unknown>): Promise<unknown> {
    if (path === '/api/info') return { store: label, kind: store.kind, model: llm ? process.env.LLM_MODEL || 'default' : null, story: STORY, agents: AGENTS };
    // A page with no household yet, or one starting over, gets a new one. The old one stays in Meko.
    if (path === '/api/household' && body.household == null) return { id: newHouseholdId(), sessions: [] };
    if (!ROUTES.has(path)) throw new HttpError(404, 'Not found.');
    if (body.household == null) throw new HttpError(400, 'This page is from an older version. Please reload it.');
    if (!isHouseholdId(body.household)) throw new HttpError(400, "That link isn't a household's. Open the page without the part after #.");

    // Answered at once, while the turn it asks about is still running.
    if (path === '/api/progress') return { steps: visits.peek(body.household)?.steps ?? [] };

    const visit = visits.get(body.household);
    const { planner } = visit;
    const storyMonth = () => {
      const story = STORY.find((x) => x.number === Number(body.session));
      if (!story) throw new HttpError(404, 'No such session.');
      return story;
    };
    /** Opens the month, which closes the ones before it. */
    const open = async () => {
      if (!documentsReady) visit.steps.push({ who: 'coordinator', text: "Reading the family's papers: tenancy, loans and school fees." });
      await loadDocuments().catch(() => null); // the plan still works without them; it just can't use what they say
      return visit.open(storyMonth());
    };
    /** A month that already has a plan: asking about it changes nothing. */
    const planned = () => {
      const month = visit.month(storyMonth().number);
      if (!month?.plan) throw new HttpError(400, 'No plan yet in this session.');
      return { session: month.session, plan: month.plan };
    };

    // Before this turn waits for the one ahead of it, so the page never shows the last turn's steps as this one's.
    if (path === '/api/recall' || path === '/api/tell') visit.steps = [];
    return visit.run(async () => {
      switch (path) {
        case '/api/household':
          return { id: visit.id, sessions: visit.overview() };
        case '/api/recall': {
          meter.check('memories');
          const { session } = await open();
          return planner.recall(session, String(body.query ?? '').slice(0, 500));
        }
        case '/api/tell': {
          meter.check('memories', 'turns');
          const said = String(body.said ?? '').slice(0, 2000);
          const month = await open();
          if (month.closed) throw new HttpError(409, 'That month is closed. Go to the next one.');
          // Scripted turns carry their facts; free text goes to the model.
          const scripted = storyMonth().turns.find((t) => t.said === said);
          if (!scripted && !llm) throw new HttpError(400, 'This copy has no model connected, so only the suggested lines work.');
          const result = await planner.tell(month.session, said, scripted?.facts);
          month.plan = result.plan;
          return result;
        }
        case '/api/explain': {
          const { plan, session } = planned();
          return planner.explain(plan, String(body.line ?? ''), session);
        }
        case '/api/what-if': {
          const facts = (Array.isArray(body.facts) ? body.facts : []).map(checkFact);
          if (!facts.length || facts.some((f) => f === null)) throw new HttpError(400, 'Each what-if fact must be valid.');
          return planner.whatIf(planned().session.month, facts as NonNullable<(typeof facts)[number]>[]);
        }
        case '/api/documents':
          return { documents: await loadDocuments() };
        case '/api/quality':
          // Meko's self-learning report: how well recent searches in this datapack were answered.
          return { quality: await store.quality({}) };
        default:
          // /api/memory: this household's facts and notes, with the agent that wrote each, and its closed months.
          return { working: await planner.workingMemory(), history: await planner.history() };
      }
    });
  }
  return { api, meter };
}

const ROUTES = new Set(['/api/household', '/api/recall', '/api/tell', '/api/explain', '/api/what-if', '/api/documents', '/api/quality', '/api/memory', '/api/progress']);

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

/** Who is calling, for the daily limit. Render's proxy (Cloudflare) sets the first header itself; the others can be faked, which is why the site has a limit too. */
function visitorOf(req: IncomingMessage): string {
  const first = (h: string | string[] | undefined) => String(h ?? '').split(',')[0]!.trim();
  return first(req.headers['cf-connecting-ip']) || first(req.headers['x-forwarded-for']) || req.socket.remoteAddress || 'unknown';
}

export function makeServer(options: Partial<AppOptions> = {}) {
  const fromEnv = options.store ? null : storeFromEnv(process.env);
  const { api, meter } = makeApi({
    store: options.store ?? fromEnv!.store,
    label: options.label ?? fromEnv?.label ?? '',
    llm: options.llm !== undefined ? options.llm : llmFromEnv(process.env),
    limits: options.limits ?? DAILY,
  });
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    try {
      if (path.startsWith('/api/')) {
        // Only /api/info may be read with a plain GET: the rest can write to Meko.
        if (req.method !== 'POST' && path !== '/api/info') throw new HttpError(405, 'Use POST.');
        const body = req.method === 'POST' ? await readBody(req) : {};
        return send(res, 200, await meter.as(visitorOf(req), () => api(path, body)));
      }
      const file = normalize(join(PUBLIC, path === '/' ? 'index.html' : path));
      if (!file.startsWith(PUBLIC)) throw new HttpError(404, 'Not found.');
      const data = await readFile(file).catch(() => null);
      if (!data) throw new HttpError(404, 'Not found.');
      // Checked on every visit, so a new version never runs with an old file.
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof OutOfOrder ? 409 : e instanceof LimitReached ? 429 : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? 'Something went wrong. Please try again.' : (e as Error).message });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 8110);
  const { store, label } = storeFromEnv(process.env);
  makeServer({ store, label }).listen(port, () => console.log(`Payday Planner on http://localhost:${port} (${label})`));
}
