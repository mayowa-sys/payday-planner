// A household's financial picture, rebuilt from memories.
//
// Each fact is stored in Meko as a readable memory whose metadata holds the
// structured value. The newest memory for a key wins, so a life event (a new
// job, a baby) updates the picture without deleting history: the old memory
// stays in Meko and explains what the plan used to be.

import { listed, monthAndYear, ordinal } from './dates.js';
import type { Memory } from './meko.js';

export type Naira = number;

export interface Income {
  who: string;
  amount: Naira;
  /** Day of the month it lands. */
  day: number;
  /** Fixed salary, or variable (freelance, sales) that the plan only counts in part. */
  kind: 'fixed' | 'variable';
}

export interface Bill {
  name: string;
  amount: Naira;
  /** Day of the month it's due. */
  day: number;
  /** Months it's due (1–12); empty means every month. */
  months: number[];
  essential: boolean;
  /** The household said the day can move. The plan never moves a bill without this. */
  movable?: boolean;
  /** Equal parts agreed for one month, such as school fees in two halves. */
  split?: { month: string; days: number[] };
}

export interface Debt {
  lender: string;
  balance: Naira;
  /** Interest per month, in percent (Nigerian app loans quote monthly rates). */
  monthlyRatePct: number;
  minPayment: Naira;
  day: number;
}

export interface Goal {
  name: string;
  target: Naira;
  saved: Naira;
  /** YYYY-MM the money is needed by. */
  by: string;
  priority: 'must' | 'want';
}

export interface Preferences {
  /** Cash kept untouched until the next payday. */
  minBuffer: Naira;
  /** Lenders or goals the household asked to put first. */
  putFirst: string[];
}

/** What was in the account when a month began. */
export interface Cash {
  amount: Naira;
  /** YYYY-MM */
  month: string;
}

export type FactValue =
  | { kind: 'income'; value: Income }
  | { kind: 'bill'; value: Bill }
  | { kind: 'debt'; value: Debt }
  | { kind: 'goal'; value: Goal }
  | { kind: 'preferences'; value: Partial<Preferences> }
  | { kind: 'cash'; value: Cash }
  | { kind: 'event'; value: { what: string; month: string } }
  | { kind: 'ended'; value: { key: string } };

/** A fact with the memory it came from, so every plan line can cite it. */
export interface SourcedFact {
  key: string;
  fact: FactValue;
  memoryId: string;
  text: string;
}

export interface Profile {
  household: string;
  incomes: (Income & { source: string })[];
  bills: (Bill & { source: string })[];
  debts: (Debt & { source: string })[];
  goals: (Goal & { source: string })[];
  preferences: Preferences & { sources: string[]; /** What the family said about the buffer. */ bufferRule?: string };
  /** Unknown until the household says, or until the planner has closed a month. */
  cash?: Cash & { source: string };
  events: { what: string; month: string; source: string }[];
}

export const DEFAULT_PREFERENCES: Preferences = { minBuffer: 20_000, putFirst: [] };

/** The key that later memories replace: one per income, bill, debt, goal. */
export function factKey(fact: FactValue): string {
  switch (fact.kind) {
    case 'income':
      return `income:${slug(fact.value.who)}`;
    case 'bill':
      return `bill:${slug(fact.value.name)}`;
    case 'debt':
      return `debt:${slug(fact.value.lender)}`;
    case 'goal':
      return `goal:${slug(fact.value.name)}`;
    case 'preferences':
      return 'preferences';
    case 'cash':
      return 'cash';
    case 'event':
      return `event:${fact.value.month}:${slug(fact.value.what)}`;
    case 'ended':
      return `ended:${fact.value.key}`;
  }
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Reads a fact out of a memory's metadata, or null if it isn't one of ours. */
export function factOf(memory: Memory): SourcedFact | null {
  const meta = memory.metadata;
  if (!meta || meta.app !== 'payday-planner' || typeof meta.fact !== 'object' || meta.fact === null) return null;
  const fact = meta.fact as FactValue;
  if (!['income', 'bill', 'debt', 'goal', 'preferences', 'cash', 'event', 'ended'].includes(fact.kind)) return null;
  return { key: typeof meta.key === 'string' ? meta.key : factKey(fact), fact, memoryId: memory.id, text: memory.text };
}

/**
 * Builds the current picture. `memories` must be in the order they were written
 * (oldest first): for each key the newest wins, and an `ended` fact removes it.
 */
export function buildProfile(household: string, memories: Memory[]): Profile {
  const latest = new Map<string, SourcedFact>();
  const ended = new Set<string>();
  const events: Profile['events'] = [];
  const prefSources: string[] = [];
  let preferences: Preferences = { ...DEFAULT_PREFERENCES };
  let cash: Profile['cash'];
  let bufferRule: string | undefined;
  for (const memory of memories) {
    const sourced = factOf(memory);
    if (!sourced) continue;
    const { fact } = sourced;
    if (fact.kind === 'ended') {
      ended.add(fact.value.key);
      latest.delete(fact.value.key);
      continue;
    }
    if (fact.kind === 'event') {
      events.push({ ...fact.value, source: sourced.memoryId });
      continue;
    }
    if (fact.kind === 'cash') {
      cash = { ...fact.value, source: sourced.memoryId };
      continue;
    }
    if (fact.kind === 'preferences') {
      preferences = { ...preferences, ...fact.value };
      prefSources.push(sourced.memoryId);
      if (fact.value.minBuffer !== undefined) bufferRule = saidIn(memory);
      continue;
    }
    ended.delete(sourced.key);
    latest.set(sourced.key, sourced);
  }
  const of = <K extends 'income' | 'bill' | 'debt' | 'goal'>(kind: K) =>
    [...latest.values()]
      .filter((s) => s.fact.kind === kind)
      .map((s) => ({ ...(s.fact.value as Extract<FactValue, { kind: K }>['value']), source: s.memoryId }));
  return {
    household,
    incomes: of('income'),
    bills: of('bill'),
    debts: of('debt').filter((d) => d.balance > 0),
    goals: of('goal'),
    preferences: { ...preferences, sources: prefSources, ...(bufferRule && { bufferRule }) },
    ...(cash && { cash }),
    events,
  };
}

/** The memory text and metadata for a fact: what agents write to Meko. */
export function factMemory(fact: FactValue, said: string): { text: string; metadata: Record<string, unknown> } {
  return { text: `${describe(fact)} (${said})`, metadata: { app: 'payday-planner', key: factKey(fact), fact } };
}

/** The words a fact came from, out of its memory's text. */
export function saidIn(memory: Memory): string | undefined {
  const before = `${describe(memory.metadata!.fact as FactValue)} (`;
  return memory.text.startsWith(before) ? memory.text.slice(before.length, -1) : undefined;
}

export const naira = (n: Naira) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function describe(fact: FactValue): string {
  switch (fact.kind) {
    case 'income': {
      const v = fact.value;
      return `${v.who} earns ${naira(v.amount)} a month (${v.kind}), landing on the ${ordinal(v.day)}`;
    }
    case 'bill': {
      const v = fact.value;
      const when = v.months.length ? `in ${v.months.map((m) => MONTHS[m - 1]).join(', ')}` : 'every month';
      const parts = v.split ? `; for ${monthAndYear(v.split.month)}, agreed in ${v.split.days.length} equal parts on the ${listed(v.split.days.map(ordinal))}` : '';
      return `${v.name} costs ${naira(v.amount)}, due on the ${ordinal(v.day)} ${when}${v.essential ? '' : ' (optional)'}${v.movable ? ', though the day can move' : ''}${parts}`;
    }
    case 'debt': {
      const v = fact.value;
      return `${v.lender} loan: ${naira(v.balance)} left at ${v.monthlyRatePct}% a month, minimum ${naira(v.minPayment)} on the ${ordinal(v.day)}`;
    }
    case 'goal': {
      const v = fact.value;
      return `Goal "${v.name}": ${naira(v.target)} by ${v.by}, ${naira(v.saved)} saved so far (${v.priority})`;
    }
    case 'preferences': {
      const parts = [];
      if (fact.value.minBuffer !== undefined) parts.push(`keep at least ${naira(fact.value.minBuffer)} until payday`);
      if (fact.value.putFirst?.length) parts.push(`put ${fact.value.putFirst.join(', ')} first`);
      return `Preference: ${parts.join('; ') || 'none'}`;
    }
    case 'cash':
      return `${naira(fact.value.amount)} in the account at the start of ${monthAndYear(fact.value.month)}`;
    case 'event':
      return `Life event in ${fact.value.month}: ${fact.value.what}`;
    case 'ended':
      return `No longer applies: ${fact.value.key.replace(/^\w+:/, '').replace(/-/g, ' ')}`;
  }
}
