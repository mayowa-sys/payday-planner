// Runs the three-session story in the terminal. Uses Meko when MEKO_API_KEY is set
// (Cloud or local), otherwise the in-memory stand-in.
import { storeFromEnv } from '../src/config.js';
import { HOUSEHOLD } from '../src/household.js';
import { Planner } from '../src/planner.js';
import { naira } from '../src/profile.js';
import { STORY } from '../src/story.js';

const { store, label } = storeFromEnv(process.env);
console.log(`Context store: ${label}`);
// Each demo run starts the household fresh (the demo datapack only holds synthetic data).
if (process.env.MEKO_DATAPACK_ID === undefined || process.env.MEKO_DATAPACK_ID === '') await store.clear();
console.log('');
const planner = new Planner(store, HOUSEHOLD);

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
    const e = await planner.explain(plan, s.why);
    if (e) {
      console.log(`Why "${e.line.name}"? ${e.line.why}. Proposed by ${e.agent}. Based on:`);
      for (const b of e.because) console.log(`  · [${b.memoryId}] ${b.text}`);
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
