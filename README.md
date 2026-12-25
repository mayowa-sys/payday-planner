# Payday Planner: the planner that remembers

An entry for YugabyteDB's **ContextCon** hackathon, theme 05 (Financial Planning). It's a household money planner for families paid once a month in Lagos. A coordinator and three specialist agents share one memory in **Meko**, so the planner remembers the family from one month to the next, adapts when life changes, and can show the memories behind every recommendation.

> The household (the Okafors) is synthetic. This is a demonstration, not financial advice.

## What it shows

| Brief asks for | Where |
|---|---|
| Remember the person | Facts are stored as Meko memories with structured metadata. Each session starts with `context_search`, and the planner answers from memory before anything new is said. |
| Specialists sharing one context | Bills, debt and savings agents each write the facts they own to one Meko datapack (`memory_add` with their own `agent_id`). They then plan each month through notes in that same memory, and each one reads the notes before it writes its own. In December the bills agent finds the school's instalment rule and asks for ₦222,500 to be held for January; the debt agent reads that and stops an extra loan payment; the savings agent reads it and lowers the rent top-up. A test hides the bills agent's note, and the plan changes. |
| Adapt to a life event | Session 3: a new job (more pay, a later payday) and a baby on the way. The new pay completes the rent, but it lands two days after the food shopping, so the plan moves the shopping and says why. Newer memories replace older ones by key, and the old ones stay in Meko as history. |
| Explain with traces | Every plan line lists the memory IDs behind it, and **why?** shows the trail: the paper, each specialist's note, the decision. Each turn is logged with `conversation_add_message` (plan + reasoning), and the month's plan is stored with `artifact_put`. Click **why?** on any line. |
| What-if planner | Re-plans with a hypothetical fact without remembering it ("What if Tunde gets no design work?"). |
| The family's own papers | The tenancy agreement, both loan agreements and the school fees schedule (synthetic, in `knowledge/`) are uploaded to the datapack's knowledge base (`knowledgebase_upload_document`, then `knowledgebase_document_status` until indexed). Each is filed by the specialist that owns it, and Meko skips files it already has. They change the plan: December only works because the school's paper allows two halves. **why?** also quotes what they say about deadlines and penalties (`knowledgebase_search`), e.g. rent's ₦90,000 late charge after 15 March. |
| Finding gaps | The memory panel can open Meko's self-learning report (`selflearning_status`), which lists the questions recent searches answered poorly. We haven't shown the score improving: a question about how it is worked out is open as [yugabyte/meko#588](https://github.com/yugabyte/meko/issues/588). |
| One household per visitor | Each visitor gets an id nobody can guess, kept in the page's address (`#h=…`). Every memory carries it. The server holds nothing Meko doesn't, so when the free host stops it, the next visit rebuilds the months and their plans from memory. **Start over** makes a new household and deletes nothing. |
| Memory carries over 3+ sessions | Closing a month writes the new savings and loan balances back to memory, so the next session starts from them. It assumes the family paid what the plan said; nobody confirms each payment. Closing is safe to repeat: if Meko fails halfway, trying again gives the same balances. The month's summary is promoted (`memory_promote`) into the datapack's knowledge as household history. |

### Every part of Meko it uses

| Meko part | Tools | Used for |
|---|---|---|
| Conversations | `conversation_create`, `conversation_add_message` | One conversation per monthly session; every turn logged with the plan and the reasoning behind each line (the decision trace). |
| Memory, private → shared | `memory_add`, `memory_get_all`, `memory_promote` | Facts written by the owning specialist; closed months promoted into shared knowledge as history. |
| Knowledge base | `knowledgebase_upload_document`, `knowledgebase_document_status`, `knowledgebase_search` | The household's documents, quoted in explanations. |
| Search | `context_search` | Finds what the family's first question is about at the start of each session. A bill, goal or loan the question names outright is put first by matching its name in code, because a one-word name can rank low in search. |
| Artifacts | `artifact_put` | Each month's plan as versioned JSON. |
| Token tracking | `track_token_usage` | Every model call (fact extraction) recorded under its conversation. |
| Self-learning | `selflearning_status` | Context quality and what to add next, shown in the app. |
| Datapacks | `datapack_list`, `datapack_create` | The planner finds or creates its own isolated datapack. |

## Measured

No numbers are claimed here yet. The ones measured on 18 December were for an earlier version of the story, so they were removed. [docs/metrics.md](docs/metrics.md) says what `npm run metrics` measures and how to run it.

## Numbers come from code, not the model

The model has one job: turning what the family says into JSON facts. Every fact is checked in code (ranges, dates, months) before it's stored, and anything that fails is dropped and counted. The coordinator funds the month in plain TypeScript in this order: essential bills, loan minimums, what next month needs before its pay arrives, goals due by then, the cash buffer, other must-have goals, extra repayments on expensive loans, "want" goals, then optional bills.

It also walks the account day by day, so no bill is planned before the money for it has arrived:

- Money due before next month's pay is held back this month. What's kept carries over, so the buffer is set aside once.
- If a month is still short, the plan says by how much, on which date, and which pay ends it.
- A bill moves only if the family said its day can move, and the plan shows the old and new dates.
- If a family paper allows equal instalments and that makes the month work, the plan suggests asking for them. It pays in parts only after the family says the other side agreed.

`tests/cash-timing.test.ts` checks the demo's figures against sums worked out by hand, and the same rules on 1,200 random months.

## Run it

```bash
npm install
npm run demo   # the three sessions in the terminal (about a minute on Meko Cloud)
npm run dev    # web app on http://localhost:8110
npm test
```

With no keys set, it uses an in-memory stand-in that follows Meko's rules, and only the scripted lines work. To use Meko and a model, copy `.env.example` to `.env` and set:

- `MEKO_API_KEY`: a `mko_tkn_…` key from Meko Cloud (or a local `meko start`, with `MEKO_MCP_URL=http://127.0.0.1:7777/mcp`)
- `LLM_API_KEY`: any OpenAI-compatible endpoint (default OpenRouter); lets the family type freely. Free models are rate-limited, so the planner retries and, on OpenRouter, falls back to other free models (`LLM_FALLBACK_MODELS`, comma-separated, to change them)

If your Meko account can't create a datapack (some new accounts can't at the moment: [#589](https://github.com/yugabyte/meko/issues/589), [#590](https://github.com/yugabyte/meko/issues/590)), set `MEKO_DATAPACK_ID` to one you already have. The planner only adds to it.

## Notes on Meko

Checked against Meko Cloud in December 2026:
- Every tool call needs a `conversation_id`, including `datapack_list`. The planner opens a setup conversation, then finds or creates its own datapack, `payday-planner-demo`.
- Some failures come back as a normal reply with an `error` field; the client treats those as errors.
- `memory_add` keeps text exactly, but `memory_get_all` doesn't return metadata. Each memory carries its structured fact in a tag at the end of its text (`⟦pp:{...}⟧`), added and removed in `src/meko.ts`.
- `memory_delete_all` deletes one agent's memories, and a large delete can come back `complete: false`, so the client repeats it until nothing is left. Only the measurement script deletes anything, and only in a datapack kept for measurements.
- `memory_get_all` lists the newest memories first, 100 a page. A household's id holds the time it was made, so the planner stops paging once it reaches older ones.
- Meko also learns plain-English memories of its own from what it's given. Recall keeps to the planner's tagged facts and always shows the current version of each one.
- Small documents are indexed as one chunk, titled `Section: <first heading>`, and bullet lines can come back run together; the planner splits them back into sentences before quoting.
- In testing, `context_search` sometimes returned an empty knowledge bucket for a question that `knowledgebase_search` answered from the same document, so explanations use `knowledgebase_search` directly.
- Search covers the whole datapack, so other households can fill the results. Recall drops anything that isn't this household's, then adds matches by name and by word from its own memory.

## Layout

- `src/meko.ts`: `ContextStore`. `MekoStore` talks to Meko's MCP endpoint (JSON-RPC over streamable HTTP); `MemoryStore` is the stand-in.
- `src/profile.ts`: facts ⇄ memories, and rebuilding the household from them (newest per key wins).
- `src/plan.ts`: what's due when, the coordinator, day-by-day balance, what-if comparison.
- `src/team.ts`, `src/notes.ts`: the specialists, and the notes they leave each other.
- `src/planner.ts`: sessions, extraction, memory ownership and sharing, traces, month close, rebuilding months from memory.
- `src/visit.ts`: one visitor's household. `src/household-id.ts`: its id. `src/limits.ts`: daily limits, because Meko's free allowance is one-time.
- `src/story.ts`, `src/household.ts`: the three-session demo.
- `knowledge/`: the household's documents (synthetic), uploaded to the knowledge base.
- `src/server.ts`, `public/index.html`: the web app.

MIT licensed.
