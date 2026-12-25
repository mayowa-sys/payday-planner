// What the page draws has to match the plan: the chart, the paydays and the headline are worked out in the browser.
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/meko.js';
import type { Plan } from '../src/plan.js';
import { Planner } from '../src/planner.js';
import { makeServer } from '../src/server.js';
import { STORY } from '../src/story.js';
// @ts-expect-error plain browser script, with no types
import { byPayday, current, headline, kept, lead, ledger, spoken } from '../public/view.js';

async function story() {
  const planner = new Planner(new MemoryStore(), 'Okafor');
  const filename = 'school-fees-schedule.md';
  await planner.loadDocuments([{ filename, content: readFileSync(new URL(`../knowledge/${filename}`, import.meta.url), 'utf8') }]);
  const plans: Plan[] = [];
  for (const s of STORY) {
    const session = await planner.startSession(s.number, s.month, s.title);
    const { plan } = await planner.tell(session, s.turns[0]!.said, s.turns[0]!.facts);
    plans.push(plan);
    if (s.number < STORY.length) await planner.closeMonth(session, plan);
  }
  return { planner, plans };
}
const total = (list: { amount: number }[]) => list.reduce((t, x) => t + x.amount, 0);

describe('the page draws what the plan says', async () => {
  const { planner, plans } = await story();

  it.each(plans.map((p) => [p.month, p] as const))('%s: the chart reaches the same lowest point and month end', (_month, plan) => {
    const days = ledger(plan) as { day: number; balance: number }[];
    const low = days.reduce((a, b) => (b.balance < a.balance ? b : a));
    expect({ amount: low.balance, date: `${plan.month}-${String(low.day).padStart(2, '0')}` }).toEqual(plan.low);
    expect(days.at(-1)!.balance).toBe(total(plan.lines.filter((l) => l.kind === 'hold' || l.kind === 'buffer')) + plan.leftover);
  });

  it.each(plans.map((p) => [p.month, p] as const))('%s: every line shows once, under the pay that covers it', (_month, plan) => {
    const groups = byPayday(plan) as { day: number; amount: number; lines: { name: string; date: string }[]; left: number; until: number | null }[];
    const names = [...groups.flatMap((g) => g.lines), ...(kept(plan) as { name: string }[])].map((l) => l.name);
    expect(names.sort()).toEqual(plan.lines.map((l) => l.name).sort());
    expect(total(groups)).toBe(plan.cashIn);
    const days = ledger(plan) as { balance: number }[];
    for (const g of groups) {
      for (const l of g.lines) expect(Number(l.date.slice(8))).toBeGreaterThanOrEqual(g.day);
      expect(g.left).toBe((g.until ? days[g.until - 2] : days.at(-1))!.balance);
    }
  });

  it('sums up each month in one line', () => {
    expect(plans.map((p) => headline(p))).toEqual([
      { bad: false, title: "December's bills are covered", detail: '₦222,500 stays back for January. This counts on ₦62,500 already being in the account on 1 December.' },
      { bad: false, title: "January's bills are covered", detail: '₦62,500 stays back for February.' },
      { bad: false, title: "February's bills are covered, and rent is fully saved", detail: '₦62,500 stays back for March.' },
    ]);
  });

  it('never calls a short month covered', () => {
    const plan = plans[1]!;
    expect(headline({ ...plan, shortfall: 5_000 }).title).toBe('January is ₦5,000 short');
    expect(headline({ ...plan, short: { amount: 9_000, date: '2027-01-08' } }).title).toBe('January runs ₦9,000 short');
    const hold = plan.lines.map((l) => (l.kind === 'hold' ? { ...l, amount: 10_000 } : l));
    expect(headline({ ...plan, lines: hold })).toMatchObject({ bad: true, detail: 'But February will start ₦52,500 short.' });
  });

  it('shows each fact once, with the versions it replaced', async () => {
    const facts = (await planner.memories()) as unknown as { metadata: { key: string; fact: { kind: string; value: { amount?: number } } } }[];
    const now = current(facts) as { memory: (typeof facts)[number]; was: typeof facts }[];
    expect(now.length + total(now.map((x) => ({ amount: x.was.length })))).toBe(facts.length);
    const ada = now.filter((x) => x.memory.metadata.key === 'income:ada');
    expect(ada.map((x) => [x.memory.metadata.fact.value.amount, x.was.map((w) => w.metadata.fact.value.amount)])).toEqual([[600_000, [450_000]]]);
    expect(now.filter((x) => x.memory.metadata.key === 'preferences')).toHaveLength(2); // the floor and "rent first" both hold
  });

  it('splits a note and a quoted fact into their parts', () => {
    expect(lead('Rent gets ₦72,500 this month. To be ready it needs more.')).toEqual({ first: 'Rent gets ₦72,500 this month.', rest: 'To be ready it needs more.' });
    expect(lead('One sentence only.')).toEqual({ first: 'One sentence only.', rest: '' });
    expect(spoken('Goal "Rent": ₦1,800,000 by 2027-03 (must) (Rent is 1.8 million)')).toEqual({ fact: 'Goal "Rent": ₦1,800,000 by 2027-03 (must)', said: 'Rent is 1.8 million' });
    expect(spoken('No words')).toEqual({ fact: 'No words', said: '' });
  });
});

describe('progress while a month is planned', () => {
  it("lists each agent's step in order, and keeps nothing for a household it doesn't know", async () => {
    const server = makeServer({ store: new MemoryStore(), label: 'test', llm: null });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown) => (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<any>;
    try {
      const household = (await post('/api/household', {})).id;
      expect(await post('/api/progress', { household })).toEqual({ steps: [] });
      await post('/api/tell', { household, session: 1, said: STORY[0]!.turns[0]!.said });
      const { steps } = await post('/api/progress', { household });
      expect(steps.map((s: { who: string }) => s.who)).toEqual(['coordinator', 'coordinator', 'bills-agent', 'debt-agent', 'savings-agent', 'coordinator']);
      expect(steps[2].text).toContain('Hold ₦222,500 back');
      // The next month starts its own list.
      await post('/api/recall', { household, session: 2, query: 'rent' });
      expect((await post('/api/progress', { household })).steps.map((s: { text: string }) => s.text.split(' ')[0])).toEqual(['Closing', 'Searching']);
      for (const file of ['/app.js', '/view.js', '/style.css']) expect((await fetch(base + file)).headers.get('content-type')).toMatch(/javascript|css/);
    } finally { server.close(); }
  });
});
