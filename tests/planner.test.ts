import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HOUSEHOLD } from '../src/household.js';
import { ScriptedLlm, parseFacts } from '../src/llm.js';
import { MemoryStore } from '../src/meko.js';
import { Planner, relevantSentences } from '../src/planner.js';
import { STORY } from '../src/story.js';

const docs = ['tenancy-agreement.md', 'fairmoney-loan-terms.md', 'carbon-loan-terms.md', 'school-fees-schedule.md'].map((filename) => ({
  filename,
  content: readFileSync(new URL(`../knowledge/${filename}`, import.meta.url), 'utf8'),
}));

async function runStory(upTo = STORY.length) {
  const store = new MemoryStore();
  const planner = new Planner(store, HOUSEHOLD);
  await planner.loadDocuments(docs);
  const plans = [];
  for (const s of STORY.slice(0, upTo)) {
    const session = await planner.startSession(s.number, s.month, s.title);
    let last;
    for (const t of s.turns) last = await planner.tell(session, t.said, t.facts);
    plans.push({ session, plan: last!.plan, opener: await planner.recall(session, s.opener) });
    await planner.closeMonth(session, last!.plan);
  }
  return { store, planner, plans };
}

describe('three sessions', () => {
  it('remembers across sessions: session 2 recalls rent from session 1', async () => {
    const { plans } = await runStory(2);
    const recalled = plans[1]!.opener.memory.map((m) => m.text).join('\n');
    expect(recalled).toMatch(/Rent/);
    expect(recalled).toMatch(/₦1,210,000 saved/); // December's top-up was written back at month close
  });

  it('writes facts as the owning specialist, with notes and promoted history', async () => {
    const { store, planner } = await runStory(1);
    const debt = store.memories.find((m) => m.text.startsWith('Carbon loan'));
    expect(debt).toMatchObject({ agentId: 'debt-agent', shared: false });
    expect(store.memories.some((m) => m.metadata?.app === 'payday-planner-note' && m.agentId === 'debt-agent')).toBe(true);
    const history = await planner.history();
    expect(history).toHaveLength(1);
    expect(history[0]?.text).toMatch(/^2026-12 closed/);
  });

  it('ignores memories from another run in the same datapack', async () => {
    const { store } = await runStory(1);
    const other = new Planner(store, HOUSEHOLD, null, undefined, 'other-run');
    expect((await other.profile()).incomes).toHaveLength(0);
  });

  it('adapts in session 3: the new job catches rent up and the baby goal appears', async () => {
    const { plans } = await runStory();
    const feb = plans[2]!.plan;
    expect(feb.cashIn).toBe(600_000 + 90_000);
    expect(feb.lines.find((l) => l.name === 'Rent')?.amount).toBe(feb.lines.find((l) => l.name === 'Rent')?.wanted);
    expect(feb.lines.some((l) => l.name === 'Baby things')).toBe(true);
    expect(feb.lines.some((l) => l.name === 'FitHub gym')).toBe(false);
  });

  it('explains a line with the memories behind it', async () => {
    const { planner, plans } = await runStory(1);
    const e = await planner.explain(plans[0]!.plan, 'Rent');
    expect(e?.because[0]?.text).toMatch(/Rent is 1.8 million/);
    expect(e?.agent).toMatch(/^Savings/);
  });

  it('records a decision trace and the plan artifact for every turn', async () => {
    const { store } = await runStory();
    const sessions = [...store.conversations].filter(([id]) => id.includes('-session-'));
    expect(sessions).toHaveLength(3);
    for (const [, c] of sessions) {
      expect(c.messages[0]?.reasoning).toMatch(/\[memories: mem_/);
    }
    expect(store.artifacts.size).toBe(3);
  });

  it('runs a what-if without remembering it', async () => {
    const { store, planner } = await runStory();
    const before = store.memories.length;
    const w = await planner.whatIf('2027-02', STORY[2]!.whatIf!.facts);
    expect(w.changes.length).toBeGreaterThan(0);
    expect(store.memories.length).toBe(before);
  });
});

describe('model extraction', () => {
  it('stores only facts that pass the checks', async () => {
    const llm = new ScriptedLlm([
      'Here you go:\n```json\n[{"kind":"bill","value":{"name":"DSTV","amount":15000,"day":12,"months":[],"essential":false}},{"kind":"bill","value":{"name":"Bad","amount":-5,"day":40}}]\n```',
    ]);
    const store = new MemoryStore();
    const planner = new Planner(store, HOUSEHOLD, llm, () => '2026-12-10');
    const session = await planner.startSession(1, '2026-12', 'test');
    const r = await planner.tell(session, 'We pay 15k for DSTV on the 12th');
    expect(r.facts).toHaveLength(1);
    expect(r.rejected).toBe(1);
    expect(store.tokens[0]?.name).toBe('extract_facts');
    expect(llm.calls[0]?.system).toContain('2026-12-10');
  });

  it('ignores a reply with no JSON', () => {
    expect(parseFacts('Sorry, I cannot help.')).toEqual({ facts: [], rejected: 0 });
  });
});

describe('household documents in the knowledge base', () => {
  it('uploads each document once, as the specialist that owns it, and waits for indexing', async () => {
    const store = new MemoryStore();
    const planner = new Planner(store, HOUSEHOLD);
    const loaded = await planner.loadDocuments(docs);
    expect(loaded.map((d) => d.state)).toEqual(['indexed', 'indexed', 'indexed', 'indexed']);
    expect(loaded.find((d) => d.filename.startsWith('fairmoney'))?.agent).toBe('debt-agent');
    expect(loaded.find((d) => d.filename.startsWith('tenancy'))?.agent).toBe('savings-agent');
    await planner.loadDocuments(docs);
    expect(store.documents.size).toBe(4);
  });

  it('cites what the documents say when explaining a line', async () => {
    const { store, planner, plans } = await runStory(1);
    await planner.loadDocuments(docs);
    const rent = await planner.explain(plans[0]!.plan, 'Rent');
    expect(rent?.documents[0]?.source).toMatch(/^Tenancy agreement/);
    expect(rent?.documents[0]?.says.join(' ')).toMatch(/₦90,000/);
    const fees = await planner.explain(plans[0]!.plan, 'FairMoney');
    expect(fees?.documents.flatMap((d) => d.says).join(' ')).toMatch(/1% daily late charge/);
    expect(store.documents.size).toBe(4);
  });

  it('finds the right sentences in a chunk whose bullets Meko ran together', () => {
    const said = relevantSentences(
      { source: 'Tenancy agreement: 14 Alagomeji Street, Yaba (summary)', text: 'Tenants: Ada and Tunde Okafor.Rent: ₦1,800,000 a year, paid in one sum in advance.Renewal date: 1 March 2027. Rent for the next year must be paid in full by 1 March.Late payment: after a 14-day grace period, a late charge of 5% applies.' },
      'Rent',
    );
    expect(said[0]).toMatch(/^Late payment/);
    expect(said.some((x) => x.startsWith('Renewal date'))).toBe(true);
    expect(said.some((x) => x.startsWith('Late payment'))).toBe(true);
    expect(said.some((x) => x.startsWith('Tenants'))).toBe(false);
    expect(relevantSentences({ source: 'Carbon personal loan', text: 'Late fee of ₦5,000.' }, 'Rent')).toEqual([]);
  });
});

describe('recall by name', () => {
  it('brings back a bill or goal the family names, even when search ranks it low', async () => {
    const { store, planner, plans } = await runStory(1);
    // Search that finds nothing, as when a one-word name ranks below other bills.
    store.contextSearch = async () => ({ memory: [], knowledge: [], conversation: [] });
    const rent = await planner.recall(plans[0]!.session, 'rent');
    expect(rent.memory[0]?.text).toMatch(/^Goal "Rent"/);
    const loans = await planner.recall(plans[0]!.session, 'Which loans do we owe?');
    expect(loans.memory.map((m) => m.text).join('\n')).toMatch(/FairMoney[\s\S]*Carbon|Carbon[\s\S]*FairMoney/);
    expect((await planner.recall(plans[0]!.session, 'hello')).memory).toHaveLength(0);
    // Search found them, but ranked below six other memories: they still come first.
    const all = await store.allMemories({ agentId: 'coordinator' });
    const notes = all.filter((m) => !m.metadata?.fact);
    const loansAndRent = all.filter((m) => /Carbon|FairMoney|Goal "Rent"/.test(m.text));
    store.contextSearch = async () => ({ memory: [...notes, ...notes, ...loansAndRent], knowledge: [], conversation: [] });
    const both = (await planner.recall(plans[0]!.session, 'Where do rent and the loans stand?')).memory.map((m) => m.text);
    expect(both.slice(0, 3).join('\n')).toMatch(/Rent/);
    expect(both.slice(0, 3).join('\n')).toMatch(/Carbon/);
    expect(both.slice(0, 3).join('\n')).toMatch(/FairMoney/);
  });
});
