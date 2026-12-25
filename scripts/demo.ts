// Runs the three-session story in the terminal. Uses Meko when MEKO_API_KEY is set
// (Cloud or local), otherwise the in-memory stand-in. Each run is a new household, so
// nothing from an earlier run is read or deleted.
import { readdirSync, readFileSync } from 'node:fs';
import { storeFromEnv } from '../src/config.js';
import { HOUSEHOLD } from '../src/household.js';
import { Planner } from '../src/planner.js';
import { naira } from '../src/profile.js';
import { STORY } from '../src/story.js';

const { store, label } = storeFromEnv(process.env);
console.log(`Context store: ${label}`);
console.log('');
const planner = new Planner(store, HOUSEHOLD);
const papers = new URL('../knowledge/', import.meta.url);
await planner.loadDocuments(readdirSync(papers).filter((f) => f.endsWith('.md')).sort().map((filename) => ({ filename, content: readFileSync(new URL(filename, papers), 'utf8') })));

for (const s of STORY) {
  const session = await planner.startSession(s.number, s.month, s.title);
  console.log(`=== Session ${s.number}: ${s.title}`);
  const recalled = await planner.recall(session, s.opener);
  console.log(`Family: ${s.opener}`);
  console.log(`Remembered (${recalled.memory.length}):`);
  for (const m of recalled.memory.slice(0, 4)) console.log(`  · ${m.text.replace(/ \([^()]*\)$/, '')}`);
  let plan;
  for (const t of s.turns) {
    const r = await planner.tell(session, t.said, t.facts);
    console.log(`\nFamily: ${t.said}\n\nPlanner:\n${r.reply}\n`);
    plan = r.plan;
  }
  if (plan && s.why) {
    const e = await planner.explain(plan, s.why, session);
    if (e) {
      console.log(`Why "${e.line.name}"? ${e.line.why}.`);
      for (const n of e.notes) {
        if (n.paper) console.log(`  · ${n.paper.source}: "${n.paper.says}"`);
        console.log(`  · ${n.agent} [${n.memoryId}]: ${n.text}`);
      }
      for (const b of e.because) {
        console.log(`  · [${b.memoryId}] ${b.text}`);
        if (b.words) console.log(`    The family's words: "${b.words.said}"`);
      }
      if (e.log) console.log(e.log.found ? `  · Read back from the conversation log: ${e.log.text}` : "  · The conversation log doesn't show this entry yet.");
    }
  }
  if (s.whatIf) {
    const w = await planner.whatIf(s.month, s.whatIf.facts);
    console.log(`\nWhat-if: ${s.whatIf.question}`);
    for (const c of w.changes) console.log(`  ${c.name}: ${naira(c.before)} → ${naira(c.after)}`);
    if (w.after.shortfall) console.log(`  Short by ${naira(w.after.shortfall)}`);
  }
  if (plan) await planner.closeMonth(session, plan);
  console.log('');
}
