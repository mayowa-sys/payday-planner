// One household per visitor. The id is the only key to it, so it can't be guessed: 128 random bits.
// It starts with the time it was made, so a restart knows how far back in Meko to look.
import { randomBytes } from 'node:crypto';

export const newHouseholdId = (now = Date.now()): string => `${now.toString(36)}-${randomBytes(16).toString('hex')}`;

export const isHouseholdId = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-z]{8}-[0-9a-f]{32}$/.test(x);

/** Nothing about this household is older than this. An hour's slack covers clocks that disagree. */
export const bornAt = (id: string): number | undefined => (isHouseholdId(id) ? parseInt(id.slice(0, 8), 36) - 3_600_000 : undefined);
