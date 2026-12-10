// The planning team: a coordinator and three specialists sharing one Meko datapack.
//
// - What the household says becomes facts (model extraction, checked in code).
// - Each fact is written by the specialist that owns it (bills, debt, savings),
//   then promoted to shared memory so every agent plans from the same picture.
// - Each specialist also keeps private working notes that other agents don't see.
// - The coordinator rebuilds the profile from memory, funds the month in code,
//   stores the plan as an artifact and records a decision trace for every line.
// - Closing a month writes what was paid back to memory, so the next session
//   starts from where this one ended.

import type { ContextHits, ContextStore, Memory } from './meko.js';
import { EXTRACT_SYSTEM, type Llm, parseFacts } from './llm.js';
import { type AgentId, compare, extraDebtTarget, makePlan, type Plan, type PlanLine } from './plan.js';
import { buildProfile, describe, type FactValue, factMemory, naira, type Profile } from './profile.js';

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

export interface TurnResult {
  recalled: ContextHits;
  facts: FactValue[];
  rejected: number;
  stored: Stored[];
  plan: Plan;
  reply: string;
  artifact: string;
}

export interface Explanation {
  line: PlanLine;
  agent: string;
  because: { memoryId: string; text: string }[];
}

export class Planner {
  private seq = 0;

  constructor(
    private readonly store: ContextStore,
    private readonly household: string,
    private readonly llm: Llm | null = null,
    private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
  ) {}

  async startSession(number: number, month: string, title: string): Promise<Session> {
    const id = `${this.household}-session-${number}`;
    const conversationId = await this.store.createConversation({ agentId: 'coordinator', sessionId: id, title });
    return { number, id, conversationId, month, title };
  }

  /** What the team already knows that bears on this message: memory carrying over between sessions. */
  async recall(session: Session, query: string): Promise<ContextHits> {
    const hits = await this.store.contextSearch({ query, agentId: 'coordinator', conversationId: session.conversationId, limit: 12 });
    // A fact that a later memory replaced is history, not what's true now.
    const current = new Set<string>();
    const seen = new Set<string>();
    for (const m of [...(await this.memories())].reverse()) {
      const key = typeof m.metadata?.key === 'string' ? m.metadata.key : m.id;
      if (!seen.has(key)) {
        seen.add(key);
        current.add(m.id);
      }
    }
    return { ...hits, memory: hits.memory.filter((m) => current.has(m.id) || m.metadata?.app !== 'payday-planner').slice(0, 6) };
  }

  /**
   * One turn: remember what was said, re-plan the month, and record why.
   * `facts` skips the model (the offline demo and tests pass them in).
   */
  async tell(session: Session, said: string, given?: (FactValue | { fact: FactValue; said: string })[]): Promise<TurnResult> {
    const recalled = await this.recall(session, said);
    let rejected = 0;
    let quoted: { fact: FactValue; said: string }[];
    if (given) {
      quoted = given.map((g) => ('fact' in g ? g : { fact: g, said }));
    } else {
      const out = await this.extract(session, said);
      rejected = out.rejected;
      quoted = out.facts.map((fact) => ({ fact, said }));
    }
    const facts = quoted.map((q) => q.fact);
    const stored = await this.rememberQuoted(session, quoted);
    const { plan, artifact } = await this.planMonth(session, said);
    return { recalled, facts, rejected, stored, plan, reply: summarise(plan, stored), artifact };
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

  /** Each specialist writes the facts it owns, then shares them. */
  remember(session: Session, facts: FactValue[], said: string): Promise<Stored[]> {
    return this.rememberQuoted(session, facts.map((fact) => ({ fact, said })));
  }

  private async rememberQuoted(session: Session, quoted: { fact: FactValue; said: string }[]): Promise<Stored[]> {
    const stored: Stored[] = [];
    for (const { fact, said } of quoted) {
      const agent = ownerOf(fact);
      const { text, metadata } = factMemory(fact, said);
      const memoryId = await this.store.addMemory({
        text,
        agentId: agent,
        conversationId: session.conversationId,
        metadata: { ...metadata, at: this.stamp(), session: session.number },
      });
      await this.store.promote({ memoryIds: [memoryId], agentId: agent, conversationId: session.conversationId });
      stored.push({ agent, memoryId, text, fact });
    }
    return stored;
  }

  /** Every fact the team shares, oldest first. */
  async memories(): Promise<Memory[]> {
    const all = await this.store.allMemories({ agentId: 'coordinator' });
    const at = (m: Memory) => Number(m.metadata?.at ?? 0);
    return all.filter((m) => m.metadata?.app === 'payday-planner').sort((a, b) => at(a) - at(b));
  }

  async profile(): Promise<Profile> {
    return buildProfile(this.household, await this.memories());
  }

  /** The coordinator funds the month, stores the plan, and records a trace of every decision. */
  async planMonth(session: Session, input: string): Promise<{ plan: Plan; artifact: string }> {
    const profile = await this.profile();
    const plan = makePlan(profile, session.month);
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
      reasoning: plan.lines.map((l) => `${l.name}: ${l.why} [memories: ${l.sources.join(', ') || 'default'}]`).join('\n'),
      metadata: { app: 'payday-planner', month: plan.month, cashIn: plan.cashIn, shortfall: plan.shortfall, artifact },
    });
    await this.privateNotes(session, profile, plan);
    return { plan, artifact };
  }

  /** Working notes each specialist keeps to itself (not promoted): what it proposed and why. */
  private async privateNotes(session: Session, profile: Profile, plan: Plan): Promise<void> {
    const target = extraDebtTarget(profile);
    const notes: [AgentId, string][] = [];
    if (target) notes.push(['debt-agent', `${plan.month}: ${target.lender} at ${target.monthlyRatePct}% a month is the loan to pay down first.`]);
    const behind = plan.lines.filter((l) => l.area === 'savings' && l.amount < l.wanted);
    if (behind.length) notes.push(['savings-agent', `${plan.month}: behind on ${behind.map((l) => `${l.name} (${naira(l.wanted - l.amount)} short)`).join(', ')}.`]);
    for (const [agentId, text] of notes) {
      await this.store.addMemory({ text, agentId, conversationId: session.conversationId, metadata: { app: 'payday-planner-note', month: plan.month, at: this.stamp() } });
    }
  }

  /** Why a line is in the plan: the agent that proposed it and the memories behind it. */
  async explain(plan: Plan, lineName: string): Promise<Explanation | null> {
    const line = plan.lines.find((l) => l.name.toLowerCase() === lineName.toLowerCase()) ?? plan.lines.find((l) => l.name.toLowerCase().includes(lineName.toLowerCase()));
    if (!line) return null;
    const byId = new Map((await this.memories()).map((m) => [m.id, m.text]));
    return {
      line,
      agent: AGENTS[line.agent],
      because: line.sources.map((id) => ({ memoryId: id, text: byId.get(id) ?? '(memory not found)' })),
    };
  }

  /**
   * End of the month: write what was actually paid into savings and loans back to memory,
   * so the next session's plan starts from the new balances.
   */
  async closeMonth(session: Session, plan: Plan): Promise<Stored[]> {
    const profile = await this.profile();
    const facts: FactValue[] = [];
    for (const g of profile.goals) {
      const paid = plan.lines.find((l) => l.area === 'savings' && l.name === g.name)?.amount ?? 0;
      if (paid > 0) facts.push({ kind: 'goal', value: { name: g.name, target: g.target, saved: g.saved + paid, by: g.by, priority: g.priority } });
    }
    for (const d of profile.debts) {
      const paid = plan.lines.filter((l) => l.area === 'debt' && l.name.startsWith(d.lender)).reduce((s, l) => s + l.amount, 0);
      if (paid > 0) {
        const interest = Math.round((d.balance * d.monthlyRatePct) / 100);
        const balance = Math.max(0, d.balance + interest - paid);
        facts.push({ kind: 'debt', value: { ...stripSource(d), balance } });
      }
    }
    return this.remember(session, facts, `${plan.month} closed: payments made as planned`);
  }

  /** A what-if: the plan if these facts were true, without remembering them. */
  async whatIf(month: string, facts: FactValue[]) {
    const memories = await this.memories();
    const extra = facts.map((fact, i) => {
      const { text, metadata } = factMemory(fact, 'what-if');
      return { id: `what-if-${i}`, text, agentId: ownerOf(fact), shared: true, metadata } satisfies Memory;
    });
    const before = makePlan(buildProfile(this.household, memories), month);
    const after = makePlan(buildProfile(this.household, [...memories, ...extra]), month);
    return { before, after, changes: compare(before, after) };
  }

  private stamp(): number {
    return Date.now() * 1000 + (this.seq++ % 1000);
  }
}

function stripSource<T extends { source: string }>(x: T): Omit<T, 'source'> {
  const { source: _s, ...rest } = x;
  return rest;
}

/** The reply in plain words. Every number here comes from the plan. */
export function summarise(plan: Plan, stored: Stored[]): string {
  const lines: string[] = [];
  if (stored.length) lines.push(`Noted: ${stored.map((s) => describe(s.fact)).join('; ')}.`);
  lines.push(`For ${plan.month}: ${naira(plan.cashIn)} coming in.`);
  for (const l of plan.lines.filter((x) => x.amount > 0)) {
    lines.push(`- ${l.date.slice(8)}: ${l.name}, ${naira(l.amount)}${l.amount < l.wanted ? ` of ${naira(l.wanted)}` : ''}`);
  }
  if (plan.leftover > 0) lines.push(`${naira(plan.leftover)} is left unplanned.`);
  lines.push(...plan.notes);
  return lines.join('\n');
}
