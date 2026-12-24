// The monthly plan, worked out in plain code.
//
// Three specialists propose lines from the shared profile (bills, debts,
// savings); the coordinator funds them in priority order from the month's
// income. Models never produce a number in the plan: they extract facts and
// explain the plan, and every line names the memories it rests on.

import { type Naira, naira, ordinal, type Profile } from './profile.js';

export type Area = 'bills' | 'debt' | 'savings' | 'buffer';
export type AgentId = 'bills-agent' | 'debt-agent' | 'savings-agent' | 'coordinator';

export interface PlanLine {
  area: Area;
  agent: AgentId;
  name: string;
  /** What the specialist asked for. */
  wanted: Naira;
  /** What the coordinator could fund. */
  amount: Naira;
  /** YYYY-MM-DD the money moves. */
  date: string;
  why: string;
  /** Memory ids this line rests on. */
  sources: string[];
  priority: number;
}

export interface Plan {
  month: string;
  cashIn: Naira;
  /** How the income figure was reached, with sources. */
  income: { who: string; counted: Naira; amount: Naira; day: number; source: string; note?: string }[];
  lines: PlanLine[];
  /** Essential bills and minimum repayments the income could not cover. */
  shortfall: Naira;
  leftover: Naira;
  notes: string[];
}

/** Share of variable income the plan relies on. The rest is a bonus when it lands. */
export const VARIABLE_INCOME_SHARE = 0.6;
/** Monthly rate above which extra cash goes to the loan before "want" goals. */
export const EXPENSIVE_DEBT_PCT = 3;

const PRIORITY = { essentialBill: 1, minimum: 2, mustGoal: 3, buffer: 4, extraDebt: 5, wantGoal: 6, optionalBill: 7 } as const;

export function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm);
}

export function dateIn(month: string, day: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

const roundUp = (n: number, step = 500) => Math.ceil(n / step) * step;

// --- The specialists -------------------------------------------------------

export function billsAgent(profile: Profile, month: string): PlanLine[] {
  const monthNo = Number(month.slice(5, 7));
  const firstPay = Math.min(...profile.incomes.map((i) => i.day), 31);
  return profile.bills
    .filter((b) => b.months.length === 0 || b.months.includes(monthNo))
    .map((b) => ({
      area: 'bills' as const,
      agent: 'bills-agent' as const,
      name: b.name,
      wanted: b.amount,
      amount: 0,
      date: dateIn(month, b.day),
      why:
        (b.essential ? `${b.name} is essential` : `${b.name} is optional and goes after savings`) +
        (b.day < firstPay ? `; it's due on the ${ordinal(b.day)}, before the first payday, so set it aside from last month's pay` : ''),
      sources: [b.source],
      priority: b.essential ? PRIORITY.essentialBill : PRIORITY.optionalBill,
    }));
}

export function debtAgent(profile: Profile, month: string): PlanLine[] {
  return profile.debts.map((d) => ({
    area: 'debt' as const,
    agent: 'debt-agent' as const,
    name: `${d.lender} minimum`,
    wanted: Math.min(d.minPayment, d.balance),
    amount: 0,
    date: dateIn(month, d.day),
    why: `Missing the ${d.lender} minimum adds fees and hurts the credit record`,
    sources: [d.source],
    priority: PRIORITY.minimum,
  }));
}

/** Where spare cash should go to cut interest fastest: the costliest loan, unless the household put one first. */
export function extraDebtTarget(profile: Profile): Profile['debts'][number] | null {
  const chosen = profile.debts.find((d) => profile.preferences.putFirst.some((p) => p.toLowerCase() === d.lender.toLowerCase()));
  const costliest = [...profile.debts].sort((a, b) => b.monthlyRatePct - a.monthlyRatePct)[0];
  const target = chosen ?? costliest;
  return target && target.monthlyRatePct >= EXPENSIVE_DEBT_PCT ? target : null;
}

export function savingsAgent(profile: Profile, month: string): PlanLine[] {
  const payday = Math.max(...profile.incomes.filter((i) => i.kind === 'fixed').map((i) => i.day), 1);
  const lines: PlanLine[] = [];
  for (const g of profile.goals) {
    const left = g.target - g.saved;
    if (left <= 0) continue;
    const months = monthsBetween(month, g.by);
    const overdue = months < 0;
    // Due in month `by`: that month's pay may land too late, so save over the months before it.
    const share = overdue ? left : roundUp(left / Math.max(1, months));
    lines.push({
      area: 'savings',
      agent: 'savings-agent',
      name: g.name,
      wanted: share,
      amount: 0,
      date: dateIn(month, payday),
      why: overdue
        ? `${g.name} was due in ${g.by} and is still ${naira(left)} short`
        : `${naira(left)} still needed by ${g.by}: ${Math.max(1, months)} monthly top-up${Math.max(1, months) > 1 ? 's' : ''}`,
      sources: [g.source],
      priority: g.priority === 'must' ? PRIORITY.mustGoal : PRIORITY.wantGoal,
    });
  }
  return lines;
}

// --- The coordinator -------------------------------------------------------

export function makePlan(profile: Profile, month: string): Plan {
  const income = profile.incomes.map((i) => {
    const counted = i.kind === 'fixed' ? i.amount : Math.floor(i.amount * VARIABLE_INCOME_SHARE);
    return {
      who: i.who,
      amount: i.amount,
      counted,
      day: i.day,
      source: i.source,
      note: i.kind === 'variable' && i.amount > 0 ? `only ${Math.round(VARIABLE_INCOME_SHARE * 100)}% counted: it varies` : undefined,
    };
  });
  const cashIn = income.reduce((s, i) => s + i.counted, 0);
  const notes: string[] = [];

  const proposals: PlanLine[] = [...billsAgent(profile, month), ...debtAgent(profile, month), ...savingsAgent(profile, month)];
  const firstPay = Math.min(...profile.incomes.map((i) => i.day), 28);
  proposals.push({
    area: 'buffer',
    agent: 'coordinator',
    name: 'Cash buffer until payday',
    wanted: profile.preferences.minBuffer,
    amount: 0,
    date: dateIn(month, firstPay),
    why: `Keep ${naira(profile.preferences.minBuffer)} untouched for surprises until the next payday`,
    sources: profile.preferences.sources,
    priority: PRIORITY.buffer,
  });
  // Spare cash goes to an expensive loan before "want" goals and optional bills.
  const target = extraDebtTarget(profile);
  if (target && target.balance > target.minPayment) {
    proposals.push({
      area: 'debt',
      agent: 'debt-agent',
      name: `${target.lender} extra repayment`,
      wanted: target.balance - target.minPayment,
      amount: 0,
      date: dateIn(month, Math.max(...profile.incomes.map((i) => i.day), 1)),
      why: `${target.lender} charges ${target.monthlyRatePct}% a month, the costliest money in the house; every naira paid early saves that interest`,
      sources: [target.source],
      priority: PRIORITY.extraDebt,
    });
  }
  // Things the household asked to put first move up within their group.
  const first = profile.preferences.putFirst.map((p) => p.toLowerCase());
  const boosted = (l: PlanLine) => (first.some((f) => l.name.toLowerCase().startsWith(f)) ? -0.5 : 0);
  proposals.sort((a, b) => a.priority + boosted(a) - (b.priority + boosted(b)) || a.date.localeCompare(b.date));

  let remaining = cashIn;
  let shortfall = 0;
  for (const line of proposals) {
    const fund = Math.min(line.wanted, Math.max(0, remaining));
    line.amount = fund;
    remaining -= fund;
    if (fund < line.wanted && line.priority <= PRIORITY.minimum) shortfall += line.wanted - fund;
  }

  if (shortfall > 0) notes.push(`Short by ${naira(shortfall)} on essentials and minimum repayments this month.`);
  for (const l of proposals) {
    if (l.area === 'savings' && l.amount < l.wanted && l.priority === PRIORITY.mustGoal) {
      notes.push(`${l.name} gets ${naira(l.amount)} of the ${naira(l.wanted)} it needs; it falls behind unless something changes.`);
    }
  }
  const buffer = proposals.find((l) => l.area === 'buffer');
  if (buffer && buffer.amount < buffer.wanted) notes.push(`The cash buffer gets ${naira(buffer.amount)} of the ${naira(buffer.wanted)} you asked to keep until payday.`);
  const gap = proposals.filter((l) => l.priority === PRIORITY.mustGoal).reduce((sum, l) => sum + (l.wanted - l.amount), 0);
  if (gap > 0) notes.push(...levers(proposals, income, gap));
  for (const i of income) if (i.note) notes.push(`${i.who}'s income varies, so the plan counts ${naira(i.counted)} of ${naira(i.amount)}.`);

  return { month, cashIn, income, lines: proposals.filter((l) => l.amount > 0 || l.area === 'buffer' || l.priority <= PRIORITY.mustGoal), shortfall, leftover: Math.max(0, remaining), notes };
}

/** Ways to close a must-have gap, largest first, each with its amount. */
function levers(lines: PlanLine[], income: Plan['income'], gap: Naira): string[] {
  const options: { amount: Naira; text: string }[] = [];
  for (const i of income) {
    const uncounted = i.amount - i.counted;
    if (uncounted > 0) options.push({ amount: uncounted, text: `the ${naira(uncounted)} of ${i.who}'s income the plan doesn't count, if it lands` });
  }
  for (const l of lines) {
    if (l.amount <= 0) continue;
    if (l.priority === PRIORITY.wantGoal) options.push({ amount: l.amount, text: `skip this month's ${l.name} top-up (${naira(l.amount)})` });
    if (l.priority === PRIORITY.extraDebt) options.push({ amount: l.amount, text: `hold back the ${l.name} (${naira(l.amount)})` });
    if (l.priority === PRIORITY.optionalBill) options.push({ amount: l.amount, text: `pause ${l.name} (${naira(l.amount)})` });
  }
  options.sort((a, b) => b.amount - a.amount);
  const covered = options.reduce((s, o) => s + o.amount, 0);
  if (!options.length) return [`To close the ${naira(gap)} gap, nothing in the plan can move: talk to the landlord or school about splitting the payment.`];
  return [
    `To close the ${naira(gap)} gap: ${options.map((o) => o.text).join('; ')}.` +
      (covered < gap ? ` Even ${options.length > 1 ? 'all of these leave' : 'that leaves'} ${naira(gap - covered)}.` : ''),
  ];
}

/** A what-if: the same plan with one change, and what moved. */
export function compare(before: Plan, after: Plan): { name: string; before: Naira; after: Naira }[] {
  const names = new Set([...before.lines, ...after.lines].map((l) => l.name));
  const get = (p: Plan, n: string) => p.lines.find((l) => l.name === n)?.amount ?? 0;
  return [...names]
    .map((name) => ({ name, before: get(before, name), after: get(after, name) }))
    .filter((d) => d.before !== d.after)
    .concat(before.cashIn !== after.cashIn ? [{ name: 'Counted income', before: before.cashIn, after: after.cashIn }] : [])
    .concat(before.leftover !== after.leftover ? [{ name: 'Left unplanned', before: before.leftover, after: after.leftover }] : []);
}
