// "Why?" must show what Meko holds, not the app's own idea of it: the reasoning saved when the
// decision was made, and the family's own words behind a balance the planner has since updated.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { HOUSEHOLD } from '../src/household.js';
import { MekoStore, MemoryStore } from '../src/meko.js';
import type { Plan } from '../src/plan.js';
import { Planner, type Session } from '../src/planner.js';
import { STORY } from '../src/story.js';
import { fakeMeko } from './fake-meko.js';

const PAPERS = ['tenancy-agreement.md', 'fairmoney-loan-terms.md', 'school-fees-schedule.md'].map((filename) => ({ filename, content: readFileSync(new URL(`../knowledge/${filename}`, import.meta.url), 'utf8') }));
const PACK = '00000000-0000-4000-8000-000000000000';

const running: ReturnType<typeof fakeMeko>[] = [];
afterEach(() => {
  for (const m of running.splice(0)) {
    m.server.closeAllConnections();
    m.server.close();
  }
});

/** December on the planner's real Meko client, talking to a local endpoint. */
async function december(options: Parameters<typeof fakeMeko>[0] = {}) {
  const meko = fakeMeko(options);
  running.push(meko);
  const store = new MekoStore(await meko.listen(), 'local-test', PACK);
  const planner = new Planner(store, HOUSEHOLD);
  await planner.loadDocuments(PAPERS);
  const { session, plan } = await tell(planner, 0);
  return { meko, store, planner, session, plan };
}

async function tell(planner: Planner, i: number): Promise<{ session: Session; plan: Plan }> {
  const s = STORY[i]!;
  const session = await planner.startSession(s.number, s.month, s.title);
  return { session, plan: (await planner.tell(session, s.turns[0]!.said, s.turns[0]!.facts)).plan };
}

describe('the reasoning behind a line', () => {
  it("is read back from Meko's conversation", async () => {
    const { meko, planner, session, plan } = await december();
    const why = await planner.explain(plan, 'Rent', session);
    expect(why!.log).toMatchObject({ found: true, text: expect.stringMatching(/^₦72,500 of ₦200,000\. ₦600,000 still needed by March 2027/) });
    expect(meko.calls.filter((c) => c.name === 'conversation_get').at(-1)!.args).toMatchObject({ agent_id: 'coordinator', conversation_id: session.conversationId, include_messages: true });

    // Change what Meko holds, and the answer changes with it.
    const turn = meko.store.conversations.get(session.conversationId)!.messages.at(-1)!;
    turn.reasoning = turn.reasoning!.replace('still needed by March 2027', 'STILL NEEDED');
    expect((await planner.explain(plan, 'Rent', session))!.log).toMatchObject({ text: expect.stringMatching(/STILL NEEDED/) });
  });

  it('is still there for another server after a restart', async () => {
    const { store, planner, session, plan } = await december();
    const later = new Planner(store, HOUSEHOLD, null, undefined, planner.run);
    const again = await later.startSession(session.number, session.month, session.title);
    expect((await later.explain(plan, 'Rent', again))!.log).toMatchObject({ found: true, text: expect.stringMatching(/^₦72,500 of ₦200,000/) });
  });

  it("says so when Meko's log doesn't show it yet, and never shows an older decision instead", async () => {
    const { meko, planner, session, plan } = await december();
    const older = meko.store.conversations.get(session.conversationId)!.messages.at(-1)!;
    older.reasoning = older.reasoning!.replace('Rent: ₦72,500 of', 'Rent: ₦60,000 of');
    expect((await planner.explain(plan, 'Rent', session))!.log).toEqual({ found: false });
  });

  it('still answers when the conversation cannot be read', async () => {
    const { store, planner, session, plan } = await december();
    store.conversationTurns = () => Promise.reject(new Error('busy'));
    const why = await planner.explain(plan, 'Rent', session);
    expect(why!.log).toEqual({ found: false });
    expect(why!.because.length).toBeGreaterThan(0);
  });

  it('carries the notes too, so the log in Meko can be read on its own', async () => {
    const { meko, session } = await december();
    const { reasoning } = meko.store.conversations.get(session.conversationId)!.messages.at(-1)!;
    expect(reasoning).toMatch(/bills-agent \[mem_\d+\]: Hold ₦222,500 back/);
    expect(reasoning).toMatch(/debt-agent \[mem_\d+\]: Nothing extra for FairMoney in December/);
  });
});

describe("the family's own words", () => {
  it('stay behind a balance the planner has updated since', async () => {
    const planner = new Planner(new MemoryStore(), HOUSEHOLD);
    await planner.loadDocuments(PAPERS);
    const first = await tell(planner, 0);
    await planner.closeMonth(first.session, first.plan);
    const second = await tell(planner, 1);
    const [rent] = (await planner.explain(second.plan, 'Rent', second.session))!.because;
    expect(rent!.text).toMatch(/₦1,272,500 saved so far.*2026-12 closed/);
    expect(rent!.words).toMatchObject({ month: '2026-12', memoryId: expect.stringMatching(/^mem_/) });
    expect(rent!.words!.said).toMatch(/rent/i);
    expect(rent!.words!.said).not.toMatch(/closed|₦/);
    expect(rent!.words!.memoryId).not.toBe(rent!.memoryId);
  });

  it('are not repeated for a fact the family gave directly', async () => {
    const { planner, session, plan } = await december();
    const [power] = (await planner.explain(plan, 'Electricity', session))!.because;
    expect(power!.text).toMatch(/Electricity/);
    expect(power!.words).toBeUndefined();
  });
});
