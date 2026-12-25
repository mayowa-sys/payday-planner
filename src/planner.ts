// The planning team: a coordinator and three specialists sharing one Meko datapack.
//
// - What the household says becomes facts (model extraction, checked in code).
// - Each fact is written to the household's Meko memory by the specialist that
//   owns it (bills, debt, savings); every agent plans from the same memory.
// - The specialists then plan the month through notes in the same memory: each reads
//   the ones before it and writes its own (see team.ts).
// - The coordinator funds the month from the facts and the notes, in code, stores the
//   plan as an artifact and records a decision trace for every line.
// - Closing a month writes what was paid back to memory, so the next session
//   starts from where this one ended, and promotes a summary of the month into
//   the datapack's knowledge as household history.

import { nextMonth } from './dates.js';
import { bornAt, newHouseholdId } from './household-id.js';
import type { ContextStore, Memory, Passage } from './meko.js';
import { EXTRACT_SYSTEM, type Llm, parseFacts } from './llm.js';
import { type Note, notesFor } from './notes.js';
import { type AgentId, compare, interestOn, makePlan, type Plan, type PlanLine } from './plan.js';
import { type Board, confer, isAbout, type Papers, scratchBoard, sentences } from './team.js';
import { buildProfile, describe, type FactValue, factKey, factMemory, naira, type Profile, saidIn } from './profile.js';

export const AGENTS: Record<AgentId, string> = {
  coordinator: 'Coordinator: merges the specialists and funds the month',
  'bills-agent': 'Bills: income, bills and when money lands',
  'debt-agent': 'Debt: loans, minimums and which to pay down first',
  'savings-agent': 'Savings: goals, deadlines and progress',
};

export function ownerOf(fact: FactValue): AgentId {
  switch (fact.kind) {
    case 'income':
    case 'bill':
    case 'cash':
      return 'bills-agent';
    case 'debt':
      return 'debt-agent';
    case 'goal':
      return 'savings-agent';
    default:
      return 'coordinator';
  }
}

export interface Session {
  number: number;
  id: string;
  conversationId: string;
  month: string;
  title: string;
}

export interface Stored {
  agent: AgentId;
  memoryId: string;
  text: string;
  fact: FactValue;
}

export interface Recalled {
  /** This household's memories only, best first. */
  memory: Memory[];
  /** False when Meko's search wasn't available and only names and words were matched. */
  searched: boolean;
}

/** One month as memory tells it: what was planned, and whether it has been closed. */
export interface Month {
  month: string;
  plan: Plan;
  closed: boolean;
}

export interface TurnResult {
  facts: FactValue[];
  rejected: number;
  stored: Stored[];
  plan: Plan;
  reply: string;
  /** Requests that moved no money this month, said plainly. */
  remarks: string[];
  artifact: string;
}

export interface Explanation {
  line: PlanLine;
  agent: string;
  /**
   * The facts it rests on. When the planner has updated one since (a balance, after a month
   * closed), `words` is what the family first said about it.
   */
  because: { memoryId: string; text: string; words?: { memoryId: string; month: string; said: string } }[];
  /** The specialists' notes that led here, in the order they were written, with the paper a note relied on. */
  notes: { agent: AgentId; memoryId: string; text: string; paper?: { source: string; says: string } }[];
  /** The coordinator's reasoning for this line, read back from the conversation in Meko. Not found: Meko doesn't show it yet, or can't be reached. */
  log?: { found: true; text: string } | { found: false };
  /** What the household's documents in the knowledge base say about this line. */
  documents: { source: string; says: string[] }[];
}

export interface HouseholdDocument {
  filename: string;
  content: string;
}

/** Who reads each document: the specialist that owns what it is about. */
export function documentOwner(filename: string): AgentId {
  if (/loan|debt/i.test(filename)) return 'debt-agent';
  if (/tenancy|rent|saving/i.test(filename)) return 'savings-agent';
  return 'bills-agent';
}

const TERMS = /\b(due|late|grace|charge|surcharge|penalty|notice|early repayment|instalments?|minimum|interest|review|renewal)\b/i;

/**
 * The sentences of a passage that matter for one plan line: those naming the
 * line, or those about dates and penalties in a document about it.
 */
export function relevantSentences(passage: Passage, lineName: string): string[] {
  if (!isAbout(passage, lineName)) return [];
  return sentences(passage.text)
    .filter((x) => !/^synthetic demo document/i.test(x) && TERMS.test(x))
    // Penalties first, then deadlines, then the rest; document order within each.
    .map((x, i) => ({ x, i, rank: /\b(late|grace|surcharge|penalty)\b/i.test(x) ? 0 : /\b(due|renewal|instalments?)\b/i.test(x) ? 1 : 2 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .slice(0, 3)
    .map((s) => s.x);
}

/**
 * True when the question names this memory's bill, goal, earner or lender ("rent",
 * "FairMoney"), or asks about loans or bills in general and this memory is one.
 */
export function mentions(query: string, memory: Memory): boolean {
  const fact = memory.metadata?.fact as { kind?: string; value?: Record<string, unknown> } | undefined;
  if (!fact?.value) return false;
  if (fact.kind === 'debt' && /\b(loans?|debts?|owe)\b/i.test(query)) return true;
  if (fact.kind === 'bill' && /\bbills?\b/i.test(query)) return true;
  const name = fact.value.name ?? fact.value.lender ?? fact.value.who;
  if (typeof name !== 'string' || name.length < 3) return false;
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  return words.length > 0 && words.every((w) => new RegExp(`\\b${w}`, 'i').test(query));
}

/** What an agent is doing right now, for a page that is waiting. */
export interface Step {
  who: AgentId;
  text: string;
}

export class Planner {
  private seq = 0;
  /** Told about each step of a turn as it begins. */
  onStep: (step: Step) => void = () => {};

  constructor(
    private readonly store: ContextStore,
    private readonly household: string,
    private readonly llm: Llm | null = null,
    private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
    /** The household's id. Every memory carries it, so a restart finds them again and households never mix. */
    readonly run: string = newHouseholdId(),
  ) {}

  /**
   * Puts the household's own papers (tenancy agreement, loan terms, school fees)
   * into the datapack's knowledge base, and waits until Meko has indexed them.
   * Files Meko already has are not sent again.
   */
  async loadDocuments(docs: HouseholdDocument[], waitMs = 90_000): Promise<{ filename: string; state: string; agent: AgentId }[]> {
    const conversationId = await this.store.createConversation({ agentId: 'coordinator', sessionId: `${this.household}-documents`, title: 'Household documents' });
    const uploads = await Promise.all(
      docs.map(async (d) => {
        const agent = documentOwner(d.filename);
        const { key } = await this.store.uploadDocument({ filename: d.filename, content: d.content, agentId: agent, conversationId });
        return { filename: d.filename, key, agent, state: 'pending' };
      }),
    );
    const until = Date.now() + waitMs;
    for (;;) {
      for (const u of uploads) if (!/completed|indexed|failed|error/i.test(u.state)) u.state = await this.store.documentState({ key: u.key, conversationId });
      if (uploads.every((u) => /completed|indexed|failed|error/i.test(u.state)) || Date.now() > until) break;
      await new Promise((r) => setTimeout(r, 5_000));
    }
    return uploads.map(({ filename, state, agent }) => ({ filename, state, agent }));
  }

  async startSession(number: number, month: string, title: string): Promise<Session> {
    const id = `${this.household}-${this.run}-session-${number}`;
    const conversationId = await this.store.createConversation({ agentId: 'coordinator', sessionId: id, title });
    return { number, id, conversationId, month, title };
  }

  /** What the team already knows that bears on this message: memory carrying over between sessions. */
  async recall(session: Session, query: string): Promise<Recalled> {
    this.onStep({ who: 'coordinator', text: 'Searching the memory for what the family asked about.' });
    const [working, hits] = await Promise.all([
      this.workingMemory(),
      // Memory is still there when search isn't (used up, or Meko is busy), so carry on without it.
      this.store.contextSearch({ query, agentId: 'coordinator', conversationId: session.conversationId, limit: 20 }).then(
        (h) => h.memory,
        (e: unknown) => {
          console.warn(`Recall without Meko's search: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        },
      ),
    ]);
    // Search finds the topic; show what's true now. A hit on a fact that a later
    // memory replaced (or that isn't indexed yet) is swapped for the current one.
    const keyOf = (m: Memory) => (typeof m.metadata?.key === 'string' ? m.metadata.key : m.id);
    const current = new Map<string, Memory>();
    // Notes are about one month's plan, so only last month's still matter.
    const stale = (m: Memory) => m.metadata?.app === 'payday-planner-note' && nextMonth(String(m.metadata.month)) < session.month;
    for (const m of working) if (!stale(m)) current.set(keyOf(m), m);
    const ended = new Set(working.flatMap((m) => (m.metadata?.fact as { kind?: string; value?: { key?: string } } | undefined)?.kind === 'ended' ? [String((m.metadata!.fact as { value: { key: string } }).value.key)] : []));
    const seen = new Set<string>();
    const memory: Memory[] = [];
    for (const hit of hits ?? []) {
      // The datapack holds every visitor's household; only this one's may be shown.
      if (hit.metadata?.run !== this.run) continue;
      const key = keyOf(hit);
      const now = current.get(key);
      if (!now || seen.has(key) || ended.has(key) || now.metadata?.fact && (now.metadata.fact as { kind: string }).kind === 'ended') continue;
      seen.add(key);
      memory.push({ ...now, score: hit.score });
    }
    // Search ranks by meaning, and a one-word name like "rent" can rank below other bills.
    // When the family names a bill, goal, loan or earner outright, that fact comes first.
    // That holds even when search found it lower down, below the six shown.
    const isLatest = (m: Memory) => current.get(keyOf(m)) === m && !ended.has(keyOf(m));
    // A note an earlier month left for this one comes first of all.
    const left = working.filter((m) => isLatest(m) && (m.metadata?.note as { data?: { forMonth?: string; amount?: number } } | undefined)?.data?.forMonth === session.month && (m.metadata!.note as { data: { amount: number } }).data.amount > 0);
    const named = [...left, ...working.filter((m) => isLatest(m) && mentions(query, m))];
    const first = new Set(named.map(keyOf));
    const rest = memory.filter((m) => !first.has(keyOf(m)));
    // Other households can fill the search results, so match words in this one's memory as well.
    const shown = new Set([...first, ...rest.map(keyOf)]);
    const alike = working
      .filter((m) => current.get(keyOf(m)) === m && !ended.has(keyOf(m)) && !shown.has(keyOf(m)) && (m.metadata?.fact as { kind?: string } | undefined)?.kind !== 'ended')
      .map((m) => ({ m, n: wordsInCommon(query, m.text) }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .map((x) => x.m);
    const scored = named.map((m) => ({ ...m, score: memory.find((h) => keyOf(h) === keyOf(m))?.score }));
    return { memory: [...scored, ...rest, ...alike].slice(0, 6), searched: hits !== null };
  }

  /**
   * One turn: remember what was said, re-plan the month, and record why.
   * `facts` skips the model (the offline demo and tests pass them in).
   */
  async tell(session: Session, said: string, given?: (FactValue | { fact: FactValue; said: string })[]): Promise<TurnResult> {
    let rejected = 0;
    let quoted: { fact: FactValue; said: string }[];
    if (given) {
      quoted = given.map((g) => ('fact' in g ? g : { fact: g, said }));
    } else {
      this.onStep({ who: 'coordinator', text: 'Turning those words into facts, and checking each one.' });
      const out = await this.extract(session, said);
      rejected = out.rejected;
      quoted = out.facts.map((fact) => ({ fact, said }));
    }
    const facts = quoted.map((q) => q.fact);
    if (quoted.length) this.onStep({ who: 'coordinator', text: `Saving ${quoted.length} ${quoted.length === 1 ? 'fact' : 'facts'}, each with the agent that owns it.` });
    const stored = await this.rememberQuoted(session, quoted);
    const { plan, artifact } = await this.planMonth(session, said, stored.map((s) => s.memoryId));
    const remarks = await this.remarks(session.month, stored);
    return { facts, rejected, stored, plan, reply: [summarise(plan, stored), ...remarks].join('\n'), remarks, artifact };
  }

  /**
   * "Put rent first" or "we dropped the gym" can leave the plan exactly as it was.
   * Compares the plan with and without the request, and says so when nothing moved.
   */
  private async remarks(month: string, stored: Stored[]): Promise<string[]> {
    const requests = stored.filter((s) => s.fact.kind === 'ended' || (s.fact.kind === 'preferences' && s.fact.value.putFirst?.length));
    if (!requests.length) return [];
    const memories = during(await this.memories(), month);
    const planFrom = (list: Memory[]) => confer(buildProfile(this.household, list), month, this.papers, scratchBoard()).then((r) => r.plan);
    const now = await planFrom(memories);
    const without = await Promise.all(requests.map(({ memoryId }) => planFrom(memories.filter((m) => m.id !== memoryId))));
    return requests.flatMap(({ fact }, i) => {
      if (compare(without[i]!, now).length) return [];
      if (fact.kind === 'ended') return [`Dropping ${this.nameOf(memories, fact.value.key)} frees nothing this month: the plan had no money for it.`];
      const names = fact.kind === 'preferences' ? (fact.value.putFirst ?? []) : [];
      const leader = without[i]!.lines.find((l) => l.area === 'savings')?.name.toLowerCase();
      const led = names.length === 1 && leader !== undefined && leader.startsWith(names[0]!.toLowerCase());
      return [led ? `${names[0]} already came first among your goals, so this moves no money this month.` : `Putting ${names.join(' and ')} first moves no money this month.`];
    });
  }

  /** The name the family used for a fact, from its key ("bill:fithub-gym" → "FitHub gym"). */
  private nameOf(memories: Memory[], key: string): string {
    const value = memories.filter((m) => m.metadata?.key === key).map((m) => (m.metadata?.fact as { value?: Record<string, unknown> } | undefined)?.value).at(-1);
    return String(value?.name ?? value?.lender ?? value?.who ?? key.split(':').pop()!.replace(/-/g, ' '));
  }

  private async extract(session: Session, said: string): Promise<{ facts: FactValue[]; rejected: number }> {
    if (!this.llm) return { facts: [], rejected: 0 };
    const profile = await this.profile();
    const known = [
      ...profile.incomes.map((i) => `income ${i.who}`),
      ...profile.bills.map((b) => `bill ${b.name}`),
      ...profile.debts.map((d) => `debt ${d.lender}`),
      ...profile.goals.map((g) => `goal ${g.name}`),
    ].join(', ');
    const system = EXTRACT_SYSTEM.replace('{today}', this.today()).replace('{known}', known || 'none yet');
    const reply = await this.llm.complete(system, said);
    await this.store.trackTokens({ conversationId: session.conversationId, name: 'extract_facts', model: reply.model, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
    return parseFacts(reply.text);
  }

  /** Each specialist writes the facts it owns. */
  remember(session: Session, facts: FactValue[], said: string): Promise<Stored[]> {
    return this.rememberQuoted(session, facts.map((fact) => ({ fact, said })));
  }

  private async rememberQuoted(session: Session, quoted: { fact: FactValue; said: string }[], extra: Record<string, unknown> = {}): Promise<Stored[]> {
    // Order comes from the stamp, so the writes can go to Meko in parallel.
    return Promise.all(
      quoted.map(async ({ fact, said }) => {
        const agent = ownerOf(fact);
        const { text, metadata } = factMemory(fact, said);
        const memoryId = await this.store.addMemory({
          text,
          agentId: agent,
          conversationId: session.conversationId,
          metadata: { ...metadata, at: this.stamp(), session: session.number, month: session.month, run: this.run, ...extra },
        });
        return { agent, memoryId, text, fact };
      }),
    );
  }

  /** Every fact in this household's memory, oldest first. */
  async memories(): Promise<Memory[]> {
    return (await this.workingMemory()).filter((m) => m.metadata?.app === 'payday-planner');
  }

  /** Facts and notes in this household's working memory, oldest first. */
  async workingMemory(): Promise<Memory[]> {
    const all = await this.store.allMemories({ agentId: 'coordinator', since: bornAt(this.run) });
    const at = (m: Memory) => Number(m.metadata?.at ?? 0);
    return all.filter((m) => m.metadata?.run === this.run).sort((a, b) => at(a) - at(b));
  }

  /** Closed months, promoted to the datapack's knowledge. */
  async history(): Promise<Memory[]> {
    const all = await this.store.promotedMemories({ since: bornAt(this.run) });
    return all.filter((m) => m.metadata?.run === this.run).sort((a, b) => Number(a.metadata?.at ?? 0) - Number(b.metadata?.at ?? 0));
  }

  async profile(): Promise<Profile> {
    return buildProfile(this.household, await this.memories());
  }

  /**
   * Every month this household has planned, rebuilt from Meko alone. The plan is plain code
   * over memories, so replaying what was known in a month gives that month's plan again.
   */
  async months(): Promise<Month[]> {
    const [working, history] = await Promise.all([this.workingMemory(), this.history()]);
    const closed = new Set(history.map((m) => m.metadata?.month));
    const told = new Set(working.filter((m) => m.metadata?.closes === undefined && typeof m.metadata?.month === 'string').map((m) => m.metadata!.month as string));
    return [...told].sort().map((month) => ({ month, plan: makePlan(buildProfile(this.household, during(working, month)), month, notesFor(working, month)), closed: closed.has(month) }));
  }

  /** What the family's papers say about a bill. */
  private readonly papers: Papers = (name) => this.store.searchKnowledge({ query: `${name}: due date, late payment, instalments and penalties`, agentId: 'bills-agent', limit: 4 });

  /** This household's memory once it holds these ids: Meko can take a moment to show what was just saved. */
  private async including(ids: string[]): Promise<Memory[]> {
    for (let attempt = 0; ; attempt++) {
      const working = await this.workingMemory();
      const there = new Set(working.map((m) => m.id));
      if (ids.every((id) => there.has(id))) return working;
      // Planning without them would give the family a wrong plan, so stop instead.
      if (attempt >= 6) throw new Error('Meko has not shown a memory it just saved.');
      await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
    }
  }

  /** The notes for a month, kept in Meko: every read here is a read from there. */
  private board(session: Session, known: Note[]): Board {
    const written: string[] = [];
    return {
      read: async () => notesFor(await this.including(written), session.month),
      write: async (note) => {
        const same = known.find((n) => n.data.topic === note.data.topic && JSON.stringify([n.text, n.data, n.because]) === JSON.stringify([note.text, note.data, note.because]));
        if (same) return; // already on the board from an earlier turn
        this.onStep({ who: note.agent, text: note.text });
        written.push(await this.store.addMemory({
          text: note.text,
          agentId: note.agent,
          conversationId: session.conversationId,
          metadata: { app: 'payday-planner-note', key: `note:${session.month}:${note.data.topic}`, note: { data: note.data, because: note.because }, month: session.month, at: this.stamp(), run: this.run },
        }));
      },
    };
  }

  /** The team plans the month through its notes; the coordinator stores the plan and records a trace of every decision. */
  async planMonth(session: Session, input: string, justStored: string[] = []): Promise<{ plan: Plan; artifact: string }> {
    const working = await this.including(justStored);
    const profile = buildProfile(this.household, during(working, session.month));
    const board = this.board(session, notesFor(working, session.month));
    const { plan, notes } = await confer(profile, session.month, this.papers, board);
    this.onStep({ who: 'coordinator', text: 'Funding the month day by day, and writing down why.' });
    const artifact = await this.store.putArtifact({
      filename: `plan-${session.month}.json`,
      content: JSON.stringify(plan, null, 2),
      contentType: 'application/json',
      agentId: 'coordinator',
      conversationId: session.conversationId,
    });
    await this.store.addMessage({
      conversationId: session.conversationId,
      agentId: 'coordinator',
      input,
      output: summarise(plan, []),
      plan: plan.lines.map((l) => `${l.agent} → ${l.name}: ${naira(l.amount)} of ${naira(l.wanted)}`).join('\n'),
      reasoning: [
        ...plan.lines.map((l) => `${logged(l)}${l.why}. [memories: ${l.sources.join(', ') || 'default'}]`),
        'Notes read:',
        ...notes.map((n) => `${n.agent} [${n.id}]: ${n.text}`),
      ].join('\n'),
      metadata: { app: 'payday-planner', month: plan.month, cashIn: plan.cashIn, shortfall: plan.shortfall, artifact },
    });
    return { plan, artifact };
  }

  /** Why a line is in the plan: the facts, the papers, the specialists' notes and the logged reasoning, all read from Meko. */
  async explain(plan: Plan, lineName: string, session?: Session): Promise<Explanation | null> {
    const line = plan.lines.find((l) => l.name.toLowerCase() === lineName.toLowerCase()) ?? plan.lines.find((l) => l.name.toLowerCase().includes(lineName.toLowerCase()));
    if (!line) return null;
    const [working, log] = await Promise.all([this.workingMemory(), session && this.readLog(session, line)]);
    const byId = new Map(working.map((m) => [m.id, m]));
    const board = new Map(notesFor(working, plan.month).map((n) => [n.id, n]));
    // Follow the notes back: a line rests on a note, which may rest on another agent's.
    const chain: Note[] = [];
    const follow = (id: string) => {
      const note = board.get(id);
      if (!note || chain.includes(note)) return;
      note.because.forEach(follow);
      chain.push(note);
    };
    line.sources.forEach(follow);
    const facts = line.sources.filter((id) => !board.has(id));

    const name = line.name.replace(/\s*\(.*\)$/, '').replace(/ (minimum|extra repayment)$/, '');
    const passages = line.kind === 'hold' || line.kind === 'buffer' ? [] : await this.papers(name).catch(() => []);
    const documents = passages
      .map((p) => ({ source: p.source ?? 'Household document', says: relevantSentences(p, name) }))
      .filter((d) => d.says.length)
      .slice(0, 2);
    return {
      line,
      agent: AGENTS[line.agent],
      because: facts.map((id) => ({ memoryId: id, text: byId.get(id)?.text ?? '(memory not found)', ...firstSaid(working, byId.get(id)) })),
      notes: chain.map((n) => {
        const split = n.data.topic === 'hold' ? n.data.split : undefined;
        return { agent: n.agent, memoryId: n.id, text: n.text, ...(split && { paper: { source: split.source, says: split.says } }) };
      }),
      ...(log && { log }),
      documents,
    };
  }

  /** The entry for this decision in the session's log. Meko can take a few seconds to show a turn, so look twice. */
  private async readLog(session: Session, line: PlanLine): Promise<NonNullable<Explanation['log']>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 700));
      const turns = await this.store.conversationTurns({ conversationId: session.conversationId, agentId: 'coordinator' }).catch(() => []);
      // The amounts must match: an earlier turn's entry for this line was another decision.
      const entry = turns.flatMap((t) => t.reasoning.split('\n')).filter((x) => x.startsWith(logged(line))).at(-1);
      if (entry) return { found: true, text: entry.slice(line.name.length + 2).replace(/\s*\[memories: [^\]]*\]\s*$/, '') };
    }
    return { found: false };
  }

  /**
   * End of the month: write the new savings and loan balances back to memory, taking the
   * plan as followed, so the next session's plan starts from them.
   *
   * Safe to repeat. The balances are worked out from what was known before the month
   * closed, never from what an earlier attempt wrote, and steps already done are skipped.
   */
  async closeMonth(session: Session, plan: Plan): Promise<Stored[]> {
    const [working, history] = await Promise.all([this.workingMemory(), this.history()]);
    if (history.some((m) => m.metadata?.month === plan.month)) return [];
    const profile = buildProfile(this.household, during(working, plan.month));
    const facts: FactValue[] = [];
    for (const g of profile.goals) {
      const paid = plan.lines.find((l) => l.area === 'savings' && l.name === g.name)?.amount ?? 0;
      if (paid > 0) facts.push({ kind: 'goal', value: { name: g.name, target: g.target, saved: g.saved + paid, by: g.by, priority: g.priority } });
    }
    for (const d of profile.debts) {
      const names = [`${d.lender} minimum`, `${d.lender} extra repayment`];
      const paid = plan.lines.filter((l) => l.area === 'debt' && names.includes(l.name)).reduce((s, l) => s + l.amount, 0);
      // Interest is charged whether or not anything was paid.
      const balance = Math.max(0, d.balance + interestOn(d) - paid);
      if (balance !== d.balance) facts.push({ kind: 'debt', value: { ...stripSource(d), balance } });
    }
    // What the plan kept back is in the account when next month begins.
    const kept = plan.opening + plan.cashIn - plan.lines.filter(isPaid).reduce((s, l) => s + l.amount, 0);
    facts.push({ kind: 'cash', value: { amount: Math.max(0, kept), month: nextMonth(plan.month) } });
    const written = new Set(working.filter((m) => m.metadata?.closes === plan.month).map((m) => m.metadata?.key));
    const stored = await this.rememberQuoted(
      session,
      facts.filter((f) => !written.has(factKey(f))).map((fact) => ({ fact, said: `${plan.month} closed: payments made as planned${fact.kind === 'cash' && plan.assumed ? `, counting the ${naira(plan.assumed.amount)} assumed at its start` : ''}` })),
      { closes: plan.month },
    );
    // The month itself becomes history: a summary promoted into the datapack's knowledge.
    const paid = plan.lines.filter((l) => l.amount > 0 && isPaid(l)).map((l) => `${l.name} ${naira(l.amount)}`).join(', ');
    const waiting = working.find((m) => m.metadata?.app === 'payday-planner-history' && m.metadata.month === plan.month);
    const summaryId = waiting?.id ?? await this.store.addMemory({
      text: `${plan.month} closed for the ${this.household.replace(/-/g, ' ')}: ${plan.assumed ? `${naira(plan.assumed.amount)} assumed in the account and ` : ''}${naira(plan.cashIn)} counted in; paid ${paid}; ${naira(kept)} kept in the account.${plan.shortfall ? ` Short by ${naira(plan.shortfall)}.` : ''}`,
      agentId: 'coordinator',
      conversationId: session.conversationId,
      metadata: { app: 'payday-planner-history', month: plan.month, at: this.stamp(), run: this.run },
    });
    await this.store.promote({ memoryIds: [summaryId], agentId: 'coordinator', conversationId: session.conversationId });
    return stored;
  }

  /** A what-if: the plan if these facts were true, without remembering them. */
  async whatIf(month: string, facts: FactValue[]) {
    const memories = during(await this.memories(), month);
    const extra = facts.map((fact, i) => {
      return { id: `what-if-${i}`, text: describe(fact), agentId: ownerOf(fact), shared: true, metadata: factMemory(fact, '').metadata } satisfies Memory;
    });
    const planFrom = (list: Memory[]) => confer(buildProfile(this.household, list), month, this.papers, scratchBoard()).then((r) => r.plan);
    const [before, after] = await Promise.all([planFrom(memories), planFrom([...memories, ...extra])]);
    return { before, after, changes: compare(before, after) };
  }

  private stamp(): number {
    return Date.now() * 1000 + (this.seq++ % 1000);
  }
}

/** How a line's entry in the log begins. */
const logged = (l: PlanLine) => `${l.name}: ${naira(l.amount)} of ${naira(l.wanted)}. `;

/** What the family said about a fact before a month's close updated it. */
function firstSaid(working: Memory[], now: Memory | undefined): Pick<Explanation['because'][number], 'words'> {
  if (now?.metadata?.closes === undefined) return {};
  const theirs = working.filter((m) => m.metadata?.key === now.metadata!.key && m.metadata?.closes === undefined && Number(m.metadata?.at) < Number(now.metadata!.at)).at(-1);
  const said = theirs && saidIn(theirs);
  return said ? { words: { memoryId: theirs.id, month: String(theirs.metadata!.month), said } } : {};
}

/** Money that leaves the account, as opposed to what is kept in it. */
const isPaid = (l: PlanLine) => l.kind !== 'hold' && l.kind !== 'buffer';

/** What memory held while a month was being planned: everything up to it, but not what closing it wrote. */
function during(memories: Memory[], month: string): Memory[] {
  return memories.filter((m) => {
    const of = String(m.metadata?.month ?? '');
    return of < month || (of === month && m.metadata?.closes !== month);
  });
}

const COMMON = new Set(['what', 'when', 'where', 'which', 'about', 'this', 'that', 'with', 'from', 'have', 'does', 'much', 'your', 'every', 'month', 'remember', 'remind', 'money']);
/** How many telling words of a question appear in a memory. */
function wordsInCommon(query: string, text: string): number {
  const words = (s: string) => new Set((s.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !COMMON.has(w)).map((w) => w.replace(/s$/, '')));
  const there = words(text);
  return [...words(query)].filter((w) => there.has(w)).length;
}

function stripSource<T extends { source: string }>(x: T): Omit<T, 'source'> {
  const { source: _s, ...rest } = x;
  return rest;
}

/** The reply in plain words. Every number here comes from the plan. */
export function summarise(plan: Plan, stored: Stored[]): string {
  const lines: string[] = [];
  if (stored.length) lines.push(`Noted: ${stored.map((s) => describe(s.fact)).join('; ')}.`);
  lines.push(`For ${plan.month}: ${plan.opening ? `${naira(plan.opening)} ${plan.assumed ? 'assumed to be ' : ''}in the account and ` : ''}${naira(plan.cashIn)} coming in.`);
  for (const l of plan.lines.filter((x) => x.amount > 0)) {
    lines.push(`- ${l.date.slice(8)}: ${l.name}, ${naira(l.amount)}${l.amount < l.wanted ? ` of ${naira(l.wanted)}` : ''}`);
  }
  if (plan.leftover > 0) lines.push(`${naira(plan.leftover)} is left unplanned.`);
  lines.push(...plan.todo.map((t) => `To do: ${t}`), ...plan.notes);
  return lines.join('\n');
}
