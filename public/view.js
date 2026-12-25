// What the page works out from a plan before drawing it. No page access here, so the tests can check it.

export const naira = (n) => (n < 0 ? '−' : '') + '₦' + Math.abs(Math.round(n)).toLocaleString('en-NG');
export const short = (n) => (n >= 1e6 ? '₦' + +(n / 1e6).toFixed(2) + 'm' : n >= 1e3 ? '₦' + +(n / 1e3).toFixed(1) + 'k' : '₦' + n);
export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthOf = (date) => MONTHS[Number(date.slice(5, 7)) - 1];
export const monthYear = (date) => `${monthOf(date)} ${date.slice(0, 4)}`;
export const dayOf = (date) => Number(date.slice(8));
export const dayMonth = (date) => `${dayOf(date)} ${monthOf(date)}`;
export const ord = (d) => d + (d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th');
export const daysIn = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

/** Money that stays in the account: next month's bills and the family's floor. */
export const isKept = (line) => line.kind === 'hold' || line.kind === 'buffer';
/** Lines the family can't choose to skip. */
export const isMust = (line) => !['extraDebt', 'wantGoal', 'optionalBill'].includes(line.kind);

/** The pays the plan counts, in order. */
export const pays = (plan) =>
  plan.income
    .filter((i) => i.counted > 0)
    .map((i) => ({ who: i.who, amount: i.counted, day: Math.min(i.day, daysIn(plan.month)) }))
    .sort((a, b) => a.day - b.day);

const sum = (list) => list.reduce((total, x) => total + x.amount, 0);

/** What the account holds at the end of each day, if the plan is followed. */
export function ledger(plan) {
  const income = pays(plan);
  const out = plan.lines.filter((l) => !isKept(l) && l.amount > 0);
  let balance = plan.opening;
  return Array.from({ length: daysIn(plan.month) }, (_, i) => {
    const day = i + 1;
    const landed = income.filter((p) => p.day === day);
    const paid = out.filter((l) => dayOf(l.date) === day);
    balance += sum(landed) - sum(paid);
    return { day, balance, landed, paid };
  });
}

/** The plan as the family lives it: each pay, what it covers, and what is left when the next one lands. */
export function byPayday(plan) {
  const starts = [];
  for (const p of pays(plan)) {
    const same = starts.find((s) => s.day === p.day);
    if (same) {
      same.who.push(p.who);
      same.amount += p.amount;
    } else starts.push({ day: p.day, who: [p.who], amount: p.amount });
  }
  if (starts[0]?.day !== 1) starts.unshift({ day: 1, who: [], amount: 0 });
  const lines = plan.lines.filter((l) => !isKept(l)).sort((a, b) => a.date.localeCompare(b.date));
  let balance = plan.opening;
  return starts
    .map((s, i) => {
      const until = starts[i + 1]?.day ?? Infinity;
      const mine = lines.filter((l) => dayOf(l.date) >= s.day && dayOf(l.date) < until);
      balance += s.amount - sum(mine);
      return { ...s, lines: mine, left: balance, until: until === Infinity ? null : until };
    })
    .filter((g, i) => i > 0 || g.who.length || g.lines.length || plan.opening);
}

/** What the plan leaves in the account at the end of the month. */
export const kept = (plan) => [...plan.lines.filter((l) => isKept(l) && (l.amount > 0 || l.wanted > 0))];

/** The month in one sentence, and the one after it. */
export function headline(plan) {
  const month = monthOf(plan.month);
  const hold = plan.lines.find((l) => l.kind === 'hold');
  const next = hold?.name.replace(/^Held for |'s bills$/g, '');
  const due = plan.lines.filter((l) => l.kind === 'dueGoal');
  const late = due.filter((l) => l.amount < l.wanted);
  const assumed = plan.assumed ? ` This counts on ${naira(plan.opening)} already being in the account on 1 ${month}.` : '';
  if (plan.shortfall > 0) return { bad: true, title: `${month} is ${naira(plan.shortfall)} short`, detail: `Pay doesn't cover the bills and loan minimums.${assumed}` };
  if (plan.short) return { bad: true, title: `${month} runs ${naira(plan.short.amount)} short`, detail: `That happens on ${dayMonth(plan.short.date)}.${assumed}` };
  if (late.length) return { bad: true, title: `${month}'s bills are covered`, detail: `But ${late.map((l) => `${l.name} is ${naira(l.wanted - l.amount)} short`).join(' and ')}.${assumed}` };
  if (hold && hold.amount < hold.wanted) return { bad: true, title: `${month}'s bills are covered`, detail: `But ${next} will start ${naira(hold.wanted - hold.amount)} short.${assumed}` };
  const saved = due.map((l) => l.name).join(' and ');
  return {
    bad: false,
    title: `${month}'s bills are covered${saved ? `, and ${saved.toLowerCase()} is fully saved` : ''}`,
    detail: `${hold && hold.amount ? `${naira(hold.amount)} stays back for ${next}.` : ''}${assumed}`.trim(),
  };
}

/** The first sentence, and the rest. */
export function lead(text) {
  const m = /^(.+?[.?!])\s+(.+)$/s.exec(text);
  return m ? { first: m[1], rest: m[2] } : { first: text, rest: '' };
}

/** "Fact (what the family said)" as its two parts. The words are the last bracket: a fact can end in one of its own, such as "(must)". */
export function spoken(text) {
  const m = /^(.*) \(([^()]*)\)$/s.exec(text) ?? /^(.*?) \((.*)\)$/s.exec(text);
  return m ? { fact: m[1], said: m[2] } : { fact: text, said: '' };
}

/** One fact as a name and what is known about it. `nameOf` gives a dropped item's name. */
export function describe(fact, nameOf = (key) => key) {
  const v = fact.value;
  switch (fact.kind) {
    case 'income': return { name: v.who, detail: v.amount ? `${naira(v.amount)} on the ${ord(v.day)}${v.kind === 'variable' ? ', varies' : ''}` : 'No pay' };
    case 'bill': {
      const when = v.months?.length ? ` in ${v.months.map((m) => MONTHS[m - 1].slice(0, 3)).join(', ')}` : '';
      const parts = v.split ? `, in ${v.split.days.length} parts in ${monthOf(v.split.month)}` : '';
      return { name: v.name, detail: `${naira(v.amount)} on the ${ord(v.day)}${when}${parts}${v.essential ? '' : ', optional'}` };
    }
    case 'debt': return { name: v.lender, detail: v.balance === 0 ? 'Paid off' : `${naira(v.balance)} left at ${v.monthlyRatePct}% a month` };
    case 'goal': return { name: v.name, detail: `${naira(v.saved)} of ${naira(v.target)} by ${monthYear(v.by)}`, part: v.target ? v.saved / v.target : 0 };
    case 'preferences': {
      const rules = [v.minBuffer !== undefined ? `Never go below ${naira(v.minBuffer)}` : '', v.putFirst?.length ? `Put ${v.putFirst.join(' and ').toLowerCase()} first` : ''].filter(Boolean);
      return { name: rules.join('. '), detail: '' };
    }
    case 'cash': return { name: 'In the account', detail: `${naira(v.amount)} when ${monthOf(v.month)} began` };
    case 'event': return { name: v.what, detail: monthYear(v.month) };
    case 'ended': return { name: nameOf(v.key), detail: 'Dropped' };
  }
  return { name: '', detail: '' };
}

/** The facts that hold now, each with the ones it replaced. Events add up; a rule only replaces the same rule. */
export function current(facts) {
  const now = new Map();
  for (const m of facts) {
    const { key, fact } = m.metadata;
    const target = fact.kind === 'ended' ? fact.value.key : key === 'preferences' ? `rule:${Object.keys(fact.value).sort()}` : key.startsWith('event:') ? m.id : key;
    const before = now.get(target);
    now.set(target, { memory: m, was: before ? [before.memory, ...before.was] : [] });
  }
  return [...now.values()];
}
