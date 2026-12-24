// Measures how much text recall returns, and whether it finds the right facts, over the
// three-session story. Writes docs/metrics.md.
//
//   npx tsx scripts/metrics.ts                         # offline stand-in (checks the script)
//   METRICS_DATAPACK_ID=<id> npx tsx --env-file=.env scripts/metrics.ts   # real Meko
//
// It runs only on a datapack named by METRICS_DATAPACK_ID, never on MEKO_DATAPACK_ID,
// because it writes the story's memories and clears that datapack first. Use a datapack
// kept for measurements, not the one the live demo reads.
//
// Tokens are estimated as characters / 4, the usual rule of thumb for English text. The
// comparison is the same estimate on both sides, so the ratio holds whatever the tokenizer.
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { HOUSEHOLD } from '../src/household.js';
import { type ContextStore, MekoStore, MemoryStore } from '../src/meko.js';
import type { Plan } from '../src/plan.js';
import { Planner } from '../src/planner.js';
import { STORY } from '../src/story.js';

const tokens = (s: string) => Math.ceil(s.length / 4);
const sum = (xs: string[]) => xs.reduce((n, s) => n + tokens(s), 0);

function chooseStore(): { store: ContextStore; label: string } {
  const pack = process.env.METRICS_DATAPACK_ID;
  if (pack && process.env.MEKO_API_KEY) {
    const url = process.env.MEKO_MCP_URL || 'https://mcp.mekodata.ai/mcp';
    return { store: new MekoStore(url, process.env.MEKO_API_KEY, pack), label: `Meko (${new URL(url).host}, measurement datapack)` };
  }
  return { store: new MemoryStore(), label: 'offline stand-in (not Meko: set METRICS_DATAPACK_ID for real numbers)' };
}

/** Questions a family would ask, and text the right memory or passage contains. */
const MEMORY_PROBES = [
  { q: 'When is our rent due and how much is it?', expect: /rent/i },
  { q: 'Which loans do we owe?', expect: /fairmoney|carbon/i },
  { q: 'When does Ada get paid?', expect: /ada/i },
  { q: 'How much are the school fees?', expect: /school fees/i },
  { q: 'What are we saving for the baby?', expect: /baby/i },
  { q: 'What should come first in the plan?', expect: /rent/i },
];
const DOCUMENT_PROBES = [
  { q: 'Rent: late payment charge', expect: /90,000|late/i },
  { q: 'FairMoney: early repayment and penalties', expect: /early|penalt|repay/i },
  { q: 'School fees: when each term is due', expect: /term/i },
];

const { store, label } = chooseStore();
await store.clear();
const planner = new Planner(store, HOUSEHOLD);

const docs = await Promise.all((await readdir('knowledge')).filter((f) => f.endsWith('.md')).sort()
  .map(async (filename) => ({ filename, content: await readFile(`knowledge/${filename}`, 'utf8') })));
await planner.loadDocuments(docs);
const docTokens = sum(docs.map((d) => d.content));

const rows: string[] = [];
const transcript: string[] = [];
let lastSession = null as Awaited<ReturnType<Planner['startSession']>> | null;
for (const s of STORY) {
  const session = await planner.startSession(s.number, s.month, s.title);
  lastSession = session;
  let last: Plan | null = null;
  const recalled = await planner.recall(session, s.opener);
  const sent = recalled.memory.map((m) => m.text);
  // For comparison: every earlier turn, every memory and every document.
  const everything = [...transcript, ...(await store.allMemories({ agentId: 'coordinator' })).map((m) => m.text)];
  const full = sum(everything) + docTokens;
  const used = sum(sent);
  rows.push(`| ${s.number}. ${s.title} | ${recalled.memory.length} memories | ${used.toLocaleString()} | ${full.toLocaleString()} | ${recalled.memory.length ? `${Math.round((1 - used / full) * 100)}%` : 'first visit, nothing to recall yet'} |`);
  for (const t of s.turns) {
    last = (await planner.tell(session, t.said, t.facts)).plan;
    transcript.push(t.said);
  }
  // Each month closes before the next one opens, as in the app.
  if (last && s !== STORY.at(-1)) await planner.closeMonth(session, last);
}

const hit = async (probes: typeof MEMORY_PROBES, search: (q: string) => Promise<string[]>) => {
  const lines: string[] = [];
  let found = 0;
  for (const p of probes) {
    const texts = await search(p.q);
    const rank = texts.findIndex((t) => p.expect.test(t));
    if (rank >= 0) found++;
    lines.push(`| ${p.q} | ${rank >= 0 ? `yes (#${rank + 1})` : 'no'} |`);
  }
  return { lines, found };
};
const mem = await hit(MEMORY_PROBES, async (q) => (await planner.recall(lastSession!, q)).memory.map((m) => m.text));
// The same questions without the app's name matching: what Meko's search finds by itself.
const alone = await hit(MEMORY_PROBES, async (q) => (await store.contextSearch({ query: q, agentId: 'coordinator', conversationId: lastSession!.conversationId, limit: 20 })).memory.filter((m) => m.metadata?.run === planner.run).slice(0, 6).map((m) => m.text));
const kb = await hit(DOCUMENT_PROBES, async (q) => (await store.searchKnowledge({ query: q, agentId: 'coordinator', limit: 4 })).map((p) => p.text));
const quality = await store.quality({}).catch(() => null);

const report = `# Measured: what recall returns and what it finds

Context store: **${label}**. Generated by \`scripts/metrics.ts\` on ${new Date().toISOString().slice(0, 10)}.
Tokens are estimated as characters ÷ 4 on both sides of each comparison.

## Text recalled per session

At the start of each session the planner asks Meko for what matches the family's first question, and shows it. The last columns compare that with every earlier turn, every memory and all four household documents. This is text found, not model tokens saved: no model reads it.

| Session | Meko returned | Tokens recalled | Tokens in everything stored | Smaller by |
|---|---|---|---|---|
${rows.join('\n')}

The plan itself is computed by code (\`src/plan.ts\`), so no model call is spent on arithmetic. With the facts given, the three sessions make **0** model calls; with a model key, the only calls are fact extraction, one per turn, recorded with \`track_token_usage\`.

## Does it find the right facts? (after session 3)

Meko's \`context_search\` alone, top 6: ${alone.found}/${MEMORY_PROBES.length} found.

| Question | Right fact found |
|---|---|
${alone.lines.join('\n')}

The app's recall, top 6, which puts first any bill, goal, loan or earner the question names outright: ${mem.found}/${MEMORY_PROBES.length} found.

| Question | Right fact found |
|---|---|
${mem.lines.join('\n')}

Knowledge base search over the household documents, top 4 (${kb.found}/${DOCUMENT_PROBES.length} found):

| Question | Right passage found |
|---|---|
${kb.lines.join('\n')}
${quality && quality.pct !== null ? `\nMeko's own self-learning report: ${quality.pct}% of ${quality.searches} recent searches found a strong match. It is read straight after the run, so it covers the searches the script had just made, phrased as a family would ask them. Weak bands are what the planner's self-learning panel surfaces: the next memory or document to add.\n` : ''}
## How to reproduce

\`METRICS_DATAPACK_ID=payday-planner-metrics npx tsx --env-file=.env scripts/metrics.ts\` uses a datapack kept for measurements. It clears that datapack's memories first, so never point it at the demo's datapack. Without the variable it runs on the offline stand-in.
`;

await mkdir('docs', { recursive: true });
await writeFile('docs/metrics.md', report);
console.log(report);
