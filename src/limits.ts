// Meko's free allowance is one-time, so one visitor must not be able to use it up.
//
// Everything that counts against it is counted here, per visitor and for the whole site, and
// starts again each day. Writes are checked before a request begins, so none stops halfway.
// Searches are checked one by one, because the planner can manage without them.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ContextStore, Passage } from './meko.js';

export interface Use {
  /** Context and knowledge base searches. */
  searches: number;
  /** Conversation turns saved. */
  turns: number;
  /** Memories added. */
  memories: number;
}

export interface Limits {
  visitor: Use;
  site: Use;
}

/**
 * One play of the three sessions takes about 5 searches, 3 turns and 39 memories, so a visitor gets
 * about five a day. The counts live in this process, so a restart sets them back to zero.
 */
export const DAILY: Limits = {
  visitor: { searches: 25, turns: 25, memories: 220 },
  site: { searches: 100, turns: 120, memories: 1_200 },
};

export class LimitReached extends Error {}

const KINDS: Record<keyof Use, string> = { searches: 'searches', turns: 'messages', memories: 'saved facts' };

export class Meter {
  private day = '';
  private site: Use = { searches: 0, turns: 0, memories: 0 };
  private readonly visitors = new Map<string, Use>();
  private readonly caller = new AsyncLocalStorage<string>();

  constructor(
    private readonly limits: Limits | false = DAILY,
    private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
  ) {}

  /** Runs `job` with everything it uses counted against `visitor`. */
  as<T>(visitor: string, job: () => Promise<T>): Promise<T> {
    return this.caller.run(visitor, job);
  }

  private used(): { visitor: Use; site: Use } {
    const today = this.today();
    if (today !== this.day) {
      this.day = today;
      this.site = { searches: 0, turns: 0, memories: 0 };
      this.visitors.clear();
    }
    const who = this.caller.getStore() ?? 'unknown';
    let visitor = this.visitors.get(who);
    if (!visitor) this.visitors.set(who, (visitor = { searches: 0, turns: 0, memories: 0 }));
    return { visitor, site: this.site };
  }

  /** Throws when today's limit for one of these is used up. */
  check(...kinds: (keyof Use)[]): void {
    if (!this.limits) return;
    const { visitor, site } = this.used();
    for (const kind of kinds) {
      if (visitor[kind] >= this.limits.visitor[kind]) throw new LimitReached(`You've reached today's limit of ${KINDS[kind]} for this free demo. It starts again tomorrow, or you can run the planner yourself: see the README.`);
      if (site[kind] >= this.limits.site[kind]) throw new LimitReached(`The demo has reached today's limit of ${KINDS[kind]} for everyone. It starts again tomorrow, or you can run the planner yourself: see the README.`);
    }
  }

  count(kind: keyof Use): void {
    const { visitor, site } = this.used();
    visitor[kind]++;
    site[kind]++;
  }
}

/** The same store, with its use counted, and each question to the household's papers asked only once. */
export function metered(store: ContextStore, meter: Meter): ContextStore {
  // Every household has the same papers and they don't change while the server runs.
  const papers = new Map<string, Promise<Passage[]>>();
  const own: Partial<ContextStore> = {
    contextSearch: async (q) => {
      meter.check('searches');
      meter.count('searches');
      return store.contextSearch(q);
    },
    searchKnowledge: async (q) => {
      const known = papers.get(q.query);
      if (known) return known;
      meter.check('searches');
      meter.count('searches');
      const found = store.searchKnowledge(q);
      papers.set(q.query, found);
      // An empty answer may only mean Meko is still indexing, so ask again next time.
      found.then((p) => p.length || papers.delete(q.query), () => papers.delete(q.query));
      return found;
    },
    addMemory: async (m) => {
      meter.count('memories');
      return store.addMemory(m);
    },
    addMessage: async (m) => {
      meter.count('turns');
      return store.addMessage(m);
    },
  };
  return new Proxy(store, {
    get(target, key) {
      const mine = own[key as keyof ContextStore];
      if (mine) return mine;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
