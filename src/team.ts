// How the specialists plan a month together.
//
//   bills agent    reads the family's papers and next month's bills → how much to hold back
//   debt agent     reads that note → what is really free for the costliest loan
//   savings agent  reads both → what each goal can get
//   coordinator    reads all three → funds the month
//
// Each one reads the notes from the shared board (Meko) before writing its own. Code works out
// every figure, including the ones in the notes.
import { dayAndMonth, listed, monthName, nextMonth, ordinal } from './dates.js';
import type { Passage } from './meko.js';
import { type ExtraNote, type GoalsNote, type HoldNote, type Note, noteOf, type Split } from './notes.js';
import { budget, commitments, extraDebtTarget, goalShares, interestOn, lowest, makePlan, monthOn, neededBeforePay, pay, type Plan } from './plan.js';
import { naira, type Profile } from './profile.js';

export type Draft = Omit<Note, 'id'>;

export interface Board {
  read(): Promise<Note[]>;
  write(note: Draft): Promise<void>;
}

/** Looks up what the household's papers say about a bill. */
export type Papers = (billName: string) => Promise<Passage[]>;

/** The month's plan, and the notes it was made from. */
export async function confer(profile: Profile, month: string, papers: Papers, board: Board): Promise<{ plan: Plan; notes: Note[] }> {
  await board.write(await billsNote(profile, month, papers));
  await board.write(debtNote(profile, month, await board.read()));
  await board.write(savingsNote(profile, month, await board.read()));
  const notes = await board.read();
  return { plan: makePlan(profile, month, notes), notes };
}

/** A board that forgets, for "what if" questions. */
export function scratchBoard(): Board {
  const notes: Note[] = [];
  return {
    read: async () => [...notes],
    write: async (note) => void notes.push({ ...note, id: `what-if-${note.data.topic}` }),
  };
}

async function billsNote(profile: Profile, month: string, papers: Papers): Promise<Draft> {
  const next = nextMonth(month);
  const then = monthOn(profile);
  const { left, buffer, opening, known } = budget(profile, month);
  const whole = neededBeforePay(then, next);
  let need = whole;
  let split: Split | undefined;
  // Too much to hold back? See whether a paper lets one of those bills be paid in parts.
  if (whole.amount + buffer > left) {
    split = await partsThatHelp(then, next, papers, (days, bill) => neededBeforePay(then, next, { bill, days }).amount < whole.amount);
    if (split) need = neededBeforePay(then, next, split);
  }
  // The same question for this month, when a bill is due before the money for it.
  const paydays = pay(profile, month);
  const now = known && lowest(opening, paydays, commitments(profile, month)).amount < 0
    ? await partsThatHelp(profile, month, papers, (days, bill) => lowest(opening, paydays, commitments(profile, month, { bill, days })).amount >= 0)
    : undefined;

  const [m, n] = [monthName(month), monthName(next)];
  const missing = lowest(left, pay(then, next), commitments(then, next));
  const data: HoldNote = {
    topic: 'hold',
    amount: need.amount,
    day: need.day,
    forMonth: next,
    ...(split && { split, whole: { amount: whole.amount, short: Math.max(0, -missing.amount), day: missing.day } }),
    ...(need.late.length && { late: { names: need.late.map((c) => c.name), day: need.late[0]!.day, payday: pay(then, next).find((p) => p.day > need.late[0]!.day)!.day, more: need.onTime - need.amount } }),
    ...(now && { now }),
  };
  const text = need.amount === 0
    ? `Nothing in ${n} falls due before its pay, so ${m} has nothing to hold back.`
    : `Hold ${naira(need.amount)} back from ${m}: by ${dayAndMonth(next, need.day)}, that is how far ${n}'s bills run ahead of its pay.` +
      (split ? ` This counts on paying ${split.bill} in ${split.days.length} equal parts, on the ${listed(split.days.map(ordinal))}. Paid whole, ${n} would need ${naira(whole.amount)}.` : '');
  const due = commitments(then, next).filter((c) => c.day <= need.day);
  return { agent: 'bills-agent', text, data, because: [...new Set(due.map((c) => c.source))] };
}

function debtNote(profile: Profile, month: string, notes: Note[]): Draft {
  const hold = noteOf(notes, 'hold');
  const target = extraDebtTarget(profile);
  if (!target || target.balance <= target.minPayment) {
    return { agent: 'debt-agent', text: `No loan is costly enough to pay down early in ${monthName(month)}.`, data: { topic: 'extra', lender: null, amount: 0, cut: 0 }, because: [] };
  }
  const { left, buffer } = budget(profile, month);
  const goals = goalShares(profile, month).filter((a) => a.kind !== 'wantGoal').reduce((s, a) => s + a.share, 0);
  const free = (held: number) => Math.max(0, Math.min(target.balance - target.minPayment, left - held - buffer - goals));
  const held = hold?.data.amount ?? 0;
  const [amount, before] = [free(held), free(0)];
  const cut = before - amount;
  const data: ExtraNote = { topic: 'extra', lender: target.lender, amount, cut };
  const cost = `${target.lender} charges ${target.monthlyRatePct}% a month`;
  const text = cut > 0
    ? `${amount > 0 ? `Only ${naira(amount)}` : 'Nothing'} extra for ${target.lender} in ${monthName(month)}. ${naira(before)} was free for it, but the bills agent needs ${naira(held)} held for ${monthName(hold!.data.forMonth)}. Waiting costs about ${naira(interestOn({ balance: cut, monthlyRatePct: target.monthlyRatePct }))} in interest.`
    : amount > 0 ? `Send ${naira(amount)} extra to ${target.lender}. ${cost}, so it is the first loan to pay down.`
    : `Nothing is free for an extra ${target.lender} payment in ${monthName(month)}. ${cost}, so it is next in line when there is.`;
  return { agent: 'debt-agent', text, data, because: [target.source, ...(cut > 0 ? [hold!.id] : [])] };
}

function savingsNote(profile: Profile, month: string, notes: Note[]): Draft {
  const hold = noteOf(notes, 'hold');
  const extra = noteOf(notes, 'extra');
  const { left, buffer } = budget(profile, month);
  const share = (held: number, toLoan: number) => {
    let free = Math.max(0, left - held);
    let kept = false;
    const take = (n: number) => {
      const got = Math.min(n, free);
      free -= got;
      return got;
    };
    const asks = goalShares(profile, month).map((a) => {
      // Goals due now come before the buffer; the loan comes before goals that can wait.
      if (a.kind !== 'dueGoal' && !kept) (kept = true), take(buffer);
      if (a.kind === 'wantGoal' && toLoan) take(toLoan), (toLoan = 0);
      return { goal: a.goal.name, amount: take(a.share), share: a.share, source: a.goal.source };
    });
    return asks;
  };
  const held = hold?.data.amount ?? 0;
  const asks = share(held, extra?.data.amount ?? 0);
  const [unheld, unlent] = [share(0, extra?.data.amount ?? 0), share(held, 0)];
  const parts = asks.map((a, i) =>
    a.amount >= a.share ? `${a.goal} gets the ${naira(a.share)} it needs in ${monthName(month)}.`
    : a.amount < unheld[i]!.amount ? `${a.goal} gets ${naira(a.amount)} in ${monthName(month)}, not ${naira(unheld[i]!.amount)}: the bills agent's ${naira(held)} for ${monthName(hold!.data.forMonth)} comes first.`
    : a.amount < unlent[i]!.amount ? `${a.goal} gets ${naira(a.amount)} in ${monthName(month)}, not ${naira(unlent[i]!.amount)}: the debt agent's extra ${naira(extra!.data.amount)} for ${extra!.data.lender} comes first.`
    : `${a.goal} gets ${naira(a.amount)} of the ${naira(a.share)} it needs in ${monthName(month)}.`);
  const read = [...(asks.some((a, i) => a.amount < unheld[i]!.amount) ? [hold!.id] : []), ...(asks.some((a, i) => a.amount < unlent[i]!.amount) ? [extra!.id] : [])];
  const data: GoalsNote = { topic: 'goals', asks: asks.map(({ goal, amount }) => ({ goal, amount })) };
  return { agent: 'savings-agent', text: parts.join(' ') || 'No goals to save for yet.', data, because: [...asks.map((a) => a.source), ...read] };
}

/** The first bill, largest first, that a paper lets the family pay in parts and where that helps. */
async function partsThatHelp(profile: Profile, month: string, papers: Papers, helps: (days: number[], bill: string) => boolean): Promise<Split | undefined> {
  const yearly = profile.bills.filter((b) => b.essential && b.months.includes(Number(month.slice(5, 7))) && b.split?.month !== month);
  for (const bill of yearly.sort((a, b) => b.amount - a.amount)) {
    const rule = partsRule(await papers(bill.name).catch(() => []), bill.name);
    if (rule && helps(rule.days, bill.name)) return rule;
  }
  return undefined;
}

/** Words every paper of the household has, so they say nothing about which bill it is for. */
const EVERYWHERE = new Set(['and', 'the', 'for', 'household', 'family', 'loan', 'bill', 'payment', 'monthly', 'minimum', 'extra', 'fund']);

/** Whether a passage is about this bill, loan or goal: it has a telling word of the name. */
export function isAbout(passage: Passage, name: string): boolean {
  const text = new Set(`${passage.source ?? ''} ${passage.text}`.toLowerCase().match(/[a-z]+/g) ?? []);
  return (name.toLowerCase().match(/[a-z]{3,}/g) ?? []).some((w) => !EVERYWHERE.has(w) && text.has(w));
}

const PART: Record<string, number> = { half: 2, third: 3, quarter: 4 };

/**
 * Reads "two instalments (half by the 8th, half by the 22nd) if requested in writing" out of a
 * paper about this bill. Only equal parts that add up to the whole count; anything else is ignored.
 */
export function partsRule(passages: Passage[], billName: string): Split | undefined {
  for (const p of passages) {
    if (!isAbout(p, billName)) continue;
    for (const says of sentences(p.text)) {
      if (!/instal?lments?/i.test(says)) continue;
      const parts = [...says.matchAll(/\b(half|third|quarter) by the (\d{1,2})(?:st|nd|rd|th)\b/gi)];
      const size = PART[parts[0]?.[1]?.toLowerCase() ?? ''];
      const days = parts.map((x) => Number(x[2]));
      if (parts.length !== size || parts.some((x) => PART[x[1]!.toLowerCase()] !== size) || days.some((d, i) => d < 1 || d > 31 || (i > 0 && d <= days[i - 1]!))) continue;
      return { bill: billName, days, condition: /\bif ((?:requested|asked|agreed)[^.;]*)/i.exec(says)?.[1]?.trim() ?? '', source: p.source ?? 'Household document', says };
    }
  }
  return undefined;
}

/** A passage as sentences. Meko can run bullet lines together, so a capital after a full stop starts a new one. */
export function sentences(text: string): string[] {
  return text
    .replace(/([.:])(?=[A-Z₦])/g, '$1 ')
    .split(/(?<=\.)\s+(?=[A-Z₦])|\n+/)
    .map((x) => x.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean);
}
