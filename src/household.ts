// The demo household: synthetic, for education and demonstration only. Not financial advice.
//
// The Okafors live in Yaba, Lagos. Ada is paid on the 25th; Tunde freelances
// and his income moves around. Rent is paid yearly in March, school fees each
// term, and two app loans charge monthly interest. The planner meets them in
// session 1 and remembers them in every session after.

import type { FactValue } from './profile.js';

export const HOUSEHOLD = 'okafor-family';

/** What the family tells the planner in the first session, as facts and the words they used. */
export const FIRST_SESSION: { said: string; fact: FactValue }[] = [
  { said: 'Ada: my salary is 450k after tax, it lands on the 25th', fact: { kind: 'income', value: { who: 'Ada', amount: 450_000, day: 25, kind: 'fixed' } } },
  { said: 'Tunde: design jobs bring in about 150k a month, usually mid-month', fact: { kind: 'income', value: { who: 'Tunde', amount: 150_000, day: 15, kind: 'variable' } } },
  { said: 'Food and household shopping is around 120k a month, usually on the 26th once Ada is paid, but the day can move', fact: { kind: 'bill', value: { name: 'Food and household', amount: 120_000, day: 26, months: [], essential: true, movable: true } } },
  { said: 'Prepaid electricity, roughly 30k a month', fact: { kind: 'bill', value: { name: 'Electricity', amount: 30_000, day: 1, months: [], essential: true } } },
  { said: 'Lumen Fibre internet, 12.5k on the 3rd', fact: { kind: 'bill', value: { name: 'Lumen Fibre internet', amount: 12_500, day: 3, months: [], essential: true } } },
  { said: "Ada's FitHub membership, 5k on the 10th", fact: { kind: 'bill', value: { name: 'FitHub gym', amount: 5_000, day: 10, months: [], essential: false } } },
  { said: 'Transport for both of us, about 60k a month, also on the 26th, and that can move too', fact: { kind: 'bill', value: { name: 'Transport', amount: 60_000, day: 26, months: [], essential: true, movable: true } } },
  { said: "Chidi's school fees are 250k a term: January, April and September", fact: { kind: 'bill', value: { name: 'School fees', amount: 250_000, day: 8, months: [1, 4, 9], essential: true } } },
  { said: 'Carbon loan: 300k left, 5% a month, at least 40k on the 28th', fact: { kind: 'debt', value: { lender: 'Carbon', balance: 300_000, monthlyRatePct: 5, minPayment: 40_000, day: 28 } } },
  { said: 'FairMoney: 80k left at 10% a month, minimum 20k on the 5th', fact: { kind: 'debt', value: { lender: 'FairMoney', balance: 80_000, monthlyRatePct: 10, minPayment: 20_000, day: 5 } } },
  { said: 'Rent is 1.8 million, due in March; we have 1.2 million saved', fact: { kind: 'goal', value: { name: 'Rent', target: 1_800_000, saved: 1_200_000, by: '2027-03', priority: 'must' } } },
  { said: "We want a 300k emergency fund; there's 40k in it now", fact: { kind: 'goal', value: { name: 'Emergency fund', target: 300_000, saved: 40_000, by: '2027-12', priority: 'want' } } },
  { said: 'Never let the account drop below 25k before payday', fact: { kind: 'preferences', value: { minBuffer: 25_000 } } },
];
