// The page: one screen before a month is planned (what it remembers, what is new) and one after (the plan, and why).
import { byPayday, current, dayMonth, dayOf, describe, headline, isKept, isMust, kept, lead, ledger, monthOf, naira, ord, short, spoken } from './view.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const TEAM = {
  'bills-agent': { name: 'Bills agent', cls: 'bills', job: "Finds what's due before the next pay lands" },
  'debt-agent': { name: 'Debt agent', cls: 'debt', job: 'Watches the loans and what each one costs' },
  'savings-agent': { name: 'Savings agent', cls: 'savings', job: 'Works out what rent and other goals can get' },
  coordinator: { name: 'Coordinator', cls: 'coordinator', job: 'Reads their notes and funds the month day by day' },
};
const AREA = { bills: 'Bills', debt: 'Loans', savings: 'Savings' };
const who = (agent) => `<span class="who ${TEAM[agent]?.cls ?? ''}">${esc(TEAM[agent]?.name ?? agent)}</span>`;

let info;
/** This visitor's household: kept in the page's address, and in this browser for the plain link. */
let household;
/** Each month's plan, what was remembered when it opened, and what was said. */
let months = {};
/** The month on screen. */
let shown = null;
let tab = 'plan';
let memory = null;
let busy = false;

const saved = {
  read() { try { return localStorage.getItem('household') || undefined; } catch { return undefined; } },
  save(id) { try { localStorage.setItem('household', id); } catch { /* private window: the address still has it */ } },
};
const inAddress = () => /^#h=(.+)$/.exec(location.hash)?.[1];
const story = (n) => info.story.find((s) => s.number === n);
const place = () => (info.kind === 'meko' ? 'Meko' : 'its memory');
const month = (n) => (months[n] ??= { talk: [], why: new Map() });

async function call(path, body) {
  const r = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify({ household, ...body }) })
    .catch(() => { throw new Error("The planner can't be reached. Check your connection and try again."); });
  const data = await r.json().catch(() => ({ error: 'The planner is waking up. Try again in a few seconds.' }));
  if (!r.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: r.status });
  return data;
}

/* ---------- messages ---------- */
let retry = null;
function fail(e, again, label = 'Try again') {
  // Trying again today can't get past a daily limit.
  retry = e.status === 429 ? null : again;
  $('alert').innerHTML = `<span>${esc(e.message)}</span>${retry ? `<button class="plain" data-act="retry">${label}</button>` : ''}`;
}
const clear = () => { $('alert').innerHTML = ''; };
let undo = null;
let toastTimer;
function toast(text, action, fn) {
  undo = fn;
  $('toast').innerHTML = `${esc(text)}<button data-act="undo">${esc(action)}</button>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').innerHTML = ''; }, 10_000);
}

/* ---------- waiting ---------- */
/** Runs a slow job. If it takes a moment, the screen shows what the agents are doing, as the server reports it. */
async function working(title, job) {
  busy = true;
  document.body.classList.add('busy');
  const started = Date.now();
  let drawn = '', over = false;
  const draw = (steps) => {
    if (over) return;
    const list = steps.length ? steps : [{ who: 'coordinator', text: 'Getting started.' }];
    const html = `<div class="work"><h1>${esc(title)}</h1><ol>${list.map((s, i) => `<li class="${i === list.length - 1 ? 'now' : ''}"><span class="who">${esc(TEAM[s.who]?.name ?? s.who)}</span><p>${esc(s.text)}</p></li>`).join('')}</ol>${Date.now() - started > 15_000 ? '<p>This runs on a free server, so it can take up to a minute.</p>' : ''}</div>`;
    if (html !== drawn) { if (!drawn) scrollTo(0, 0); $('stage').innerHTML = drawn = html; }
  };
  const poll = async () => {
    while (!over) {
      await new Promise((r) => setTimeout(r, drawn ? 700 : 300));
      if (over) return;
      const { steps } = await call('/api/progress', {}).catch(() => ({ steps: [] }));
      if (steps.length || !drawn) draw(steps);
    }
  };
  poll();
  try { return await job(); } finally {
    over = true;
    busy = false;
    document.body.classList.remove('busy');
  }
}

/* ---------- moving between months ---------- */
function renderMonths() {
  $('months').innerHTML = `<ol>${info.story.map((s) => {
    const [name, about] = s.title.split(': ');
    const planned = months[s.number]?.plan;
    const locked = info.story.some((x) => x.number < s.number && !months[x.number]?.plan);
    return `<li><button data-act="month" data-n="${s.number}" class="${shown === s.number ? 'on' : planned ? 'done' : ''}" ${shown === s.number ? 'aria-current="step"' : ''} ${locked ? `disabled title="Plan ${esc(monthOf(story(s.number - 1).month))} first"` : ''}><b>${esc(name)}</b><span>${esc(about.replace(/^./, (c) => c.toUpperCase()))}</span></button></li>`;
  }).join('')}</ol>`;
  $('reset').hidden = !Object.values(months).some((m) => m.plan);
}

/** Opens a month: its plan if it has one, else what the memory holds and what is new. */
async function open(n) {
  if (busy) return;
  clear();
  const m = month(n);
  if (!m.plan && !m.recall && n > 1) {
    const before = shown;
    shown = n;
    renderMonths();
    try {
      m.recall = await working(`Opening ${monthOf(story(n).month)}`, () => call('/api/recall', { session: n, query: story(n).opener }));
      for (const x of info.story) if (x.number < n && months[x.number]) months[x.number].closed = true;
    } catch (e) {
      shown = before;
      show();
      return fail(e, () => open(n));
    }
  }
  shown = n;
  tab = 'plan';
  show();
}

/** Draws the current month and puts the reader at its start. */
function show() {
  renderMonths();
  if (months[shown]?.plan) renderPlan(); else renderNews();
  scrollTo(0, 0);
  $('stage').querySelector('h1')?.focus({ preventScroll: true });
}

async function tell(said) {
  if (busy || !said) return;
  clear();
  const n = shown, m = month(n), before = m.plan;
  try {
    const r = await working(`Planning ${monthOf(story(n).month)}`, () => call('/api/tell', { session: n, said }));
    m.talk.push({ said, stored: r.stored, remarks: r.remarks ?? [], rejected: r.rejected });
    m.plan = r.plan;
    m.why = new Map();
    // A second message in the same month: mark what it moved.
    m.before = before ? new Map(before.lines.map((l) => [l.name, l.amount])) : null;
    memory = null;
    tab = 'plan';
    show();
  } catch (e) {
    show();
    const box = $('stage').querySelector('textarea');
    if (box && !story(n).turns.some((t) => t.said === said)) { box.value = said; box.closest('.own')?.removeAttribute('hidden'); }
    fail(e, () => tell(said));
  }
}

/* ---------- before a month is planned ---------- */
const lines = (said) => said.split(/(?<=[.!?])\s+/).map((x) => x.replace(/\.$/, ''));
const saidList = (said) => {
  const list = lines(said);
  return `<ul class="said ${list.length > 6 ? 'fold' : ''}">${list.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${list.length > 6 ? `<button class="link" data-act="unfold">Show all ${list.length}</button>` : ''}`;
};
const ownWords = () => (info.model
  ? `<button class="link" data-act="own">Or use your own words</button><div class="own" hidden><textarea id="own" aria-label="Your own words" maxlength="2000"></textarea><button class="plain" data-act="tell-own">Tell the planner</button><p class="note">Use made-up details. What you type goes to an AI model and stays in the demo's memory.</p></div>`
  : '');

/** What came back for the question: the facts first, then the notes the agents left each other. */
function knew(list) {
  const facts = list.filter((m) => m.metadata?.fact), notes = list.filter((m) => !m.metadata?.fact);
  return `<ul class="knew">${facts.map((m) => { const d = describe(m.metadata.fact, nameOf); return `<li><b>${esc(d.name)}</b>${d.detail ? `<span>${esc(d.detail)}</span>` : ''}</li>`; }).join('')}</ul>
    ${notes.length ? `<h3 class="left-by">Notes its agents left last month</h3><ul class="knew notes">${notes.map((m) => `<li>${who(m.agentId)}<span>${esc(spoken(m.text).fact)}</span></li>`).join('')}</ul>` : ''}`;
}

function renderNews() {
  const s = story(shown);
  const name = monthOf(s.month);
  const said = s.turns[0].said;
  if (shown === 1) {
    $('stage').innerHTML = `<div class="news"><section>
        <h1 tabindex="-1">A money plan that remembers your family</h1>
        <p>Meet the Okafors in Lagos: two paydays, two loans, and rent and school fees on the way. Follow them for three months. They only ever say what changed.</p>
        <button class="go" data-act="tell">Plan their ${name}</button>
        <ul class="team">${Object.entries(TEAM).map(([id, t]) => `<li>${who(id)}<span>${esc(t.job)}</span></li>`).join('')}</ul>
      </section>
      <section class="card"><h2>What they say in ${name}</h2>${saidList(said)}${ownWords()}</section></div>`;
    return;
  }
  const { memory: list = [], searched } = months[shown].recall ?? {};
  $('stage').innerHTML = `<div class="news"><section>
      <h1 tabindex="-1">${name}, and it already knows</h1>
      <p class="asked">“${esc(s.opener)}”</p>
      ${list.length ? knew(list) : '<p>Nothing matched that question.</p>'}
      ${searched ? '' : `<p class="note">The memory search wasn't available, so these were matched by name.</p>`}
    </section>
    <section class="card"><h2>What's new in ${name}</h2>${saidList(said)}<button class="go wide" data-act="tell">Tell the planner</button>${ownWords()}</section></div>`;
}

/* ---------- the planned month ---------- */
function renderPlan() {
  const m = months[shown], s = story(shown), plan = m.plan;
  const next = story(shown + 1), last = m.talk.at(-1);
  const talk = m.talk.length
    ? m.talk.map((t) => `<div class="quote"><p class="${t.said.length > 170 ? 'clamp' : ''}">${esc(t.said)}</p>${t.said.length > 170 ? '<button class="link" data-act="unclamp">Show all</button>' : ''}</div>`).join('')
      + `<div class="reply">${last.stored.length ? `<p><button class="link" data-act="tab" data-tab="memory">It remembered ${last.stored.length} ${last.stored.length === 1 ? 'thing' : 'things'}</button></p>` : '<p>There was nothing new to remember in that.</p>'}${last.rejected ? `<p>${last.rejected} ${last.rejected === 1 ? 'detail' : 'details'} didn't pass the checks, so nothing was saved for ${last.rejected === 1 ? 'it' : 'them'}.</p>` : ''}${last.remarks.map((r) => `<p>${esc(r)}</p>`).join('')}</div>`
    : `<div class="reply"><p>This is where you left off.${info.kind === 'meko' ? " Every month is kept in Meko, so it's here even after the server restarts." : ''}</p></div>`;
  $('stage').innerHTML = `<div class="month">
    <section class="talk"><h2>${m.talk.length ? 'What they said' : 'Welcome back'}</h2>${talk}
      ${m.recall?.memory?.length ? `<details><summary>What it already knew</summary>${knew(m.recall.memory)}</details>` : ''}
      ${m.closed || !info.model ? '' : `<div class="tell"><label for="more">Something else changed?</label><textarea id="more" placeholder="Electricity went up to 45k" maxlength="2000"></textarea><button class="plain" data-act="tell-more">Update the plan</button><p class="note">Use made-up details: an AI model reads this.</p></div>`}
    </section>
    <section class="next">${next
      ? `<button class="go wide" data-act="month" data-n="${next.number}">${months[next.number]?.plan ? 'See' : 'Go to'} ${esc(monthOf(next.month))}</button><p class="note">${m.closed ? `${monthOf(s.month)} is closed.` : `${monthOf(s.month)} closes, with everything paid as planned.`}</p>`
      : `<p class="note">That's the story so far.${info.kind === 'meko' ? " It's all in Meko, so this page comes back even after the server restarts." : ''}</p>`}</section>
    <section class="plan"><div class="tabs" role="tablist" aria-label="Show"><button role="tab" id="tab-plan" data-act="tab" data-tab="plan">Plan</button><button role="tab" id="tab-memory" data-act="tab" data-tab="memory">What it remembers</button></div><div id="pane" role="tabpanel"></div></section>
  </div>`;
  renderPane(plan);
}

function renderPane(plan = months[shown].plan) {
  for (const b of document.querySelectorAll('[role=tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    b.tabIndex = b.dataset.tab === tab ? 0 : -1;
  }
  $('pane').setAttribute('aria-labelledby', `tab-${tab}`);
  if (tab === 'memory') { renderMemory(); return; }
  const h = headline(plan);
  const closing = ledger(plan).at(-1).balance;
  const hold = plan.lines.find((l) => l.kind === 'hold' && l.amount);
  $('pane').innerHTML = `<div class="glance"><h1 tabindex="-1">${esc(h.title)}</h1>${h.detail ? `<p>${esc(h.detail)}</p>` : ''}
      <dl><div><dt>Pay counted on</dt><dd>${naira(plan.cashIn)}</dd></div>
      ${plan.low ? `<div><dt>Lowest point</dt><dd>${naira(plan.low.amount)}<small>on ${dayMonth(plan.low.date)}</small></dd></div>` : ''}
      <div><dt>Left at month end</dt><dd>${naira(closing)}${hold ? `<small>${naira(hold.amount)} is for ${esc(hold.name.replace(/^Held for |'s bills$/g, ''))}</small>` : ''}</dd></div></dl>
      <div class="chart" id="chart"></div></div>
    ${plan.todo.map((t) => { const { first, rest } = lead(t); return `<div class="todo"><b>Do this now</b><h3>${esc(first)}</h3>${rest ? `<p>${esc(rest)}</p>` : ''}</div>`; }).join('')}
    <p class="hint">Tap any line to see why it's there.</p>
    ${byPayday(plan).map((g) => payday(plan, g)).join('')}
    ${kept(plan).length ? `<section class="pay"><header><h2>Stays in the account <small>at month end</small></h2><strong>${naira(closing)}</strong></header>${kept(plan).map((l) => row(l)).join('')}${plan.leftover ? `<p class="left">Not planned for anything yet <strong>${naira(plan.leftover)}</strong></p>` : ''}</section>` : ''}
    ${plan.notes.length ? `<section class="aside"><h2>Worth knowing</h2><ul>${plan.notes.map((n) => { const { first, rest } = lead(n); return `<li><b>${esc(first)}</b>${rest ? `<span>${esc(rest)}</span>` : ''}</li>`; }).join('')}</ul></section>` : ''}
    ${story(shown).whatIf ? `<section class="aside whatif"><h2>${esc(story(shown).whatIf.question)}</h2><div id="whatif"><button class="plain" data-act="what-if">Try it</button></div></section>` : ''}`;
  drawChart(plan);
}

const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0]);
function payday(plan, g) {
  const name = monthOf(plan.month);
  const title = g.who.length ? `${esc(and(g.who))}'s pay <small>${g.day} ${name}</small>` : `Before the first pay`;
  const amount = g.who.length ? `+${naira(g.amount)}` : naira(plan.opening);
  const uncounted = plan.income.filter((i) => g.who.includes(i.who) && i.counted < i.amount);
  return `<section class="pay"><header><h2>${title}</h2><strong>${amount}</strong></header>
    ${g.who.length ? '' : `<p class="left">${plan.assumed ? `Nobody has said what was in the account on 1 ${name}, so the plan assumes this much.` : `In the account on 1 ${name}, carried over from last month.`}</p>`}
    ${uncounted.map((i) => `<p class="left">${esc(i.who)}'s pay varies, so only ${naira(i.counted)} of the usual ${naira(i.amount)} is counted.</p>`).join('')}
    ${g.lines.map((l) => row(l)).join('') || (g.until ? `<p class="left">Nothing is due before the ${ord(g.until)}.</p>` : '')}
    ${g.until || !kept(plan).length ? `<p class="left">${g.until ? `In the account until the ${ord(g.until)}` : 'In the account at month end'} <strong>${naira(g.left)}</strong></p>` : ''}</section>`;
}

function row(l) {
  const under = l.amount < l.wanted;
  const moved = l.movedFrom ? `, usually the ${ord(dayOf(l.movedFrom))}` : '';
  const before = months[shown].before;
  const was = before && before.get(l.name) !== l.amount ? (before.has(l.name) ? `Was ${naira(before.get(l.name))}` : 'New') : '';
  return `<div class="row ${under && isMust(l) ? 'under' : ''}" data-name="${esc(l.name)}"><button data-act="why" aria-expanded="false">
      <span class="day">${isKept(l) ? '' : ord(dayOf(l.date))}</span>
      <span class="name">${esc(l.name)}<small>${isKept(l) ? '' : `${AREA[l.area] ?? ''}${moved}`}${was ? `${isKept(l) ? '' : ' · '}<span class="was">${was}</span>` : ''}</small>${under && l.wanted && l.area === 'savings' ? `<span class="bar"><i style="width:${Math.round((l.amount / l.wanted) * 100)}%"></i></span>` : ''}</span>
      <span class="sum">${naira(l.amount)}${under ? `<small>of ${naira(l.wanted)}</small>` : ''}</span><span class="why">Why?</span></button></div>`;
}

/* ---------- the account, day by day ---------- */
function drawChart(plan) {
  const box = $('chart');
  const days = ledger(plan);
  const floor = plan.lines.find((l) => l.kind === 'buffer')?.wanted ?? 0;
  const draw = () => {
    const w = box.clientWidth, narrow = w < 520, h = narrow ? 190 : 210;
    const pad = { l: 2, r: 2, t: 30, b: 42 };
    const top = Math.max(...days.map((d) => d.balance), floor) || 1, bottom = Math.min(0, ...days.map((d) => d.balance));
    const x = (day) => pad.l + ((day - 1) / days.length) * (w - pad.l - pad.r);
    const y = (v) => pad.t + (1 - (v - bottom) / (top - bottom)) * (h - pad.t - pad.b);
    let run = `M${x(1)},${y(days[0].balance)}`;
    for (const d of days) run += `V${y(d.balance).toFixed(1)}H${x(d.day + 1).toFixed(1)}`;
    const low = plan.low && days.find((d) => d.day === dayOf(plan.low.date));
    const landed = days.filter((d) => d.landed.length);
    const axis = (d) => {
      const at = x(d.day), end = at > w - 130;
      const text = `${d.landed.map((p) => p.who).join(', ')} +${short(d.landed.reduce((t, p) => t + p.amount, 0))}`;
      return `<line class="drop" x1="${at}" x2="${at}" y1="${pad.t}" y2="${h - pad.b + 6}"/><text class="strong" x="${end ? w : at}" y="${h - 20}" text-anchor="${end ? 'end' : 'start'}">${esc(text)}</text><text x="${end ? w : at}" y="${h - 3}" text-anchor="${end ? 'end' : 'start'}">${ord(d.day)}</text>`;
    };
    box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" height="${h}" role="img" aria-label="The account through ${monthOf(plan.month)}. It holds ${naira(days[0].balance)} after the 1st${low ? `, is lowest at ${naira(low.balance)} on ${dayMonth(plan.low.date)}` : ''}, and ends at ${naira(days.at(-1).balance)}. Every payment is listed below.">
      <line class="axis" x1="0" x2="${w}" y1="${y(0)}" y2="${y(0)}"/>
      ${landed.map(axis).join('')}
      <text x="0" y="${h - 3}">${landed[0] && x(landed[0].day) < 60 ? '' : '1st'}</text>
      <path class="fill" d="${run}V${y(0)}H${x(1)}Z"/>
      ${floor ? `<line class="floor" x1="0" x2="${w}" y1="${y(floor)}" y2="${y(floor)}"/>` : ''}
      <path class="run" pathLength="1" d="${run}"/>
      ${low ? `<circle class="low" cx="${(x(low.day) + x(low.day + 1)) / 2}" cy="${y(low.balance)}" r="5.5"/>` : ''}
      <g class="hover" hidden><line class="cross" y1="${pad.t}" y2="${h - pad.b}"/><circle class="spot" r="5"/></g></svg>
      <p class="key">${floor ? `<span class="dash">The ${short(floor)} they want to keep</span>` : ''}${low ? '<span class="dot">Lowest point</span>' : ''}</p><div class="tip" hidden></div>`;
    const tip = box.querySelector('.tip'), hover = box.querySelector('.hover'), svg = box.querySelector('svg');
    const point = (clientX) => {
      const r = svg.getBoundingClientRect();
      const d = days[Math.max(0, Math.min(days.length - 1, Math.floor(((clientX - r.left - pad.l) / (w - pad.l - pad.r)) * days.length)))];
      const at = (x(d.day) + x(d.day + 1)) / 2;
      hover.removeAttribute('hidden');
      hover.querySelector('line').setAttribute('x1', at);
      hover.querySelector('line').setAttribute('x2', at);
      hover.querySelector('circle').setAttribute('cx', at);
      hover.querySelector('circle').setAttribute('cy', y(d.balance));
      tip.hidden = false;
      tip.innerHTML = `${d.day} ${monthOf(plan.month)}<br><b>${naira(d.balance)}</b> in the account${d.landed.map((p) => `<br><span class="in">+${naira(p.amount)} ${esc(p.who)}</span>`).join('')}${d.paid.map((l) => `<br>−${naira(l.amount)} ${esc(l.name)}`).join('')}`;
      const tw = tip.offsetWidth;
      tip.style.left = `${at + 14 + tw > w ? Math.max(0, at - 14 - tw) : at + 14}px`;
    };
    const away = () => { tip.hidden = true; hover.setAttribute('hidden', ''); };
    svg.onpointermove = svg.onpointerdown = (e) => point(e.clientX);
    svg.onpointerleave = away;
  };
  draw();
  let width = box.clientWidth;
  const watch = new ResizeObserver(() => {
    if (!box.isConnected) return watch.disconnect();
    if (box.clientWidth !== width) { width = box.clientWidth; draw(); }
  });
  watch.observe(box);
}

/* ---------- why? ---------- */
async function why(rowEl) {
  const name = rowEl.dataset.name, m = months[shown], button = rowEl.querySelector('button');
  const old = $('stage').querySelector('.trail');
  const mine = old?.closest('.row') === rowEl;
  if (old) {
    const b = old.closest('.row').querySelector('button');
    b.setAttribute('aria-expanded', 'false');
    b.querySelector('.why').textContent = 'Why?';
    old.remove();
  }
  if (mine) return;
  button.setAttribute('aria-expanded', 'true');
  button.querySelector('.why').textContent = 'Close';
  const box = document.createElement('div');
  box.className = 'trail';
  box.innerHTML = '<p class="wait">Looking up what this rests on…</p>';
  rowEl.append(box);
  try {
    const e = m.why.get(name) ?? await call('/api/explain', { session: shown, line: name });
    // An answer without the log entry is asked for again next time.
    if (e.log?.found) m.why.set(name, e);
    box.innerHTML = trail(e);
  } catch (err) { box.innerHTML = `<p>${esc(err.message)}</p>`; }
}

const id = (x) => `<code title="Memory ID">${esc(x.length > 12 ? x.slice(0, 8) : x)}</code>`;
function trail(e) {
  const steps = e.notes.flatMap((n) => [
    ...(n.paper ? [`<li class="paper"><b>${esc(n.paper.source)}</b><p>“${esc(n.paper.says)}”</p></li>`] : []),
    `<li class="${TEAM[n.agent]?.cls ?? ''}"><b>${esc(TEAM[n.agent]?.name ?? n.agent)}'s note</b><p>${esc(n.text)} ${id(n.memoryId)}</p></li>`,
  ]);
  steps.push(e.log?.found
    ? `<li class="coordinator"><b>Coordinator's decision</b><p>${esc(e.log.text)}</p><p class="note">Read back from ${info.kind === 'meko' ? 'the conversation in Meko' : 'the conversation log (this copy runs without Meko)'}.</p></li>`
    : `<li class="coordinator"><b>Coordinator's decision</b><p>${naira(e.line.amount)} of ${naira(e.line.wanted)}. ${esc(e.line.why)}.</p><p class="note">The conversation log doesn't show this entry yet, so this is the app's copy. Ask again in a few seconds.</p></li>`);
  const words = e.because.map((b) => {
    const { fact, said } = spoken(b.text);
    const closed = /^(\d{4}-\d\d) closed/.exec(said);
    return `<p>${esc(fact)}. ${id(b.memoryId)}</p>${closed ? `<p class="note">Updated when ${monthOf(closed[1])} closed.</p>` : said ? `<p class="note">They said: “${esc(said)}”</p>` : ''}${b.words ? `<p class="note">What they first said, in ${esc(monthOf(b.words.month))}: “${esc(b.words.said)}” ${id(b.words.memoryId)}</p>` : ''}`;
  });
  return `<ol>${steps.join('')}</ol>
    ${words.length ? `<h3>What it remembers</h3>${words.join('')}` : e.notes.length ? '' : '<h3>What it remembers</h3><p>Nothing: this is a default setting, and the family has said nothing about it.</p>'}
    ${(e.documents ?? []).map((d) => `<div class="terms"><h3>${esc(d.source)}</h3>${d.says.map((x) => `<p>${esc(x)}</p>`).join('')}</div>`).join('')}`;
}

async function whatIf() {
  const s = story(shown), box = $('whatif');
  box.innerHTML = '<p class="wait">Planning the month again with that change…</p>';
  try {
    const w = await call('/api/what-if', { session: s.number, facts: s.whatIf.facts });
    box.innerHTML = `<div class="result"><table><tr><th></th><th>As planned</th><th>With that change</th></tr>${w.changes.map((c) => `<tr><td>${esc(c.name)}</td><td><s>${naira(c.before)}</s></td><td class="${c.after < c.before ? 'less' : 'more'}">${naira(c.after)}</td></tr>`).join('')}</table>
      ${w.after.notes.length ? `<ul>${w.after.notes.map((n) => { const { first, rest } = lead(n); return `<li><b>${esc(first)}</b>${rest ? `<span>${esc(rest)}</span>` : ''}</li>`; }).join('')}</ul>` : ''}
      <p class="note">This was only a question, so nothing was remembered.</p></div>`;
  } catch (e) { box.innerHTML = `<p>${esc(e.message)}</p><button class="plain" data-act="what-if">Try again</button>`; }
}

/* ---------- memory ---------- */
const GROUPS = [['Pay', ['income', 'cash']], ['Bills', ['bill']], ['Loans', ['debt']], ['Goals', ['goal']], ['House rules', ['preferences']], ['Life events', ['event']]];
/** The name the family used, from a fact's key. */
function nameOf(key) {
  const seen = memory?.working.find((m) => m.metadata?.key === key && m.metadata.fact.kind !== 'ended');
  return seen ? describe(seen.metadata.fact).name : key.split(':').pop().replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

async function loadMemory() {
  try { memory = await call('/api/memory', {}); } catch (e) { memory = { error: e.message }; }
  if (tab === 'memory' && $('pane')) renderMemory();
}

function renderMemory() {
  if (!memory) { $('pane').innerHTML = '<p class="wait">Reading the memory…</p>'; loadMemory(); return; }
  if (memory.error) { $('pane').innerHTML = `<p>${esc(memory.error)}</p><button class="plain" data-act="memory-again">Try again</button>`; return; }
  const facts = memory.working.filter((m) => m.metadata?.app === 'payday-planner');
  const notes = memory.working.filter((m) => m.metadata?.app === 'payday-planner-note');
  const now = current(facts);
  const live = now.filter((x) => x.memory.metadata.fact.kind !== 'ended');
  const dropped = now.filter((x) => x.memory.metadata.fact.kind === 'ended');
  const item = ({ memory: m, was }) => {
    const d = describe(m.metadata.fact, nameOf);
    const by = m.metadata.closes ? `when ${monthOf(m.metadata.closes)} closed` : `in ${monthOf(m.metadata.month)}`;
    return `<li class="${d.detail ? '' : 'rule'}"><b>${esc(d.name)}</b><div><p>${esc(d.detail)} ${id(m.id)}</p>${was.map((w, i) => { const o = describe(w.metadata.fact, nameOf); return `<p><span class="old">${esc(o.detail || o.name)}</span>${i === 0 ? ` changed ${esc(by)}` : ''} ${id(w.id)}</p>`; }).join('')}</div><span class="by">${who(m.agentId)}</span></li>`;
  };
  const replaced = now.reduce((t, x) => t + x.was.length, 0);
  $('pane').innerHTML = `<div class="memory ids" id="ids"><h1 tabindex="-1">${live.length} things it knows about the Okafors</h1>
    <p>Kept in ${place()}${replaced ? `, with ${replaced} older ${replaced === 1 ? 'version' : 'versions'} as history` : ''}. Each was saved by the agent that looks after it.</p>
    ${GROUPS.map(([title, kinds]) => { const list = live.filter((x) => kinds.includes(x.memory.metadata.fact.kind)); return list.length ? `<section class="facts"><h2>${title}</h2><ul>${list.map(item).join('')}</ul></section>` : ''; }).join('')}
    ${dropped.length ? `<section class="facts"><h2>Dropped</h2><ul>${dropped.map(item).join('')}</ul></section>` : ''}
    <details><summary>Notes the agents left each other (${notes.length})</summary><ul>${notes.map((m) => `<li>${who(m.agentId)} <span class="note">${esc(monthOf(m.metadata.month))}</span><br>${esc(m.text)} ${id(m.id)}</li>`).join('')}</ul></details>
    ${memory.history.length ? `<details><summary>Closed months (${memory.history.length})</summary><ul>${memory.history.map((m) => `<li>${esc(m.text)} ${id(m.id)}</li>`).join('')}</ul></details>` : ''}
    <details data-load="papers"><summary>The family's papers</summary><p class="wait">Opening…</p></details>
    ${info.kind === 'meko' ? '<details data-load="quality"><summary>How well Meko\'s search is doing</summary><p class="wait">Asking Meko…</p></details>' : ''}
    <p style="margin-top:14px"><button class="link" data-act="ids">Show memory IDs</button></p></div>`;
  for (const d of $('pane').querySelectorAll('details[data-load]')) d.ontoggle = () => fill(d);
}

/** Fetched only when someone opens it. */
async function fill(box) {
  const wait = box.querySelector('.wait');
  if (!box.open || !wait) return;
  try {
    if (box.dataset.load === 'papers') {
      const { documents } = await call('/api/documents', {});
      wait.outerHTML = `<ul>${documents.map((d) => `<li>${esc(d.filename.replace(/\.md$/, '').replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()))} <span class="note">${/completed|indexed/i.test(d.state) ? '' : esc(d.state)}</span>${who(d.agent)}</li>`).join('')}</ul><p class="note" style="margin-top:10px">The agents read these when they plan a month, and quote them when you ask why.</p>`;
    } else {
      const { quality: q } = await call('/api/quality', {});
      wait.outerHTML = q && q.pct !== null
        ? `<p style="margin-top:8px">${q.pct}% of ${q.searches} recent searches found a strong match, across every household in this demo. It did worst on:</p><ul>${q.todos.map((t) => `<li><b>${esc(t.title)}</b>${t.examples.length ? `<br><span class="note">Such as “${esc(t.examples[0].query)}”</span>` : ''}</li>`).join('')}</ul>`
        : '<p style="margin-top:8px">Meko has no report yet.</p>';
    }
  } catch (e) { wait.outerHTML = `<p style="margin-top:8px">${esc(e.message)}</p>`; }
}

/* ---------- households ---------- */
/** Loads a household, or starts a new one when there is no id. */
async function enter(from) {
  const h = await call('/api/household', { household: from });
  household = h.id;
  history.replaceState(null, '', '#h=' + household);
  saved.save(household);
  months = {};
  memory = null;
  tab = 'plan';
  for (const s of h.sessions) Object.assign(month(s.number), { plan: s.plan, closed: s.closed });
  shown = h.sessions.at(-1)?.number ?? 1;
  show();
}

/** Starting over makes a new household. The old one stays in memory, at its own address. */
async function reset() {
  if (busy) return;
  clear();
  const old = household;
  try {
    await enter(undefined);
    toast('Started a new household.', 'Go back', () => enter(old).catch((e) => fail(e)));
  } catch (e) { fail(e, reset); }
}

const ACTS = {
  home: () => scrollTo(0, 0),
  reset,
  retry: () => { clear(); retry?.(); },
  undo: () => { $('toast').innerHTML = ''; undo?.(); },
  month: (el) => open(Number(el.dataset.n)),
  tell: () => tell(story(shown).turns[0].said),
  'tell-own': () => tell($('own').value.trim()),
  'tell-more': () => tell($('more').value.trim()),
  own: (el) => { const box = el.nextElementSibling; box.hidden = !box.hidden; if (!box.hidden) box.querySelector('textarea').focus(); },
  unfold: (el) => { el.previousElementSibling.classList.remove('fold'); el.remove(); },
  unclamp: (el) => { el.previousElementSibling.classList.remove('clamp'); el.remove(); },
  tab: (el) => { tab = el.dataset.tab; renderPane(); if (!el.matches('[role=tab]')) $('pane').scrollIntoView({ block: 'start' }); },
  why: (el) => why(el.closest('.row')),
  'what-if': whatIf,
  ids: (el) => { const on = $('ids').classList.toggle('show'); el.textContent = on ? 'Hide memory IDs' : 'Show memory IDs'; },
  'memory-again': () => { memory = null; renderMemory(); },
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  if (el.tagName === 'A') e.preventDefault();
  ACTS[el.dataset.act](el);
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('[role=tab]') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    tab = tab === 'plan' ? 'memory' : 'plan';
    renderPane();
    $(`tab-${tab}`).focus();
  }
  if (e.target.matches?.('textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) tell(e.target.value.trim());
});
addEventListener('hashchange', () => { if (inAddress() !== household) location.reload(); });

async function start() {
  clear();
  try {
    info = await call('/api/info');
    $('store').textContent = info.kind === 'meko' ? 'Memory by Meko' : 'Running without Meko';
    $('foot').textContent = `The Okafors are made up, and this is not financial advice. Code works out every figure${info.model ? `; a model (${info.model}) only turns words into facts` : ''}. This page's address is your household's own link.`;
    await enter(inAddress() ?? saved.read());
  } catch (e) {
    $('stage').innerHTML = '';
    // A link that isn't a household's can still lead somewhere.
    if (e.status === 400) fail(new Error("That link isn't a household's."), () => enter(undefined).catch((x) => fail(x, start)), 'Start fresh');
    else fail(e, start);
  }
}
start();
