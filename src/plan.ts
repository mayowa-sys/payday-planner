// The monthly plan, worked out in plain code.
//
// Facts say what must be paid; the specialists' notes say what to do with the rest: how much
// to hold for next month's bills, what goes to the costliest loan, what each goal gets. The
// coordinator funds them in priority order, then checks that no bill is paid before the money
// for it has arrived. Models never produce a number in the plan: they turn words into facts,
// and every line names the memories it rests on.

import { dateIn, dayAndMonth, lastDay, listed, monthAndYear, monthName, monthsBetween, nextMonth, ordinal } from './dates.js';
import { type Note, noteOf, type Split } from './notes.js';
import { type Bill, type Naira, naira, type Profile } from './profile.js';

export type Area = 'bills' | 'debt' | 'savings' | 'buffer' | 'hold';
export type AgentId = 'bills-agent' | 'debt-agent' | 'savings-agent' | 'coordinator';

/** Funded in this order. A goal due by the start of next month is as good as a bill, so it outranks the buffer. */
const ORDER = ['essentialBill', 'minimum', 'hold', 'dueGoal', 'buffer', 'mustGoal', 'extraDebt', 'wantGoal', 'optionalBill'] as const;
export type Kind = (typeof ORDER)[number];

export interface PlanLine {
  area: Area;
  agent: AgentId;
  kind: Kind;
  name: string;
  /** What this would need in full. */
  wanted: Naira;
  /** What the coordinator could fund. */
  amount: Naira;
  /** YYYY-MM-DD the money moves. */
  date: string;
  /** Its usual date, when the plan had to move it. */
  movedFrom?: string;
  why: string;
  /** Memory ids this line rests on: facts and the specialists' notes. */
  sources: string[];
}

export interface Plan {
  month: string;
  /** In the account when the month began: what last month kept back, what the family said, or `assumed`. */
  opening: Naira;
  /** Set when nobody has said what was there: the plan counts on exactly what falls due before the first pay, by `date`. */
  assumed?: { amount: Naira; date: string };
  cashIn: Naira;
  /** How the income figure was reached, with sources. */
  income: { who: string; counted: Naira; amount: Naira; day: number; source: string; note?: string }[];
  lines: PlanLine[];
  /** Essential bills and minimum repayments the income could not cover. */
  shortfall: Naira;
  /** The account's lowest point. Left out when nothing is known about what the month began with. */
  low?: { amount: Naira; date: string };
  /** The first day the account would run out, how far, and the pay that ends it. */
  short?: { amount: Naira; date: string; until?: string };
  leftover: Naira;
  /** Things the family has to do for the plan to work. */
  todo: string[];
  notes: string[];
}

/** Share of variable income the plan relies on. The rest is a bonus when it lands. */
export const VARIABLE_INCOME_SHARE = 0.6;
/** Monthly rate above which extra cash goes to the loan before "want" goals. */
export const EXPENSIVE_DEBT_PCT = 3;
const BUFFER = 'Cash buffer until payday';

export const roundUp = (n: number, step = 500) => Math.ceil(n / step) * step;

// --- What must be paid, and when ---------------------------------------------

export interface Commitment {
  name: string;
  /** The bill or lender this is (part of) a payment to. */
  of: string;
  kind: 'essentialBill' | 'minimum';
  day: number;
  amount: Naira;
  movable: boolean;
  source: string;
}

const isDue = (b: Bill, month: string) => b.months.length === 0 || b.months.includes(Number(month.slice(5, 7)));

/** Essential bills and loan minimums in a month. `trial` splits one bill, to see what that would do. */
export function commitments(profile: Profile, month: string, trial?: { bill: string; days: number[] }): Commitment[] {
  const bills = profile.bills.filter((b) => b.essential && isDue(b, month)).flatMap((b) => {
    const days = trial?.bill === b.name ? trial.days : b.split?.month === month ? b.split.days : [b.day];
    const part = Math.floor(b.amount / days.length);
    return days.map((day, i) => ({
      name: days.length > 1 ? `${b.name} (${i + 1} of ${days.length})` : b.name,
      of: b.name,
      kind: 'essentialBill' as const,
      day: Math.min(day, lastDay(month)),
      amount: i === days.length - 1 ? b.amount - part * (days.length - 1) : part,
      movable: b.movable === true && days.length === 1,
      source: b.source,
    }));
  });
  const minimums = profile.debts.map((d) => ({ name: `${d.lender} minimum`, of: d.lender, kind: 'minimum' as const, day: Math.min(d.day, lastDay(month)), amount: Math.min(d.minPayment, d.balance), movable: false, source: d.source }));
  return [...bills, ...minimums];
}

/** The same household a month on: loans have gained interest and had their minimum paid. */
export function monthOn(profile: Profile): Profile {
  return {
    ...profile,
    debts: profile.debts
      .map((d) => ({ ...d, balance: Math.max(0, d.balance + interestOn(d) - Math.min(d.minPayment, d.balance)) }))
      .filter((d) => d.balance > 0),
  };
}

export const interestOn = (d: { balance: Naira; monthlyRatePct: number }): Naira => Math.round((d.balance * d.monthlyRatePct) / 100);

type Dated = { day: number; amount: Naira };

/** What the plan counts on from each earner, and the day it lands. */
export function pay(profile: Profile, month: string): (Dated & { who: string })[] {
  return profile.incomes
    .map((i) => ({ who: i.who, day: Math.min(i.day, lastDay(month)), amount: i.kind === 'fixed' ? i.amount : Math.floor(i.amount * VARIABLE_INCOME_SHARE) }))
    .filter((i) => i.amount > 0)
    .sort((a, b) => a.day - b.day);
}

/** The account's lowest point from `from` on. Pay that lands on a day counts before what is paid that day. */
export function lowest(opening: Naira, income: Dated[], out: Dated[], from = 1, to = 31): { amount: Naira; day: number } {
  let balance = opening;
  let low = { amount: Infinity, day: from };
  for (let day = 1; day <= to; day++) {
    for (const i of income) if (i.day === day) balance += i.amount;
    for (const o of out) if (o.day === day) balance -= o.amount;
    if (day >= from && balance < low.amount) low = { amount: balance, day };
  }
  return low;
}

/** How much must already be in the account when a month begins for each payment to be made on its day. */
export function neededBeforePay(profile: Profile, month: string, trial?: { bill: string; days: number[] }) {
  const income = pay(profile, month);
  const all = commitments(profile, month, trial);
  // A bill whose day can move is allowed to wait for the next pay.
  const waiting = all.map((c) => ({ ...c, day: c.movable ? (income.find((i) => i.day >= c.day)?.day ?? c.day) : c.day }));
  const need = (out: Dated[]) => {
    const low = lowest(0, income, out);
    return low.amount < 0 ? { amount: -low.amount, day: low.day } : { amount: 0, day: 0 };
  };
  const [dated, moved] = [need(all), need(waiting)];
  const late = all.filter((c, i) => waiting[i]!.day !== c.day);
  return { ...moved, onTime: dated.amount, late: dated.amount > moved.amount ? late : [] };
}

export interface Budget {
  opening: Naira;
  /** The family, or the month before, says what it was. */
  known: boolean;
  /** The opening balance is a guess: what is due by `day`, before the first pay. */
  assumed?: { amount: Naira; day: number };
  cashIn: Naira;
  buffer: Naira;
  /** Left after essential bills and loan minimums. */
  left: Naira;
}

/**
 * Bills due before the first pay can only come out of money already in the account. When nobody
 * has said what is there, the plan counts on exactly that much, and asks the family to check.
 * A bill whose day can move is left out: it can wait for the pay.
 */
function assumedCash(profile: Profile, month: string): Budget['assumed'] {
  const first = pay(profile, month)[0];
  const early = first ? commitments(profile, month).filter((c) => !c.movable && c.day < first.day) : [];
  return early.length ? { amount: early.reduce((s, c) => s + c.amount, 0), day: Math.max(...early.map((c) => c.day)) } : undefined;
}

export function budget(profile: Profile, month: string): Budget {
  const stated = profile.cash && profile.cash.month <= month ? profile.cash : undefined;
  const assumed = stated ? undefined : assumedCash(profile, month);
  const opening = (stated ?? assumed)?.amount ?? 0;
  const cashIn = pay(profile, month).reduce((s, i) => s + i.amount, 0);
  const committed = commitments(profile, month).reduce((s, c) => s + c.amount, 0);
  return { opening, known: stated !== undefined, ...(assumed && { assumed }), cashIn, buffer: profile.preferences.minBuffer, left: Math.max(0, opening + cashIn - committed) };
}

// --- Where the rest could go --------------------------------------------------

/** Where spare cash should go to cut interest fastest: the costliest loan, unless the household put one first. */
export function extraDebtTarget(profile: Profile): Profile['debts'][number] | null {
  const chosen = profile.debts.find((d) => profile.preferences.putFirst.some((p) => p.toLowerCase() === d.lender.toLowerCase()));
  const costliest = [...profile.debts].sort((a, b) => b.monthlyRatePct - a.monthlyRatePct)[0];
  const target = chosen ?? costliest;
  return target && target.monthlyRatePct >= EXPENSIVE_DEBT_PCT ? target : null;
}

export interface Ask {
  goal: Profile['goals'][number];
  kind: 'dueGoal' | 'mustGoal' | 'wantGoal';
  /** Still to save, and this month's even share of it. */
  left: Naira;
  share: Naira;
  /** Months left to save in, counting this one. */
  months: number;
}

/** What each goal needs this month, in the order they are funded. */
export function goalShares(profile: Profile, month: string): Ask[] {
  const first = (name: string) => (profile.preferences.putFirst.some((p) => name.toLowerCase().startsWith(p.toLowerCase())) ? 0 : 1);
  return profile.goals
    .map((goal) => {
      const left = goal.target - goal.saved;
      // Due in month `by`: that month's pay may land too late, so save over the months before it.
      const months = Math.max(1, monthsBetween(month, goal.by));
      const kind = goal.priority !== 'must' ? ('wantGoal' as const) : monthsBetween(month, goal.by) <= 1 ? ('dueGoal' as const) : ('mustGoal' as const);
      return { goal, kind, left, share: Math.min(left, roundUp(left / months)), months };
    })
    .filter((a) => a.left > 0)
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || first(a.goal.name) - first(b.goal.name));
}

// --- The coordinator -----------------------------------------------------------

export function makePlan(profile: Profile, month: string, team: Note[] = []): Plan {
  const { opening, known, assumed, cashIn, buffer } = budget(profile, month);
  const next = nextMonth(month);
  const paydays = pay(profile, month);
  const lastPay = Math.max(...paydays.map((i) => i.day), 1);
  const income = profile.incomes.map((i) => {
    const counted = i.kind === 'fixed' ? i.amount : Math.floor(i.amount * VARIABLE_INCOME_SHARE);
    return { who: i.who, amount: i.amount, counted, day: i.day, source: i.source, note: i.kind === 'variable' && i.amount > 0 ? `only ${Math.round(VARIABLE_INCOME_SHARE * 100)}% counted: it varies` : undefined };
  });

  const { placed, moved, unmoved } = place(opening, paydays, commitments(profile, month), buffer);

  const lines: PlanLine[] = placed.map((c) => ({
    area: c.kind === 'minimum' ? 'debt' : 'bills',
    agent: c.kind === 'minimum' ? 'debt-agent' : 'bills-agent',
    kind: c.kind,
    name: c.name,
    wanted: c.amount,
    amount: 0,
    date: dateIn(month, c.day),
    ...(c.from !== undefined && { movedFrom: dateIn(month, c.from) }),
    why:
      c.kind === 'minimum' ? `Missing the ${c.of} minimum adds fees and hurts the credit record`
      : c.from !== undefined ? `${c.name} is essential. It moves from the ${ordinal(c.from)} to the ${ordinal(c.day)}, because the money for it isn't there until then`
      : c.name !== c.of ? `${c.of} is essential, and the family agreed to pay it in parts. This part is due on the ${ordinal(c.day)}`
      : `${c.name} is essential${paydays.length && c.day < paydays[0]!.day ? `; it's due on the ${ordinal(c.day)}, before the first payday, so it's paid from what was in the account when the month began` : ''}`,
    sources: [c.source],
  }));

  const hold = noteOf(team, 'hold');
  if (hold && hold.data.amount > 0) {
    lines.push({ area: 'hold', agent: 'bills-agent', kind: 'hold', name: `Held for ${monthName(next)}'s bills`, wanted: hold.data.amount, amount: 0, date: dateIn(month, lastPay), why: `The bills agent's note asks for this: ${monthName(next)} has ${naira(hold.data.amount)} due before its pay`, sources: [hold.id] });
  }
  lines.push({ area: 'buffer', agent: 'coordinator', kind: 'buffer', name: BUFFER, wanted: buffer, amount: 0, date: dateIn(month, paydays[0]?.day ?? 28), why: `Keep ${naira(buffer)} untouched for surprises until the next payday. It's kept from month to month, not set aside again each time`, sources: profile.preferences.sources });

  const extra = noteOf(team, 'extra');
  const target = extra?.data.lender ? profile.debts.find((d) => d.lender === extra.data.lender) : undefined;
  if (extra && target) {
    lines.push({ area: 'debt', agent: 'debt-agent', kind: 'extraDebt', name: `${target.lender} extra repayment`, wanted: target.balance - Math.min(target.minPayment, target.balance), amount: 0, date: dateIn(month, lastPay), why: extra.data.cut > 0 ? `After reading the bills agent's note, the debt agent asked for ${extra.data.amount ? `only ${naira(extra.data.amount)}` : 'nothing'}` : `The debt agent asked for ${naira(extra.data.amount)}: ${target.lender} is the first loan to pay down`, sources: [target.source, extra.id] });
  }
  const goals = noteOf(team, 'goals');
  const asks = goalShares(profile, month);
  for (const { goal, kind, left, share, months } of asks) {
    const why = kind === 'dueGoal' ? `${goal.name} is due in ${monthAndYear(goal.by)} and still needs ${naira(left)}` : `${naira(left)} still needed by ${monthAndYear(goal.by)}: ${months} monthly top-up${months > 1 ? 's' : ''}`;
    lines.push({ area: 'savings', agent: 'savings-agent', kind, name: goal.name, wanted: share, amount: 0, date: dateIn(month, lastPay), why, sources: [goal.source, ...(goals ? [goals.id] : [])] });
  }
  for (const b of profile.bills.filter((x) => !x.essential && isDue(x, month))) {
    lines.push({ area: 'bills', agent: 'bills-agent', kind: 'optionalBill', name: b.name, wanted: b.amount, amount: 0, date: dateIn(month, b.day), why: `${b.name} is optional and goes after savings`, sources: [b.source] });
  }

  // Fund in order. Loans and goals get what their specialist asked for after reading the notes.
  lines.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const asked = (l: PlanLine) => (l.kind === 'extraDebt' ? extra!.data.amount : l.area === 'savings' ? (goals?.data.asks.find((a) => a.goal === l.name)?.amount ?? l.wanted) : l.wanted);
  const out = (list: PlanLine[]) => list.filter((l) => l.area !== 'buffer' && l.area !== 'hold').map((l) => ({ day: Number(l.date.slice(8)), amount: l.amount }));
  let remaining = opening + cashIn;
  let shortfall = 0;
  for (const line of lines) {
    line.amount = Math.min(asked(line), Math.max(0, remaining));
    if (line.kind === 'optionalBill' && lowest(opening, paydays, out(lines)).amount < 0) line.amount = 0; // its day comes before the money does
    remaining -= line.amount;
    if (line.kind === 'essentialBill' || line.kind === 'minimum') shortfall += line.wanted - line.amount;
  }

  const low = lowest(opening, paydays, out(lines));
  const back = low.amount < 0 ? paydays.find((p) => p.day > low.day && lowest(opening, paydays, out(lines), p.day).amount >= 0) : undefined;
  const short = low.amount < 0 ? { amount: -low.amount, date: dateIn(month, low.day), ...(back && { until: dateIn(month, back.day) }) } : undefined;

  // --- What to tell the family ---
  const todo: string[] = [];
  const notes: string[] = [];
  const amountOf = (kind: Kind) => lines.find((l) => l.kind === kind)?.amount ?? 0;
  if (assumed) {
    const until = ordinal(paydays[0]!.day);
    notes.push(`${naira(assumed.amount)} is due by ${dayAndMonth(month, assumed.day)}, before the first pay on the ${until}. Nobody has said what was in the account, so the plan assumes exactly ${naira(assumed.amount)} was there. ` +
      `Please check${buffer > 0 ? `: that would leave ₦0 until the ${until}, below the ${naira(buffer)} you want to keep` : ''}.`);
  }
  if (shortfall > 0) notes.push(`Short by ${naira(shortfall)} on essentials and minimum repayments this month.`);
  if (short) notes.push(`On ${dayAndMonth(month, low.day)} the account would be ${naira(short.amount)} short${back ? `, until ${back.who}'s pay lands on the ${ordinal(back.day)}` : ''}.`);
  if (short && hold?.data.now) todo.push(`Ask to pay ${offer(hold.data.now)} That would keep the account above zero this month.`);
  if (hold?.data.split) {
    const { split, whole } = hold.data;
    todo.push(`Ask now to pay ${monthName(next)}'s ${offer(split)} Paid whole, the account would be ${whole!.left < 0 ? `${naira(-whole!.left)} short` : `down to ${naira(whole!.left)}`} on ${dayAndMonth(next, whole!.day)}, even with everything left from ${monthName(month)} held back.${whole!.left < 0 ? '' : ` ${rule(profile.preferences)}`}`);
  } else if (hold && amountOf('hold') < hold.data.amount) {
    notes.push(`Even with everything left held back, the account would be ${naira(hold.data.amount - amountOf('hold'))} short on ${dayAndMonth(next, hold.data.day)}.`);
  }
  if (moved.length) {
    const from = moved[0]!.from!;
    const landing = paydays.find((p) => p.day === moved[0]!.day);
    notes.push(`${listed(moved.map((c) => c.name))} ${moved.length > 1 ? 'move' : 'moves'} from ${from} to ${dayAndMonth(month, moved[0]!.day)}, when ${landing ? `${landing.who}'s pay` : 'the money'} lands. ` +
      `With every bill on its usual day, the account would be ${unmoved.amount < 0 ? `${naira(-unmoved.amount)} short` : `down to ${naira(unmoved.amount)}`} on ${dayAndMonth(month, unmoved.day)}.`);
  }
  if (hold?.data.late) {
    const { names, more, day, payday } = hold.data.late;
    notes.push(`${monthName(next)}'s ${listed(names)} ${names.length > 1 ? 'are' : 'is'} usually paid on the ${ordinal(day)}, before pay on the ${ordinal(payday)}. The hold doesn't cover ${names.length > 1 ? 'them' : 'it'}: that would take ${naira(more)} more.`);
  }
  if (amountOf('buffer') < buffer) notes.push(`The cash buffer gets ${naira(amountOf('buffer'))} of the ${naira(buffer)} you asked to keep until payday${hold && hold.data.amount > 0 && amountOf('hold') === hold.data.amount ? `, so the account would be down to ${naira(amountOf('buffer'))} on ${dayAndMonth(next, hold.data.day)}` : ''}.`);
  let gap = 0;
  for (const { goal, kind, left, share, months } of asks.filter((a) => a.kind !== 'wantGoal')) {
    const got = lines.find((l) => l.area === 'savings' && l.name === goal.name)!.amount;
    if (got >= share) continue;
    gap += share - got;
    const then = months - 1;
    notes.push(kind === 'dueGoal' || then < 1
      ? `${goal.name} is ${naira(left - got)} short for ${monthAndYear(goal.by)}.`
      : `${goal.name} gets ${naira(got)} this month. To be ready by ${monthAndYear(goal.by)} it then needs ${naira(Math.min(left - got, roundUp((left - got) / then)))}${then > 1 ? ' a month' : ` in ${monthName(next)}`}.`);
  }
  if (gap > 0) notes.push(levers(lines, income, gap));
  for (const i of income) if (i.note) notes.push(`${i.who}'s income varies, so the plan counts ${naira(i.counted)} of ${naira(i.amount)}.`);

  // Keep a line of nothing when it matters: a must-have, the buffer, or a payment held back on purpose.
  const shown = lines.filter((l) => l.amount > 0 || (l.kind === 'extraDebt' && extra!.data.cut > 0) || !['extraDebt', 'wantGoal', 'optionalBill'].includes(l.kind));
  return { month, opening, ...(assumed && { assumed: { amount: assumed.amount, date: dateIn(month, assumed.day) } }), cashIn, income, lines: shown, shortfall, ...((known || assumed) && { low: { amount: low.amount, date: dateIn(month, low.day) } }), ...(short && { short }), leftover: Math.max(0, remaining), todo, notes };
}

/**
 * Gives each payment its day. One the household said can move waits for the next pay when
 * the money isn't there on its usual day; every other payment stays where it is.
 */
function place(start: Naira, paydays: Dated[], all: Commitment[], floor: Naira) {
  const placed: (Commitment & { from?: number })[] = all.filter((c) => !c.movable);
  for (const c of all.filter((x) => x.movable).sort((a, b) => a.day - b.day)) {
    const days = [c.day, ...paydays.map((p) => p.day).filter((d) => d > c.day)];
    const leaves = (day: number, least: Naira) => lowest(start, paydays, [...placed, { ...c, day }], day).amount >= least;
    const day = days.find((d) => leaves(d, floor)) ?? days.find((d) => leaves(d, 0)) ?? c.day;
    placed.push(day === c.day ? c : { ...c, day, from: c.day });
  }
  const order = new Map(all.map((c, i) => [c.name, i]));
  placed.sort((a, b) => order.get(a.name)! - order.get(b.name)!);
  const moved = placed.filter((c) => c.from !== undefined);
  return { placed, moved, unmoved: lowest(start, paydays, all, Math.min(...moved.map((c) => c.from!), 31)) };
}

/** The family's own rule about the buffer, in their words when they are short enough to quote. */
function rule(p: Profile['preferences']): string {
  if (p.bufferRule && p.bufferRule.length <= 100) return `Your rule: “${p.bufferRule.replace(/\.$/, '')}.”`;
  return `${p.sources.length ? 'You asked to keep' : 'The plan keeps'} at least ${naira(p.minBuffer)} until payday.`;
}

const offer = (s: Split) => `${s.bill} in ${s.days.length} equal parts, on the ${listed(s.days.map(ordinal))}.${s.condition ? ` ${s.source.replace(/\s*\([^)]*\)$/, '')} says this is accepted if ${s.condition}.` : ''}`;

/** Ways to close a must-have gap, largest first, each with its amount. */
function levers(lines: PlanLine[], income: Plan['income'], gap: Naira): string {
  const options: { amount: Naira; text: string }[] = [];
  for (const i of income) {
    const uncounted = i.amount - i.counted;
    if (uncounted > 0) options.push({ amount: uncounted, text: `the ${naira(uncounted)} of ${i.who}'s income the plan doesn't count, if it lands` });
  }
  for (const l of lines) {
    if (l.amount <= 0) continue;
    if (l.kind === 'wantGoal') options.push({ amount: l.amount, text: `skip this month's ${l.name} top-up (${naira(l.amount)})` });
    if (l.kind === 'extraDebt') options.push({ amount: l.amount, text: `hold back the ${l.name} (${naira(l.amount)})` });
    if (l.kind === 'optionalBill') options.push({ amount: l.amount, text: `pause ${l.name} (${naira(l.amount)})` });
  }
  options.sort((a, b) => b.amount - a.amount);
  const covered = options.reduce((s, o) => s + o.amount, 0);
  if (!options.length) return `To close the ${naira(gap)} gap, nothing in the plan can move: talk to the landlord or school about splitting the payment.`;
  return `To close the ${naira(gap)} gap: ${options.map((o) => o.text).join('; ')}.` + (covered < gap ? ` Even ${options.length > 1 ? 'all of these leave' : 'that leaves'} ${naira(gap - covered)}.` : '');
}

/** A what-if: the same plan with one change, and what moved. */
export function compare(before: Plan, after: Plan): { name: string; before: Naira; after: Naira }[] {
  const names = new Set([...before.lines, ...after.lines].map((l) => l.name));
  const get = (p: Plan, n: string) => p.lines.find((l) => l.name === n)?.amount ?? 0;
  return [...names]
    .map((name) => ({ name, before: get(before, name), after: get(after, name) }))
    .filter((d) => d.before !== d.after)
    .concat(before.opening !== after.opening ? [{ name: 'In the account at the start', before: before.opening, after: after.opening }] : [])
    .concat(before.cashIn !== after.cashIn ? [{ name: 'Counted income', before: before.cashIn, after: after.cashIn }] : [])
    .concat(before.leftover !== after.leftover ? [{ name: 'Left unplanned', before: before.leftover, after: after.leftover }] : []);
}
