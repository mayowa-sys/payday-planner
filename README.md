# Payday Planner: the planner that remembers

An entry for YugabyteDB's **ContextCon** hackathon, theme 05 (Financial Planning). It's a household money planner for families paid once a month in Lagos. A coordinator and three specialist agents share one memory in **Meko**, so the planner remembers the family from one month to the next, adapts when life changes, and can show the memories behind every recommendation.

> The household (the Okafors) is synthetic. This is a demonstration, not financial advice.

## What it shows

| Brief asks for | Where |
|---|---|
| Remember the person | Facts are stored as Meko memories with structured metadata. Each session starts with `context_search`, and the planner answers from memory before anything new is said. |
| Specialists sharing one context | Bills, debt and savings agents each write the facts they own to one Meko datapack (`memory_add` with their own `agent_id`) and leave notes on what they pushed for. Every agent plans from that same memory. |
| Adapt to a life event | Session 3: a new job (more pay, a later payday) and a baby on the way. Newer memories replace older ones by key, the old ones stay in Meko as history, and the plan changes. |
| Explain with traces | Every plan line lists the memory IDs behind it. Each turn is logged with `conversation_add_message` (plan + reasoning), and the month's plan is stored with `artifact_put`. Click **why?** on any line. |
| What-if planner | Re-plans with a hypothetical fact without remembering it ("What if Tunde gets no design work?"). |
| Memory carries over 3+ sessions | Closing a month writes what was actually paid into savings and loans back to memory, so the next session starts from the new balances. The month's summary is promoted (`memory_promote`) into the datapack's knowledge as household history. |

## Numbers come from code, not the model

The model has one job: turning what the family says into JSON facts. Every fact is checked in code (ranges, dates, months) before it's stored, and anything that fails is dropped and counted. The coordinator funds the month in plain TypeScript in this order: essential bills, loan minimums, must-have goals, the cash buffer, extra repayments on expensive loans, "want" goals, then optional bills. When money runs short, it says by how much and lists the real ways to close the gap, with amounts.

## Run it

```bash
npm install
npm run demo   # the three sessions in the terminal (about a minute on Meko Cloud)
npm run dev    # web app on http://localhost:8110
npm test
```

With no keys set, it uses an in-memory stand-in that follows Meko's rules, and only the scripted lines work. To use Meko and a model, copy `.env.example` to `.env` and set:

- `MEKO_API_KEY`: a `mko_tkn_…` key from Meko Cloud (or a local `meko start`, with `MEKO_MCP_URL=http://127.0.0.1:7777/mcp`)
- `LLM_API_KEY`: any OpenAI-compatible endpoint (default OpenRouter); lets the family type freely

## Notes on Meko

Checked against Meko Cloud in December 2026:
- Every tool call needs a `conversation_id`, including `datapack_list`. The planner opens a setup conversation, then finds or creates its own datapack, `payday-planner-demo`.
- Some failures come back as a normal reply with an `error` field; the client treats those as errors.
- `memory_add` keeps text exactly, but `memory_get_all` doesn't return metadata. Each memory carries its structured fact in a tag at the end of its text (`⟦pp:{...}⟧`), added and removed in `src/meko.ts`.
- `memory_delete_all` only deletes one agent's memories per call. The demo clears its own datapack (agent by agent) at the start of each run and on **Start over**, so the household starts fresh. It never clears a datapack given by `MEKO_DATAPACK_ID`.
- Meko also learns plain-English memories of its own from what it's given. Recall keeps to the planner's tagged facts and always shows the current version of each one.
- Each demo run tags its memories with a run id, as a second guard against mixing runs.

## Layout

- `src/meko.ts`: `ContextStore`. `MekoStore` talks to Meko's MCP endpoint (JSON-RPC over streamable HTTP); `MemoryStore` is the stand-in.
- `src/profile.ts`: facts ⇄ memories, and rebuilding the household from them (newest per key wins).
- `src/plan.ts`: the specialists, the coordinator, gap suggestions, what-if comparison.
- `src/planner.ts`: sessions, extraction, memory ownership and sharing, traces, month close.
- `src/story.ts`, `src/household.ts`: the three-session demo.
- `src/server.ts`, `public/index.html`: the web app.

MIT licensed.
