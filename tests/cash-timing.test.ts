// The plan must not pay a bill before the money for it has arrived, and the specialists must
// really use each other's notes. Figures were worked out by hand first, in thousands of naira:
//
//   December  540 in - 282.5 bills and minimums                    = 257.5 left
//   January   needs 30 + 12.5 + 20 + 250 before pay on the 15th     = 312.5, so 55 short on the 8th
//             with halves on the 8th and 22nd: 312.5 - 90           = 222.5 to hold
//             257.5 - 222.5 = 35                                    = 25 buffer + 10 rent
//             247.5 + 540 - 532.5 - 62.5 for February - 25          = 167.5 rent
//   February  87.5 + 690 - 282.5 = 495, less 422.5 rent             = 72.5: 62.5 for March + 10 buffer
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HOUSEHOLD } from '../src/household.js';
import { type Memory, MemoryStore } from '../src/meko.js';
import { nextMonth } from '../src/dates.js';
import { monthOn, type Plan } from '../src/plan.js';
import { confer, scratchBoard } from '../src/team.js';
import { Planner, type Session } from '../src/planner.js';
import type { FactValue, Profile } from '../src/profile.js';
import { STORY } from '../src/story.js';

const paper = (filename: string) => ({ filename, content: readFileSync(new URL(`../knowledge/${filename}`, import.meta.url), 'utf8') });
const PAPERS = ['tenancy-agreement.md', 'fairmoney-loan-terms.md', 'carbon-loan-terms.md', 'school-fees-schedule.md'].map(paper);

interface Options {
  papers?: { filename: string; content: string }[];
  store?: MemoryStore;
  /** Leaves out facts of the scripted turns. */
  drop?: (f: FactValue) => boolean;
}
async function play(months: number, { papers = PAPERS, store = new MemoryStore(), drop = () => false }: Options = {}) {
  const planner = new Planner(store, HOUSEHOLD);
  await planner.loadDocuments(papers);
  const plans: Plan[] = [];
  let session!: Session;
  for (const s of STORY.slice(0, months)) {
    if (plans.length) await planner.closeMonth(session, plans.at(-1)!);
    session = await planner.startSession(s.number, s.month, s.title);
    const facts = s.turns[0]!.facts.filter((f) => !drop('fact' in f ? f.fact : f));
    plans.push((await planner.tell(session, s.turns[0]!.said, facts)).plan);
  }
  return { store, planner, session, plans };
}

const line = (plan: Plan, name: string) => plan.lines.find((l) => l.name.startsWith(name));
const amounts = (plan: Plan) => Object.fromEntries(plan.lines.map((l) => [l.name, l.amount]));

/** The account day by day, worked out here and not by the app. Pay counts before what is paid the same day. */
function account(plan: Plan, opening: number) {
  const kept = /buffer|^Held for/;
  let balance = opening;
  let low = { amount: Infinity, day: 0 };
  const last = new Date(Number(plan.month.slice(0, 4)), Number(plan.month.slice(5)), 0).getDate();
  for (let day = 1; day <= last; day++) {
    for (const i of plan.income) if (Math.min(i.day, last) === day) balance += i.counted;
    for (const l of plan.lines) if (Number(l.date.slice(8)) === day && !kept.test(l.name)) balance -= l.amount;
    if (balance < low.amount) low = { amount: balance, day };
  }
  return { end: balance, low };
}

describe('the money is there before each bill is', () => {
  it('in January and February, starting from what the month before left', async () => {
    const { plans } = await play(3);
    const december = account(plans[0]!, 0);
    const january = account(plans[1]!, december.end);
    const february = account(plans[2]!, january.end);
    expect(january.low.amount).toBeGreaterThanOrEqual(25_000); // the buffer is never touched
    expect(february.low.amount).toBeGreaterThanOrEqual(25_000);
    expect([december.end, january.end, february.end]).toEqual([247_500, 87_500, 72_500]);
  });

  it('with the figures worked out by hand', async () => {
    const { plans: [december, january, february] } = await play(3);
    expect(amounts(december!)).toMatchObject({ "Held for January's bills": 222_500, 'Cash buffer until payday': 25_000, Rent: 10_000, 'FairMoney extra repayment': 0 });
    expect(amounts(january!)).toMatchObject({ 'School fees (1 of 2)': 125_000, 'School fees (2 of 2)': 125_000, "Held for February's bills": 62_500, 'Cash buffer until payday': 25_000, Rent: 167_500 });
    expect(amounts(february!)).toMatchObject({ Rent: 422_500, "Held for March's bills": 62_500, 'Cash buffer until payday': 10_000, 'Baby things': 0 });
    expect([december!.opening, january!.opening, february!.opening]).toEqual([0, 247_500, 87_500]);
    for (const p of [december!, january!, february!]) {
      expect(p.lines.reduce((s, l) => s + l.amount, 0) + p.leftover).toBe(p.opening + p.cashIn);
    }
  });

  it('charges the buffer once, not every month', async () => {
    const { plans } = await play(2);
    // January keeps December's 25,000; it doesn't take another out of January's pay.
    const paid = plans[1]!.lines.filter((l) => !/buffer|^Held for/.test(l.name)).reduce((s, l) => s + l.amount, 0);
    expect(247_500 + 540_000 - paid - 62_500).toBe(25_000);
  });

  it('says what December counts on when it does not know the balance', async () => {
    const { plans } = await play(1);
    expect(plans[0]!.notes.join('\n')).toMatch(/₦62,500 is due by 5 December, before the first pay on the 15th/);
  });

  it('uses the balance once the family gives it', async () => {
    const { planner, session } = await play(1);
    const r = await planner.tell(session, 'We have 40k in the account', [{ kind: 'cash', value: { amount: 40_000, month: '2026-12' } } as unknown as FactValue]);
    expect(r.plan.opening).toBe(40_000);
    expect(r.plan.notes.join('\n')).toMatch(/On 5 December the account would be ₦22,500 short, until Tunde's pay lands on the 15th/);
  });
});

describe('for any household', () => {
  /** A small seeded generator, so a failure can be repeated. */
  const random = (seed: number) => () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);

  it('a month whose needs were held back is never short, and no naira goes missing', async () => {
    let held = 0, short = 0, moved = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const r = random(seed);
      const n = (max: number, step = 1_000) => Math.floor(r() * (max / step)) * step;
      const day = () => 1 + Math.floor(r() * 31);
      const some = <T>(max: number, make: (i: number) => T) => Array.from({ length: Math.floor(r() * (max + 1)) }, (_, i) => make(i));
      const source = 'm';
      let profile: Profile = {
        household: 'x',
        incomes: [{ who: 'Ada', amount: 100_000 + n(600_000), day: day(), kind: 'fixed', source }, ...some(1, () => ({ who: 'Tunde', amount: n(200_000), day: day(), kind: 'variable' as const, source }))],
        bills: some(6, (i) => ({ name: `Bill ${i}`, amount: 1_000 + n(120_000), day: day(), months: r() < 0.2 ? [1 + Math.floor(r() * 4)] : [], essential: r() < 0.8, ...(r() < 0.4 && { movable: true }), source })),
        debts: some(2, (i) => ({ lender: `Loan ${i}`, balance: n(300_000), monthlyRatePct: n(12, 1), minPayment: 1_000 + n(30_000), day: day(), source })),
        goals: some(3, (i) => ({ name: `Goal ${i}`, target: 50_000 + n(600_000), saved: 0, by: `2027-0${1 + Math.floor(r() * 9)}`, priority: r() < 0.5 ? ('must' as const) : ('want' as const), source })),
        preferences: { minBuffer: n(40_000, 5_000), putFirst: [], sources: [] },
        events: [],
        cash: { amount: n(300_000), month: '2027-01', source },
      };
      profile.debts = profile.debts.filter((d) => d.balance > 0);
      let covered = false;
      for (const month of ['2027-01', '2027-02', '2027-03']) {
        const { plan } = await confer(profile, month, async () => [], scratchBoard());
        const label = `seed ${seed}, ${month}`;
        expect(plan.lines.reduce((s, l) => s + l.amount, 0) + plan.leftover, label).toBe(plan.opening + plan.cashIn);
        const { end, low } = account(plan, plan.opening);
        // The plan never hides a day the account runs out.
        expect(plan.short?.amount ?? 0, label).toBe(Math.max(0, -low.amount));
        if (covered) expect(plan.short, label).toBeUndefined();
        for (const l of plan.lines) if (l.movedFrom) expect(profile.bills.find((b) => b.name === l.name)?.movable, label).toBe(true);
        const hold = plan.lines.find((l) => l.kind === 'hold');
        covered = plan.shortfall === 0 && !plan.short && (!hold || hold.amount === hold.wanted);
        if (covered) held++;
        if (plan.short) short++;
        if (plan.lines.some((l) => l.movedFrom)) moved++;
        profile = { ...monthOn(profile), cash: { amount: end, month: nextMonth(month), source } };
      }
    }
    expect(Math.min(held, short, moved)).toBeGreaterThan(50); // the check met all three cases often
  });
});

describe('the papers change the plan', () => {
  it("offers the school's halves, and says how short January is without them", async () => {
    const { plans } = await play(1);
    const todo = plans[0]!.todo.join('\n');
    expect(todo).toMatch(/School fees in 2 equal parts, on the 8th and 22nd/);
    expect(todo).toMatch(/requested in writing before the term starts/);
    expect(todo).toMatch(/₦55,000 short on 8 January/);
  });

  it('without the school paper there is no offer, only the shortage and its date', async () => {
    const { plans } = await play(1, { papers: PAPERS.filter((p) => !p.filename.startsWith('school')) });
    expect(plans[0]!.todo).toEqual([]);
    expect(line(plans[0]!, 'Held for')).toMatchObject({ wanted: 312_500, amount: 257_500 });
    expect(plans[0]!.notes.join('\n')).toMatch(/₦55,000 short on 8 January/);
  });

  it('a paper with other dates gives another plan', async () => {
    const school = paper('school-fees-schedule.md');
    const later = { ...school, content: school.content.replace('half by the 8th, half by the 22nd', 'half by the 10th, half by the 26th') };
    const { plans } = await play(1, { papers: [later] });
    // 30 + 12.5 + 20 + 125 by the 10th; the second half now comes after Ada's pay.
    expect(line(plans[0]!, 'Held for')?.amount).toBe(187_500);
  });

  it('a school that takes no instalments is not offered', async () => {
    const school = paper('school-fees-schedule.md');
    const none = { ...school, content: school.content.replace(/- Instalments:.*\n/, '- Instalments: not accepted. Fees are due in full by the 8th.\n') };
    const { plans } = await play(1, { papers: [none] });
    expect(plans[0]!.todo).toEqual([]);
  });

  it('January pays in halves only once the family says the school agreed', async () => {
    const { plans } = await play(2, { drop: (f) => f.kind === 'bill' && f.value.name === 'School fees' && 'split' in f.value });
    const january = plans[1]!;
    expect(line(january, 'School fees')).toMatchObject({ name: 'School fees', amount: 250_000, date: '2027-01-08' });
    expect(january.notes.join('\n')).toMatch(/On 8 January the account would be ₦65,000 short, until Tunde's pay lands on the 15th/);
  });
});

describe('a later payday', () => {
  it('moves the food shopping openly, and only as far as it must', async () => {
    const { plans } = await play(3);
    const february = plans[2]!;
    expect(line(february, 'Food and household')).toMatchObject({ date: '2027-02-28', movedFrom: '2027-02-26' });
    expect(line(february, 'Transport')?.date).toBe('2027-02-26');
    expect(line(february, 'Transport')?.movedFrom).toBeUndefined();
    expect(february.notes.join('\n')).toMatch(/Food and household moves from 26 to 28 February, when Ada's pay lands\. .*₦65,000 short on 26 February/);
    for (const p of plans.slice(0, 2)) expect(p.lines.every((l) => l.movedFrom === undefined)).toBe(true);
  });

  it("says that March's hold leaves out bills that would come before pay", async () => {
    const { plans } = await play(3);
    expect(plans[2]!.notes.join('\n')).toMatch(/March's Food and household and Transport.*₦90,000 more/);
  });

  it('never moves a bill with a fixed date', async () => {
    const planner = new Planner(new MemoryStore(), HOUSEHOLD);
    const session = await planner.startSession(1, '2027-02', 'x');
    const { plan } = await planner.tell(session, 'x', [
      { kind: 'income', value: { who: 'Ada', amount: 600_000, day: 28, kind: 'fixed' } },
      { kind: 'cash', value: { amount: 50_000, month: '2027-02' } } as unknown as FactValue,
      { kind: 'bill', value: { name: 'Water', amount: 80_000, day: 20, months: [], essential: true } },
    ]);
    expect(line(plan, 'Water')).toMatchObject({ date: '2027-02-20', amount: 80_000 });
    expect(plan.notes.join('\n')).toMatch(/On 20 February the account would be ₦30,000 short, until Ada's pay lands on the 28th/);
  });
});

describe("the specialists use each other's notes", () => {
  /** A Meko in which one specialist's notes can't be found. */
  class Without extends MemoryStore {
    constructor(private readonly agent: string) {
      super();
    }
    override async allMemories(q: { agentId: string }): Promise<Memory[]> {
      return (await super.allMemories(q)).map((m) => (m.agentId === this.agent && m.metadata?.app === 'payday-planner-note' ? { ...m, metadata: { ...m.metadata, note: undefined, key: undefined } } : m));
    }
  }

  it("without the bills agent's note, the debt and savings agents spend January's money", async () => {
    const withNote = (await play(1)).plans[0]!;
    const without = (await play(1, { store: new Without('bills-agent') })).plans[0]!;
    expect([line(withNote, 'FairMoney extra')?.amount, line(withNote, 'Rent')?.amount]).toEqual([0, 10_000]);
    expect([line(without, 'FairMoney extra')?.amount, line(without, 'Rent')?.amount]).toEqual([32_500, 200_000]);
    expect(line(without, 'Held for')).toBeUndefined();
  });

  it("without the debt agent's note, spare money goes to savings and not to the costly loan", async () => {
    const facts: FactValue[] = [
      { kind: 'income', value: { who: 'Ada', amount: 500_000, day: 1, kind: 'fixed' } },
      { kind: 'cash', value: { amount: 0, month: '2026-12' } } as unknown as FactValue,
      { kind: 'debt', value: { lender: 'FairMoney', balance: 400_000, monthlyRatePct: 10, minPayment: 20_000, day: 5 } },
      { kind: 'goal', value: { name: 'Emergency fund', target: 300_000, saved: 0, by: '2027-02', priority: 'want' } },
    ];
    const plan = async (store: MemoryStore) => {
      const planner = new Planner(store, HOUSEHOLD);
      return amounts((await planner.tell(await planner.startSession(1, '2026-12', 'x'), 'x', facts)).plan);
    };
    expect(await plan(new MemoryStore())).toMatchObject({ 'FairMoney extra repayment': 380_000, 'Emergency fund': 80_000 });
    const without = await plan(new Without('debt-agent'));
    expect(without['FairMoney extra repayment']).toBeUndefined();
    expect(without['Emergency fund']).toBe(150_000);
  });

  it('why? shows the paper, then the notes, in the order they were used', async () => {
    const { planner, plans } = await play(1);
    const why = await planner.explain(plans[0]!, 'FairMoney extra repayment');
    expect(why!.notes.map((n) => n.agent)).toEqual(['bills-agent', 'debt-agent']);
    expect(why!.notes[0]!.paper).toMatchObject({ source: expect.stringMatching(/fees schedule/), says: expect.stringMatching(/two instalments/) });
    expect(why!.documents[0]!.source).toMatch(/FairMoney/);
    expect(why!.notes[1]!.text).toMatch(/₦32,500.*bills agent.*₦222,500/);
  });

  it('the notes are written to Meko once, however often the month is planned', async () => {
    const { store, planner, session } = await play(1);
    const notes = () => store.memories.filter((m) => m.metadata?.app === 'payday-planner-note');
    expect(notes().map((m) => m.agentId)).toEqual(['bills-agent', 'debt-agent', 'savings-agent']);
    await planner.tell(session, 'nothing new', []);
    expect(notes()).toHaveLength(3);
  });

  it('waits for Meko when a note it just saved is not readable yet', async () => {
    class Slow extends MemoryStore {
      private seen = 0;
      override async allMemories(q: { agentId: string }): Promise<Memory[]> {
        const all = await super.allMemories(q);
        const shown = all.slice(0, this.seen);
        this.seen = all.length;
        return shown;
      }
    }
    const { plans } = await play(1, { store: new Slow() });
    expect(amounts(plans[0]!)).toEqual(amounts((await play(1)).plans[0]!));
  });

  it('January opens with the note December left for it', async () => {
    const { planner, session, plans } = await play(1);
    await planner.closeMonth(session, plans[0]!);
    const january = await planner.startSession(2, '2027-01', 'January');
    const { memory } = await planner.recall(january, STORY[1]!.opener);
    expect(memory[0]!.text).toMatch(/₦222,500/);
    expect(memory.map((m) => m.text).join('\n')).toMatch(/Rent[\s\S]*FairMoney|FairMoney[\s\S]*Rent/);
  });
});

describe('recalling notes', () => {
  it("shows last month's notes, by the month they are about, and none from before", async () => {
    const { planner, session } = await play(3);
    const { memory } = await planner.recall(session, STORY[2]!.opener);
    const notes = memory.filter((m) => m.metadata?.app === 'payday-planner-note').map((m) => m.text);
    expect(notes[0]).toMatch(/^Hold ₦62,500 back from January/);
    expect(notes.join(' ')).not.toMatch(/₦222,500|this month/);
  });
});
