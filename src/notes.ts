// What the specialists tell each other. Each note is a memory in Meko: a sentence anyone can
// read, with its figures as data so the next specialist can act on it.
import type { Memory } from './meko.js';
import type { AgentId } from './plan.js';
import type { Naira } from './profile.js';

/** A bill a document allows to be paid in equal parts. */
export interface Split {
  bill: string;
  days: number[];
  /** What the document asks for, in its own words. */
  condition: string;
  source: string;
  says: string;
}

export interface HoldNote {
  topic: 'hold';
  /** Keep this much at the end of the month: next month's bills run ahead of its pay by this much, on `day`. */
  amount: Naira;
  day: number;
  forMonth: string;
  /** The amount counts on this bill being paid in parts. Otherwise the account goes down to `whole.left` on `whole.day`; below zero, it is short. */
  split?: Split;
  whole?: { amount: Naira; left: Naira; day: number };
  /** Bills whose day can move that come before next month's pay, and what covering them would add. */
  late?: { names: string[]; day: number; payday: number; more: Naira };
  /** Parts that would keep this month above zero, when a bill comes before the money for it. */
  now?: Split;
}

export interface ExtraNote {
  topic: 'extra';
  lender: string | null;
  amount: Naira;
  /** What was free for the loan until the hold came first. */
  cut: Naira;
}

export interface GoalsNote {
  topic: 'goals';
  asks: { goal: string; amount: Naira }[];
}

export type NoteData = HoldNote | ExtraNote | GoalsNote;

export interface Note<D extends NoteData = NoteData> {
  /** The memory id. */
  id: string;
  agent: AgentId;
  text: string;
  data: D;
  /** Memory ids this note rests on: facts, and the notes its writer read. */
  because: string[];
}

export function noteOf<T extends NoteData['topic']>(notes: Note[], topic: T): Note<Extract<NoteData, { topic: T }>> | undefined {
  return notes.find((n) => n.data.topic === topic) as Note<Extract<NoteData, { topic: T }>> | undefined;
}

/** The team's notes for a month, the newest for each topic. `memories` are oldest first. */
export function notesFor(memories: Memory[], month: string): Note[] {
  const latest = new Map<string, Note>();
  for (const m of memories) {
    const meta = m.metadata;
    const note = meta?.note as { data: NoteData; because: string[] } | undefined;
    if (meta?.app !== 'payday-planner-note' || meta.month !== month || !note) continue;
    latest.set(note.data.topic, { id: m.id, agent: m.agentId as AgentId, text: m.text, ...note });
  }
  return [...latest.values()];
}
