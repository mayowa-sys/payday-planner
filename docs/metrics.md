# What the measurement script checks

`scripts/metrics.ts` plays the three sessions and writes its results over this file. No results are kept here at the moment: the last run (18 December 2026) was on an earlier version of the story and the plan, so its numbers no longer describe the app.

It measures:

1. **How much text recall returns** at the start of each session, next to the size of every earlier turn, every memory and all four household documents. This is text found and shown to the family. It is not a saving in model tokens: the plan is worked out in code, and no model reads the recalled memories.
2. **Whether the right fact is found** for six questions a family would ask, counted twice: Meko's `context_search` alone, and the app's recall, which also puts first anything the question names outright.
3. **Whether the right passage is found** for three questions about the household documents, with `knowledgebase_search`.

## How to run it

```bash
METRICS_DATAPACK_ID=payday-planner-metrics npx tsx --env-file=.env scripts/metrics.ts
```

It clears that datapack's memories first and uses up part of Meko's one-time free allowance, so give it a datapack kept for measurements, never the one the live site reads. Without the variable it runs on the offline stand-in, which only checks that the script works.
