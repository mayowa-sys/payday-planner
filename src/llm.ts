// The planner's one use of a model: turning what a person says into checked facts.

import type { FactValue } from './profile.js';

export interface LlmReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export interface Llm {
  complete(system: string, user: string): Promise<LlmReply>;
}

/** Any OpenAI-compatible chat endpoint (OpenRouter, Groq, Gemini's OpenAI API, a local model). */
export class OpenAiCompatibleLlm implements Llm {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /** Tried in order when the main model is busy (OpenRouter's `models` routing). */
    private readonly fallbacks: string[] = [],
    private readonly retryDelaysMs: number[] = [2000, 6000],
  ) {}

  async complete(system: string, user: string): Promise<LlmReply> {
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    if (this.fallbacks.length) body.models = [this.model, ...this.fallbacks];
    // Free models are rate-limited (HTTP 429) and sometimes briefly down (5xx): wait and try again.
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
      });
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < this.retryDelaysMs.length) {
        await new Promise((r) => setTimeout(r, this.retryDelaysMs[attempt]));
        continue;
      }
      if (!response.ok) throw new Error(`The model answered HTTP ${response.status}.`);
      const data = (await response.json()) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        text: data.choices?.[0]?.message?.content ?? '',
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        model: data.model ?? this.model,
      };
    }
  }
}

/** Plays back fixed replies: tests and the offline demo. */
export class ScriptedLlm implements Llm {
  readonly calls: { system: string; user: string }[] = [];
  constructor(private readonly replies: string[]) {}
  async complete(system: string, user: string): Promise<LlmReply> {
    this.calls.push({ system, user });
    return { text: this.replies.shift() ?? '[]', inputTokens: 0, outputTokens: 0, model: 'scripted' };
  }
}

export const EXTRACT_SYSTEM = `You turn what a household says about its money into JSON facts for a planner. Today is {today}.
Reply with ONLY a JSON array (no prose). Each item is one of:
{"kind":"income","value":{"who":string,"amount":naira,"day":1-31,"kind":"fixed"|"variable"}}
{"kind":"bill","value":{"name":string,"amount":naira,"day":1-31,"months":[1-12...] or [] for monthly,"essential":boolean,"movable"?:true,"split"?:{"month":"YYYY-MM","days":[1-31...]}}}
{"kind":"debt","value":{"lender":string,"balance":naira,"monthlyRatePct":number,"minPayment":naira,"day":1-31}}
{"kind":"goal","value":{"name":string,"target":naira,"saved":naira,"by":"YYYY-MM","priority":"must"|"want"}}
{"kind":"preferences","value":{"minBuffer"?:naira,"putFirst"?:[string]}}
{"kind":"cash","value":{"amount":naira,"month":"YYYY-MM"}}
{"kind":"event","value":{"what":string,"month":"YYYY-MM"}}
{"kind":"ended","value":{"key":"bill:<name-slug>"|"debt:<lender-slug>"|"goal:<name-slug>"|"income:<who-slug>"}}
Rules: amounts are whole naira ("450k" = 450000, "1.8 million" = 1800000). Use the names already known when the person refers to them: {known}.
A loan "paid off" is a debt with balance 0. A changed salary is a new income fact for the same person. A life event (new job, baby, move) is an event plus the facts it changes.
"movable" only when they say the day can change. "split" only when the payee has already agreed to equal parts in that month. "cash" is what is in the account at the start of a month.
Only include what the person actually said. If nothing is a fact, reply [].`;

/** Checks one fact from the model; returns null if anything is off. Numbers never pass unchecked. */
export function checkFact(raw: unknown): FactValue | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, value } = raw as { kind?: unknown; value?: Record<string, unknown> };
  if (!value || typeof value !== 'object') return null;
  const naira = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e10;
  const day = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 31;
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 80;
  const month = (v: unknown) => typeof v === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(v);
  switch (kind) {
    case 'income':
      return text(value.who) && naira(value.amount) && day(value.day) && (value.kind === 'fixed' || value.kind === 'variable')
        ? { kind, value: { who: String(value.who).trim(), amount: Math.round(value.amount as number), day: value.day as number, kind: value.kind } }
        : null;
    case 'bill': {
      const months = Array.isArray(value.months) ? value.months : [];
      const parts = value.split as { month?: unknown; days?: unknown } | null | undefined;
      const split = parts && month(parts.month) && Array.isArray(parts.days) && parts.days.length >= 2 && parts.days.length <= 4 && parts.days.every(day) && new Set(parts.days).size === parts.days.length
        ? { month: parts.month as string, days: [...(parts.days as number[])].sort((a, b) => a - b) }
        : null;
      if (parts && !split) return null;
      return text(value.name) && naira(value.amount) && day(value.day) && months.every((m) => Number.isInteger(m) && m >= 1 && m <= 12)
        ? { kind, value: { name: String(value.name).trim(), amount: Math.round(value.amount as number), day: value.day as number, months: months as number[], essential: value.essential !== false, ...(value.movable === true && { movable: true }), ...(split && { split }) } }
        : null;
    }
    case 'debt':
      return text(value.lender) && naira(value.balance) && naira(value.minPayment) && day(value.day) && typeof value.monthlyRatePct === 'number' && value.monthlyRatePct >= 0 && value.monthlyRatePct <= 50
        ? { kind, value: { lender: String(value.lender).trim(), balance: Math.round(value.balance as number), monthlyRatePct: value.monthlyRatePct, minPayment: Math.round(value.minPayment as number), day: value.day as number } }
        : null;
    case 'goal':
      return text(value.name) && naira(value.target) && naira(value.saved) && month(value.by) && (value.priority === 'must' || value.priority === 'want')
        ? { kind, value: { name: String(value.name).trim(), target: Math.round(value.target as number), saved: Math.round(value.saved as number), by: value.by as string, priority: value.priority } }
        : null;
    case 'preferences': {
      const out: { minBuffer?: number; putFirst?: string[] } = {};
      if (value.minBuffer !== undefined) {
        if (!naira(value.minBuffer)) return null;
        out.minBuffer = Math.round(value.minBuffer as number);
      }
      if (value.putFirst !== undefined) {
        if (!Array.isArray(value.putFirst) || !value.putFirst.every(text)) return null;
        out.putFirst = (value.putFirst as string[]).map((s) => s.trim());
      }
      return Object.keys(out).length ? { kind, value: out } : null;
    }
    case 'cash':
      return naira(value.amount) && month(value.month) ? { kind, value: { amount: Math.round(value.amount as number), month: value.month as string } } : null;
    case 'event':
      return text(value.what) && month(value.month) ? { kind, value: { what: String(value.what).trim(), month: value.month as string } } : null;
    case 'ended':
      return typeof value.key === 'string' && /^(bill|debt|goal|income):[a-z0-9-]+$/.test(value.key) ? { kind, value: { key: value.key } } : null;
    default:
      return null;
  }
}

/** Pulls the JSON array out of a reply that may wrap it in prose or a code fence. */
export function parseFacts(text: string): { facts: FactValue[]; rejected: number } {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) return { facts: [], rejected: 0 };
  let items: unknown[];
  try {
    items = JSON.parse(text.slice(start, end + 1)) as unknown[];
  } catch {
    return { facts: [], rejected: 1 };
  }
  const facts = items.map(checkFact);
  return { facts: facts.filter((f): f is FactValue => f !== null), rejected: facts.filter((f) => f === null).length };
}
