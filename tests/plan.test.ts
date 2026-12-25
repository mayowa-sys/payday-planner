import { describe, expect, it } from 'vitest';
import { FIRST_SESSION, HOUSEHOLD } from '../src/household.js';
import { MemoryStore, tagged, untagged } from '../src/meko.js';
import { monthsBetween } from '../src/dates.js';
import { compare } from '../src/plan.js';
import { buildProfile, factMemory, type FactValue, type Profile } from '../src/profile.js';
import { confer, scratchBoard } from '../src/team.js';

/** The team's plan, with no family papers to read. */
const planFor = async (profile: Profile, month: string) => (await confer(profile, month, async () => [], scratchBoard())).plan;

async function seeded(extra: FactValue[] = []) {
  const store = new MemoryStore();
  for (const { said, fact } of FIRST_SESSION) {
    const m = factMemory(fact, said);
    await store.addMemory({ text: m.text, agentId: 'coordinator', metadata: m.metadata });
  }
  for (const fact of extra) {
    const m = factMemory(fact, 'later session');
    await store.addMemory({ text: m.text, agentId: 'coordinator', metadata: m.metadata });
  }
  return { store, profile: buildProfile(HOUSEHOLD, await store.allMemories({ agentId: 'coordinator' })) };
}

describe('profile', () => {
  it('rebuilds the household from memories, newest fact winning', async () => {
    const { profile } = await seeded([{ kind: 'income', value: { who: 'Ada', amount: 600_000, day: 28, kind: 'fixed' } }]);
    expect(profile.incomes.find((i) => i.who === 'Ada')).toMatchObject({ amount: 600_000, day: 28 });
    expect(profile.incomes).toHaveLength(2);
    expect(profile.preferences.minBuffer).toBe(25_000);
  });

  it('drops a fact that has ended and a loan that is paid off', async () => {
    const { profile } = await seeded([
      { kind: 'ended', value: { key: 'bill:fithub-gym' } },
      { kind: 'debt', value: { lender: 'FairMoney', balance: 0, monthlyRatePct: 10, minPayment: 20_000, day: 5 } },
    ]);
    expect(profile.bills.map((b) => b.name)).not.toContain('FitHub gym');
    expect(profile.debts.map((d) => d.lender)).toEqual(['Carbon']);
  });
});

describe('plan', () => {
  it('funds essentials, minimums, rent and the buffer, then the costliest loan', async () => {
    const { profile } = await seeded();
    // November: December has no school fees, so the month ahead is an ordinary one.
    const plan = await planFor(profile, '2026-11');
    expect(plan.cashIn).toBe(450_000 + 90_000);
    const by = (n: string) => plan.lines.find((l) => l.name === n);
    // 62.5k assumed for the bills before pay + 540k in, less 222.5k essential bills and 60k minimums:
    // 320k left. December's bills before pay take 62.5k, the buffer 25k and rent 600k / 4 = 150k.
    // Of the 82.5k that leaves, 60k clears the costliest loan.
    expect(by("Held for December's bills")?.amount).toBe(62_500);
    expect(by('Rent')).toMatchObject({ wanted: 150_000, amount: 150_000 });
    expect(by('Cash buffer until payday')?.amount).toBe(25_000);
    expect(by('FairMoney extra repayment')?.amount).toBe(60_000);
    expect(by('FairMoney minimum')?.amount).toBe(20_000);
    expect(by('Carbon minimum')?.amount).toBe(40_000);
    expect(plan.shortfall).toBe(0);
    const spent = plan.lines.reduce((s, l) => s + l.amount, 0);
    expect(spent + plan.leftover).toBe(plan.opening + plan.cashIn);
    expect(by('FitHub gym')?.amount ?? 0).toBe(0);
  });

  it('cites the memory behind every line', async () => {
    const { store, profile } = await seeded();
    const ids = new Set([...store.memories.map((m) => m.id), 'what-if-hold', 'what-if-extra', 'what-if-goals']);
    for (const line of (await planFor(profile, '2026-12')).lines) {
      for (const s of line.sources) expect(ids.has(s)).toBe(true);
      if (line.area !== 'buffer') expect(line.sources.length).toBeGreaterThan(0);
    }
  });

  it('adds school fees only in term months and flags bills due before payday', async () => {
    const { profile } = await seeded();
    const jan = await planFor(profile, '2027-01');
    expect(jan.lines.find((l) => l.name === 'School fees')?.wanted).toBe(250_000);
    expect((await planFor(profile, '2027-02')).lines.find((l) => l.name === 'School fees')).toBeUndefined();
    expect(jan.lines.find((l) => l.name === 'Electricity')?.why).toMatch(/before the first payday/);
  });

  it('adapts to a life event: a new job pays more, later', async () => {
    const { profile: before } = await seeded();
    const { profile: after } = await seeded([
      { kind: 'income', value: { who: 'Ada', amount: 600_000, day: 28, kind: 'fixed' } },
      { kind: 'event', value: { what: 'Ada started a new job', month: '2027-01' } },
    ]);
    const diff = compare(await planFor(before, '2026-11'), await planFor(after, '2026-11'));
    expect(diff.length).toBeGreaterThan(0);
    const fair = (await planFor(after, '2026-11')).lines.find((l) => l.name === 'FairMoney extra repayment');
    expect(fair?.amount).toBeGreaterThan(0);
    expect(after.events).toHaveLength(1);
  });

  it('reports a shortfall instead of inventing money', async () => {
    const { profile } = await seeded([{ kind: 'income', value: { who: 'Ada', amount: 150_000, day: 25, kind: 'fixed' } }, { kind: 'cash', value: { amount: 0, month: '2027-01' } }]);
    const plan = await planFor(profile, '2027-01');
    expect(plan.shortfall).toBeGreaterThan(0);
    expect(plan.notes[0]).toMatch(/^Short by ₦/);
    expect(plan.notes.join(' ')).toMatch(/To close the ₦[\d,]+ gap/);
    expect(plan.lines.reduce((s, l) => s + l.amount, 0)).toBeLessThanOrEqual(plan.cashIn);
  });

  it('counts months to a deadline', () => {
    expect(monthsBetween('2026-12', '2027-03')).toBe(3);
  });
});

describe('stand-in follows Meko rules', () => {
  it('keeps structured data in the text tag and moves promoted memories to knowledge', async () => {
    const store = new MemoryStore();
    const id = await store.addMemory({ text: 'FairMoney charges 10% a month', agentId: 'debt-agent', metadata: { key: 'debt:fairmoney' } });
    // Any agent can read working memory; agent_id records the author.
    const seen = await store.searchMemory({ query: 'FairMoney', agentId: 'savings-agent' });
    expect(seen[0]).toMatchObject({ text: 'FairMoney charges 10% a month', agentId: 'debt-agent', metadata: { key: 'debt:fairmoney' } });
    await store.promote({ memoryIds: [id], agentId: 'debt-agent' });
    expect(await store.searchMemory({ query: 'FairMoney', agentId: 'savings-agent' })).toHaveLength(0);
    expect(await store.promotedMemories({})).toHaveLength(1);
  });

  it('round-trips tags and leaves untagged text alone', () => {
    expect(untagged(tagged('Rent ₦1.8m (said (twice))', { a: 1 }))).toEqual({ text: 'Rent ₦1.8m (said (twice))', metadata: { a: 1 } });
    expect(untagged('plain')).toEqual({ text: 'plain' });
  });
});
