// One test per small bug found in the 24 December review. Each failed on the code before its fix.
import { describe, expect, it } from 'vitest';
import { HOUSEHOLD } from '../src/household.js';
import { MemoryStore } from '../src/meko.js';
import { makePlan } from '../src/plan.js';
import { Planner, relevantSentences } from '../src/planner.js';
import type { FactValue } from '../src/profile.js';
import { STORY } from '../src/story.js';

async function start(facts: FactValue[], month = '2026-12') {
  const planner = new Planner(new MemoryStore(), HOUSEHOLD);
  const session = await planner.startSession(1, month, 'test');
  return { planner, session, ...(await planner.tell(session, 'test', facts)) };
}

const salary = (amount: number): FactValue => ({ kind: 'income', value: { who: 'Ada', amount, day: 25, kind: 'fixed' } });
const loan = (lender: string, balance: number, minPayment: number, monthlyRatePct = 2): FactValue => ({ kind: 'debt', value: { lender, balance, monthlyRatePct, minPayment, day: 5 } });

describe('wording and numbers', () => {
  it('writes days as 1st and 3rd, not 1th and 3th', async () => {
    const { plan } = await start(STORY[0]!.turns[0]!.facts.map((f) => ('fact' in f ? f.fact : f)));
    const why = plan.lines.map((l) => l.why).join('\n');
    expect(why).toContain('due on the 1st');
    expect(why).toContain('due on the 3rd');
    expect(why).not.toMatch(/1th|2th|3th/);
  });

  it('does not say an income of nothing "varies"', async () => {
    const { plan } = await start([salary(400_000), { kind: 'income', value: { who: 'Tunde', amount: 0, day: 15, kind: 'variable' } }]);
    expect(plan.notes.join('\n')).not.toContain('₦0 of ₦0');
  });

  it('always shows the cash buffer, and says so when it is not met', async () => {
    const { plan } = await start([
      salary(100_000),
      { kind: 'bill', value: { name: 'Food', amount: 90_000, day: 26, months: [], essential: true } },
      { kind: 'preferences', value: { minBuffer: 25_000 } },
    ]);
    expect(plan.lines.find((l) => l.area === 'buffer')).toMatchObject({ wanted: 25_000, amount: 10_000 });
    expect(plan.notes.join('\n')).toMatch(/buffer.*₦10,000 of the ₦25,000/i);
    const none = makePlan({ household: 'x', incomes: [], bills: [], debts: [], goals: [], events: [], preferences: { minBuffer: 25_000, putFirst: [], sources: [] } }, '2026-12');
    expect(none.lines.find((l) => l.area === 'buffer')).toMatchObject({ amount: 0 });
  });
});

describe('why?', () => {
  it('does not quote a paper that only shares a word like "household"', () => {
    const tenancy = { source: 'Tenancy agreement', text: 'Synthetic demo document for the Okafor household. Late payment: a late charge of 5% applies.' };
    expect(relevantSentences(tenancy, 'Food and household')).toEqual([]);
    expect(relevantSentences({ ...tenancy, text: `Rent: ₦1,800,000 a year. ${tenancy.text}` }, 'Rent')).toHaveLength(1);
  });
});

describe('closing a month', () => {
  it('adds interest to a loan that got no payment', async () => {
    const { planner, session, plan } = await start([loan('FairMoney', 80_000, 20_000, 10)]);
    await planner.closeMonth(session, plan);
    expect((await planner.profile()).debts[0]?.balance).toBe(88_000);
  });

  it('keeps two lenders with similar names apart', async () => {
    const { planner, session, plan } = await start([salary(35_000), loan('Carbon', 100_000, 10_000), loan('Carbon Plus', 100_000, 20_000), { kind: 'preferences', value: { minBuffer: 5_000 } }]);
    await planner.closeMonth(session, plan);
    const balance = Object.fromEntries((await planner.profile()).debts.map((d) => [d.lender, d.balance]));
    expect(balance).toEqual({ Carbon: 92_000, 'Carbon Plus': 82_000 });
  });
});

describe('a request that moves no money says so', () => {
  it('when rent was already first and the gym was never funded', async () => {
    const planner = new Planner(new MemoryStore(), HOUSEHOLD);
    let remarks: string[] = [];
    for (const s of STORY.slice(0, 2)) {
      const session = await planner.startSession(s.number, s.month, s.title);
      const r = await planner.tell(session, s.turns[0]!.said, s.turns[0]!.facts);
      remarks = r.remarks ?? [];
      if (s.number === 1) await planner.closeMonth(session, r.plan);
    }
    expect(remarks.join('\n')).toMatch(/Dropping FitHub gym frees nothing this month/);
    expect(remarks.join('\n')).toMatch(/Rent already came first/);
  });

  it('and stays quiet when the request does move money', async () => {
    const { planner, session } = await start([
      salary(200_000),
      { kind: 'bill', value: { name: 'FitHub gym', amount: 5_000, day: 10, months: [], essential: false } },
      { kind: 'goal', value: { name: 'Rent', target: 300_000, saved: 0, by: '2027-01', priority: 'want' } },
      { kind: 'goal', value: { name: 'Car', target: 100_000, saved: 0, by: '2027-01', priority: 'want' } },
    ]);
    const r = await planner.tell(session, 'Car first', [{ kind: 'preferences', value: { putFirst: ['Car'] } }]);
    expect(r.remarks).toEqual([]);
  });
});
