// One visitor's household: its planner and its months, rebuilt from Meko whenever this
// server doesn't have them. Nothing here is the only copy, so a restart loses nothing.
import { HOUSEHOLD } from './household.js';
import type { Llm } from './llm.js';
import type { ContextStore } from './meko.js';
import type { Plan } from './plan.js';
import { Planner, type Session, type Step } from './planner.js';
import { STORY, type StorySession } from './story.js';

export interface OpenMonth {
  session: Session;
  plan?: Plan;
  closed: boolean;
}

/** The month asked for can't open yet. */
export class OutOfOrder extends Error {}

export class Visit {
  readonly planner: Planner;
  private readonly months = new Map<number, OpenMonth>();
  private restored: Promise<void> | null = null;
  private last: Promise<unknown> = Promise.resolve();
  /** What the current turn has done so far; the last one is under way. */
  steps: Step[] = [];

  constructor(readonly id: string, store: ContextStore, llm: Llm | null) {
    this.planner = new Planner(store, HOUSEHOLD, llm, undefined, id);
    this.planner.onStep = (step) => this.steps.push(step);
  }

  /** Runs one job at a time for this household, after its months are back from memory. */
  run<T>(job: () => Promise<T>): Promise<T> {
    const next = this.last.then(async () => {
      this.restored ??= this.restore();
      try {
        await this.restored;
      } catch (e) {
        this.restored = null; // Meko was unreachable: try again on the next request
        throw e;
      }
      return job();
    });
    this.last = next.catch(() => undefined);
    return next;
  }

  private async restore(): Promise<void> {
    for (const { month, plan, closed } of await this.planner.months()) {
      const story = STORY.find((s) => s.month === month);
      if (story) this.months.set(story.number, { session: await this.start(story), plan, closed });
    }
  }

  /** The same session id reconnects to the same Meko conversation. */
  private start(story: StorySession): Promise<Session> {
    return this.planner.startSession(story.number, story.month, story.title);
  }

  /** The months so far, for a page that has just loaded. */
  overview(): { number: number; closed: boolean; plan?: Plan }[] {
    return [...this.months].sort(([a], [b]) => a - b).filter(([, m]) => m.plan).map(([number, { closed, plan }]) => ({ number, closed, plan }));
  }

  month(number: number): OpenMonth | undefined {
    return this.months.get(number);
  }

  /** Opens a month. The ones before it must be planned, and are closed first so it starts from their balances. */
  async open(story: StorySession): Promise<OpenMonth> {
    const known = this.months.get(story.number);
    if (known) return known;
    const earlier = STORY.filter((s) => s.number < story.number);
    const missing = earlier.find((s) => !this.months.get(s.number)?.plan);
    if (missing) throw new OutOfOrder(`Start with "${missing.title}": each month builds on the one before.`);
    for (const s of earlier) {
      const month = this.months.get(s.number)!;
      if (month.closed) continue;
      this.steps.push({ who: 'coordinator', text: `Closing ${s.title.split(':')[0]} and carrying its balances over.` });
      await this.planner.closeMonth(month.session, month.plan!);
      month.closed = true;
    }
    const opened: OpenMonth = { session: await this.start(story), closed: false };
    this.months.set(story.number, opened);
    return opened;
  }
}

/** The households in use. The least recently used are let go: Meko still has them. */
export class Visits {
  private readonly visits = new Map<string, Visit>();
  constructor(private readonly store: ContextStore, private readonly llm: Llm | null, private readonly keep = 200) {}

  /** A household already in use here, without loading it. */
  peek(id: string): Visit | undefined {
    return this.visits.get(id);
  }

  get(id: string): Visit {
    const visit = this.visits.get(id) ?? new Visit(id, this.store, this.llm);
    this.visits.delete(id);
    this.visits.set(id, visit);
    if (this.visits.size > this.keep) this.visits.delete(this.visits.keys().next().value!);
    return visit;
  }
}
