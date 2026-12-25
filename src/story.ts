// The demo: three sessions with the Okafors, a month apart.
//
// 1. December: the planner meets the family and sees that January's school fee
//    falls due before January's pay. Paid whole, it would leave 7.5k, and they
//    never want less than 25k. The school's own paper allows two halves, so the
//    plan holds back what January then needs and says to write to the school now.
// 2. January: the school agreed, and the money held in December covers the bills.
//    They drop the gym and ask to put rent first, and learn neither moves money.
// 3. February: Ada starts a new job and a baby is on the way. The new pay
//    completes the rent and starts the baby fund, but lands later, so the food
//    shopping has to move.
//
// Facts are given here so the demo runs without a model; with a model key the
// planner extracts the same facts from the words alone.

import { FIRST_SESSION } from './household.js';
import type { FactValue } from './profile.js';

export interface Turn {
  said: string;
  /** Each fact with the words it came from (defaults to the whole turn). */
  facts: (FactValue | { fact: FactValue; said: string })[];
}

export interface StorySession {
  number: number;
  month: string;
  title: string;
  /** What the family asks first: answered from memory before anything new is said. */
  opener: string;
  turns: Turn[];
  /** A line the family asks "why?" about. */
  why?: string;
  whatIf?: { question: string; facts: FactValue[] };
}

export const STORY: StorySession[] = [
  {
    number: 1,
    month: '2026-12',
    title: 'December: meeting the Okafors',
    opener: 'Hi, we want help planning our money around payday.',
    turns: [{ said: FIRST_SESSION.map((f) => f.said).join('. '), facts: FIRST_SESSION }],
    why: 'FairMoney extra repayment',
  },
  {
    number: 2,
    month: '2027-01',
    title: 'January: school fees month',
    opener: 'It is January. What do you remember about our rent and loans?',
    turns: [
      {
        said: "The school agreed: half on the 8th, half on the 22nd. We've cancelled Ada's FitHub membership for now. And please put rent first, it's the one thing we can't miss.",
        facts: [
          { kind: 'bill', value: { name: 'School fees', amount: 250_000, day: 8, months: [1, 4, 9], essential: true, split: { month: '2027-01', days: [8, 22] } } },
          { kind: 'ended', value: { key: 'bill:fithub-gym' } },
          { kind: 'preferences', value: { putFirst: ['Rent'] } },
        ],
      },
    ],
    why: 'School fees',
  },
  {
    number: 3,
    month: '2027-02',
    title: 'February: a new job and a baby on the way',
    opener: 'Big news this month. Remind us where rent and the loans stand?',
    turns: [
      {
        said: "Ada started a new job: 600k after tax, paid on the 28th from this month. And we're expecting a baby in July, so we need 400k for baby things by June.",
        facts: [
          { kind: 'event', value: { what: 'Ada started a new job', month: '2027-02' } },
          { kind: 'income', value: { who: 'Ada', amount: 600_000, day: 28, kind: 'fixed' } },
          { kind: 'event', value: { what: 'Baby due in July', month: '2027-02' } },
          { kind: 'goal', value: { name: 'Baby things', target: 400_000, saved: 0, by: '2027-06', priority: 'must' } },
        ],
      },
    ],
    why: 'FairMoney',
    whatIf: {
      question: 'What if Tunde gets no design work in February?',
      facts: [{ kind: 'income', value: { who: 'Tunde', amount: 0, day: 15, kind: 'variable' } }],
    },
  },
];
