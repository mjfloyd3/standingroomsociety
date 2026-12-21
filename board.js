// The board ("what can I get into, and by when?") and the plan.
// Depends on time.js, access.js, plan.js and report-stats.js, plus esc(),
// linkify(), parseOffer(), selectShow() and the shows list from app.js (all
// used at call time, so load order only matters for initPlanner() being
// called after app.js has defined them).
//
// Layout (see the "Board" block in styles.css): controls on the left, the
// board in the middle, and a plan column that appears on wide screens once
// something has been added. Narrower screens use the Plan tab instead.
const VIEWS = ['shows', 'board', 'plan'];
const PREFS_KEY = 'srs-board-prefs-v1';
const ANY_PRICE_STEP = 105;   // the slider's top stop means "any price"

const prefs = {
  dayOffset: null, budget: 0, party: 1,
  will: { lottery: true, rush: true, standing_room: true, promo: true },
  student: false, youth: false
};
let boardRows = new Map();   // key -> row, from the last render, for "Add to plan"

const shell = document.getElementById('plannerShell');
const shellGrid = document.getElementById('shellGrid');
const boardMain = document.getElementById('boardMain');
const planView = document.getElementById('planView');

function loadPrefs(){
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY));
    if (!saved) return;
    Object.assign(prefs, saved, { will: { ...prefs.will, ...(saved.will || {}) } });
    prefs.dayOffset = null; // the day is never remembered: every visit starts by picking one
    if (!(prefs.party >= 1 && prefs.party <= 4)) prefs.party = 1;
  } catch { /* defaults */ }
}
function savePrefs(){
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* not saved */ }
}

const hasDay = () => prefs.dayOffset != null;
const boardDate = () => addDays(nyTodayStr(), prefs.dayOffset);

// ---------- Filtering ----------
function appliesOn(rule, dateStr){
  const days = rule.applies?.days;
  return !days || days.includes(weekdayOf(dateStr));
}

function perfMatches(rule, curtain){
  const p = rule.applies?.performances;
  return !p || p === 'all' || p === curtain.slot;
}

// Does a structured rule fit what the visitor said?
function ruleFits(rule){
  if (!prefs.will[rule.type]) return false;
  if (prefs.budget && rule.price && rule.price.low > prefs.budget) return false;
  if (rule.ticketLimit && rule.ticketLimit < prefs.party) return false;
  const e = rule.eligibility || {};
  if (e.studentId && !prefs.student) return false;
  if (e.maxAge && e.maxAge <= 30 && !prefs.youth) return false;
  return true;
}

// Free-text offers carry no eligibility data, so this reads the label.
// A best guess, which is another reason they get no countdown.
function offerFits(o){
  const type = TEXT_KIND_TO_TYPE[o.kind];
  if (type && type !== 'age' && !prefs.will[type]) return false;
  if (prefs.budget && o.low !== null && o.low > prefs.budget) return false;
  if (/student/i.test(o.label) && !prefs.student) return false;
  if (/under[- ]?30/i.test(o.label) && !prefs.youth) return false;
  return true;
}

// ---------- Building the board ----------
function anchorMs(a, dateStr, curtainMs){
  if (!a) return null;
  if ('beforeCurtain' in a) return curtainMs == null ? null : curtainMs - a.beforeCurtain * 60000;
  return nyWallToUtc(addDays(dateStr, a.day), a.at);
}

const timingNeedsCurtain = t => Object.values(t).some(v => isPlainObject(v) && 'beforeCurtain' in v);

// One timed row for a rule on a day (and performance), or a reason it isn't one.
function rowFor(show, rule, fr, dateStr, curtain, now){
  const t = rule.timing;
  const curtainMs = curtain ? curtain.utc : null;
  const at = a => anchorMs(a, dateStr, curtainMs);
  let opensMs, closesMs = null, resultsMs = null;
  if (t.kind === 'lottery') { opensMs = at(t.entryOpens); closesMs = at(t.entryCloses); resultsMs = at(t.resultsBy); }
  else if (t.kind === 'promo') opensMs = at(t.pickupFrom);
  else { opensMs = at(t.opens); closesMs = t.closes ? at(t.closes) : null; }
  if (opensMs == null || (t.kind === 'lottery' && closesMs == null)) return { more: true };

  // A lottery ends when entry closes; a line ends at its close time, or at curtain.
  const endMs = closesMs ?? curtainMs;
  if (endMs != null && now >= endMs) return { closed: true };

  const upcoming = now < opensMs;
  const targetMs = upcoming ? opensMs : endMs;
  const verb = upcoming ? 'Opens in' : (closesMs != null ? 'Closes in' : 'Curtain in');
  return {
    row: {
      key: `${show.slug || show.title}|${rule.id}|${dateStr}|${curtain ? curtain.time : 'any'}`,
      show, rule, fr, dateStr, curtain, curtainMs, opensMs, closesMs, resultsMs,
      state: upcoming ? 'upcoming' : 'open',
      targetMs, verb,
      shownAt: upcoming ? opensMs : endMs,
      // open with a deadline first, then open without one, then not-yet-open
      sort: upcoming ? 1e13 + opensMs : (targetMs != null ? targetMs : 5e12)
    }
  };
}

function buildBoard(dateStr, now){
  const out = { enter: [], same: [], more: [], hidden: 0, closed: 0 };
  for (const show of shows) {
    if (!mayPlayOn(show, dateStr)) continue;
    const rules = activeRules(show.slug);
    const entry = accessData.shows[show.slug];

    for (const rule of rules) {
      if (!appliesOn(rule, dateStr)) continue;
      if (!ruleFits(rule)) { out.hidden++; continue; }
      const fr = ruleFreshness(rule);
      const demote = (why) => out.more.push({ kind: 'rule', show, rule, fr, why });

      if (!rule.timing) { demote(''); continue; }
      if (fr.level === 'stale' || fr.level === 'unverified') { demote(''); continue; }

      const needsCurtain = timingNeedsCurtain(rule.timing);
      const curtains = curtainsFor(show, dateStr, entry).filter(c => perfMatches(rule, c));
      if (needsCurtain && !curtains.length) { demote('Curtain times not listed'); continue; }

      for (const c of needsCurtain ? curtains : [null]) {
        const res = rowFor(show, rule, fr, dateStr, c, now);
        if (res.closed) out.closed++;
        else if (res.more) demote('');
        else (rule.type === 'lottery' ? out.enter : out.same).push(res.row);
      }
    }

    if (!rules.length || entry?.discountText === 'append') {
      for (const o of textOffersFor(show)) {
        if (!offerFits(o)) { out.hidden++; continue; }
        out.more.push({ kind: 'text', show, offer: o, fr: textFreshness(show) });
      }
    }
  }
  // Lotteries already entered move to "Waiting on results".
  out.enter = out.enter.filter(r => (planItemFor(r.key)?.status || 'planned') === 'planned');
  out.enter.sort((a, b) => a.sort - b.sort);
  out.same.sort((a, b) => a.sort - b.sort);
  out.more.sort((a, b) => sortKey(a.show).localeCompare(sortKey(b.show)));
  return out;
}

// ---------- Rendering: board ----------
function freshChip(fr){
  const cls = fr.level === 'check' ? ' chip-note--dashed' : fr.level === 'sample' ? ' chip-note--sample' : '';
  return `<span class="chip-note${cls}">${esc(fr.label)}</span>`;
}

function typeChip(type){
  const m = TYPE_META[type];
  return `<span class="tchip tchip--${m.css}"><i class="bi ${m.icon}" aria-hidden="true"></i>${esc(m.label)}</span>`;
}

// For a same-day row: the earliest lottery on the same day that has no
// backup yet, so "Add as backup" can link to it.
function backupParentFor(row){
  if (row.rule.type === 'lottery') return null;
  return plan
    .filter(p => p.type === 'lottery' && p.date === row.dateStr && p.status !== 'won' && !plan.some(c => c.backupFor === p.id))
    .sort((a, b) => Math.min(...a.steps.map(s => s.at)) - Math.min(...b.steps.map(s => s.at)))[0] || null;
}

function planButtonHtml(row){
  const item = planItemFor(row.key);
  const label = `${esc(row.show.title)} ${esc(row.rule.label)}`;
  if (item) {
    return `<button type="button" class="btn-plan is-added" data-plan="${esc(row.key)}" data-focus-id="p-${esc(row.key)}" aria-pressed="true"><i class="bi bi-check-lg" aria-hidden="true"></i>In plan<span class="visually-hidden"> ${label}, remove</span></button>`;
  }
  const parent = backupParentFor(row);
  const text = parent ? 'Add as backup' : 'Add to plan';
  return `<button type="button" class="btn-plan" data-plan="${esc(row.key)}" data-focus-id="p-${esc(row.key)}" aria-pressed="false"><i class="bi bi-plus-lg" aria-hidden="true"></i>${text}<span class="visually-hidden"> ${label}${parent ? ', for ' + esc(parent.title) : ''}</span></button>`;
}

function rowHtml(row, now){
  const { show, rule } = row;
  const item = planItemFor(row.key);
  const elig = eligibilityText(rule);
  const limit = rule.ticketLimit ? `Limit ${rule.ticketLimit}` : '';
  const extra = [effortOf(rule), elig, limit].filter(Boolean).map(esc).join(' · ');
  const left = row.targetMs != null ? row.targetMs - now : null;
  const soon = row.state === 'open' && left !== null && left < 3600000;
  const countdown = row.targetMs != null
    ? `<span class="cd${left < 3600000 ? ' cd--soon' : ''}" data-target="${row.targetMs}" aria-hidden="true">${fmtCountdown(left)}</span>` : '<span class="cd cd--none" aria-hidden="true">Open</span>';
  const stateChip = row.state === 'open'
    ? '<span class="chip-note chip-note--open">Open now</span>'
    : '<span class="chip-note chip-note--pending">Not open yet</span>';
  const abs = row.shownAt != null
    ? `${row.state === 'upcoming' ? 'Opens' : row.closesMs != null ? 'Closes' : 'Curtain'} ${esc(fmtWhen(row.shownAt))} ET` : '';
  const entered = item && rule.type === 'lottery'
    ? `<button type="button" class="btn-plan btn-plan--quiet" data-status="entered" data-id="${esc(item.id)}" data-focus-id="e-${esc(item.id)}" aria-pressed="false">I entered</button>` : '';
  return `
    <li class="brow brow--${TYPE_META[rule.type].css}${soon ? ' brow--soon' : ''}" data-key="${esc(row.key)}">
      <div class="brow__clock">
        <span class="brow__state">${stateChip}<span class="chip-note chip-note--soon">Under 1 hour</span></span>
        ${countdown}
        <span class="brow__verb">${row.targetMs != null ? esc(row.verb) : 'No deadline'}</span>
        <span class="brow__abs">${abs}</span>
      </div>
      <div class="brow__show">
        <button type="button" class="brow__title" data-show="${esc(showId(show))}" data-focus-id="t-${esc(row.key)}">${esc(show.title)}</button>
        <span class="brow__meta">${esc(show.theater)}${row.curtain ? ` · ${esc(row.curtain.label)} show` : ''}</span>
        <span class="brow__tags">${typeChip(rule.type)}<span class="brow__rulelabel">${esc(rule.label)}</span></span>
        <span class="brow__extra">${extra}</span>
        <span class="brow__trust">${freshChip(row.fr)}${reportStatsInline(show.slug, rule.type)}</span>
      </div>
      <div class="brow__price brow__price--${TYPE_META[rule.type].css}">
        ${rule.price ? `<strong>${esc(priceText(rule.price.low, rule.price.high))}</strong>` : '<span class="brow__noprice">Price not listed</span>'}
      </div>
      <div class="brow__actions">${planButtonHtml(row)}${entered}</div>
    </li>`;
}

// Lotteries the visitor has entered, waiting on the draw. Only ever built
// from the plan, since the site can't know what anyone entered otherwise.
function waitRowHtml(item, now){
  const results = item.steps.find(s => s.key === 'results');
  const left = results ? results.at - now : null;
  return `
    <li class="brow brow--lottery brow--wait" data-id="${esc(item.id)}">
      <div class="brow__clock">
        <span class="brow__state"><span class="chip-note chip-note--pending">Pending</span></span>
        ${left !== null && left > 0 ? `<span class="cd" data-target="${results.at}" aria-hidden="true">${fmtCountdown(left)}</span>` : '<span class="cd cd--none" aria-hidden="true">Due</span>'}
        <span class="brow__verb">${left !== null && left > 0 ? 'Results in' : results ? 'Results were due' : 'Results time not listed'}</span>
        <span class="brow__abs">${results ? esc(fmtWhen(results.at)) + ' ET' : ''}</span>
      </div>
      <div class="brow__show">
        <button type="button" class="brow__title" data-show="${esc(item.slug)}" data-focus-id="wt-${esc(item.id)}">${esc(item.title)}</button>
        <span class="brow__meta">${esc(item.theater)} · ${esc(fmtDay(item.date))}${item.curtainLabel ? ' ' + esc(item.curtainLabel) : ''}</span>
        <span class="brow__tags">${typeChip('lottery')}<span class="brow__rulelabel">You entered</span></span>
        ${item.sample ? '<span class="brow__trust"><span class="chip-note chip-note--sample">Sample data</span></span>' : ''}
      </div>
      <div class="brow__price brow__price--lottery">${item.priceText ? `<strong>${esc(item.priceText)}</strong>` : ''}</div>
      <div class="brow__actions">
        <button type="button" class="btn-plan" data-status="won" data-id="${esc(item.id)}" data-focus-id="w-${esc(item.id)}" aria-pressed="false">I won</button>
        <button type="button" class="btn-plan btn-plan--quiet" data-status="lost" data-id="${esc(item.id)}" data-focus-id="l-${esc(item.id)}" aria-pressed="false">Didn't win</button>
      </div>
    </li>`;
}

function moreItemHtml(it){
  const { show, fr } = it;
  if (it.kind === 'rule') {
    const r = it.rule, m = TYPE_META[r.type];
    // price and eligibility are plain text (escaped here); whereHtml() is already safe HTML
    const bits = [r.price ? esc(priceText(r.price.low, r.price.high)) : '', whereHtml(r), esc(eligibilityText(r))].filter(Boolean);
    const timing = describeTiming(r);
    return `<li class="more__item more__item--${m.css}">
      <span class="more__icon brow__icon--${m.css}" aria-hidden="true"><i class="bi ${m.icon}"></i></span>
      <div class="more__body">
        <div class="more__line"><button type="button" class="more__title" data-show="${esc(showId(show))}">${esc(show.title)}</button> <span class="more__type">${esc(m.label)}: ${esc(r.label)}</span></div>
        <div class="more__text">${bits.join(' · ')}${timing ? `<br>${esc(timing)}. ${it.why ? esc(it.why) + '. ' : ''}No countdown until this is re-verified.` : ''}</div>
        <div class="more__trust">${freshChip(fr)}</div>
      </div></li>`;
  }
  const o = it.offer;
  const type = TEXT_KIND_TO_TYPE[o.kind] || 'age';
  const m = TYPE_META[type];
  return `<li class="more__item more__item--${m.css}">
    <span class="more__icon brow__icon--${m.css}" aria-hidden="true"><i class="bi ${o.kind ? m.icon : 'bi-info-circle-fill'}"></i></span>
    <div class="more__body">
      <div class="more__line"><button type="button" class="more__title" data-show="${esc(showId(show))}">${esc(show.title)}</button></div>
      <div class="more__text">${linkify(esc(o.raw))}</div>
      <div class="more__trust">${freshChip(fr)}</div>
    </div></li>`;
}

function laneHtml(title, note, itemsHtml, count){
  if (!count) return '';
  return `
    <section class="lane" aria-label="${esc(title)}">
      <div class="lane__head">
        <h3 class="group-title">${esc(title)} <span class="lane__count">${count}</span></h3>
        <p class="lane__note">${esc(note)}</p>
      </div>
      <ul class="board">${itemsHtml}</ul>
    </section>`;
}

function renderDays(){
  const box = document.getElementById('pbDays');
  const today = nyTodayStr();
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  box.innerHTML = days.map((d, i) => {
    const [, m, dd] = d.split('-').map(Number);
    const name = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : weekdayOf(d);
    return `<button type="button" data-day="${i}" aria-pressed="${prefs.dayOffset === i}"><span class="day__name">${esc(name)}</span><span class="day__date">${weekdayOf(d)} ${m}/${dd}</span></button>`;
  }).join('');
}

function syncPlannerForm(){
  renderDays();
  const range = document.getElementById('pbBudget');
  range.value = String(prefs.budget || ANY_PRICE_STEP);
  document.getElementById('pbBudgetOut').textContent = prefs.budget ? `$${prefs.budget}` : 'Any price';
  document.querySelectorAll('#pbParty [data-party]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.party) === prefs.party)));
  document.querySelectorAll('[data-will]').forEach(b => b.setAttribute('aria-pressed', String(prefs.will[b.dataset.will])));
  document.getElementById('pbStudent').setAttribute('aria-pressed', String(prefs.student));
  document.getElementById('pbYouth').setAttribute('aria-pressed', String(prefs.youth));
}

function dayWord(dateStr){
  const diff = daysBetween(nyTodayStr(), dateStr);
  return diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : weekdayOf(dateStr);
}

function renderBoard(){
  const lanes = document.getElementById('boardLanes');
  const note = document.getElementById('boardNote');
  const summary = document.getElementById('boardSummary');
  if (!shows.length) { lanes.innerHTML = '<p class="board-empty">Loading shows…</p>'; note.textContent = ''; return; }
  const now = Date.now();
  document.getElementById('shellGrid').classList.toggle('no-day', !hasDay());
  if (!hasDay()) {
    boardRows = new Map();
    summary.innerHTML = '';
    note.textContent = '';
    const w = plan.filter(i => i.type === 'lottery' && i.status === 'entered');
    lanes.innerHTML = w.length ? laneHtml('Waiting on results', 'Lotteries you entered. Mark what happened to update your plan.', w.map(i => waitRowHtml(i, now)).join(''), w.length) : '';
    return;
  }
  const dateStr = boardDate();
  const b = buildBoard(dateStr, now);
  boardRows = new Map([...b.enter, ...b.same].map(r => [r.key, r]));
  const waiting = plan.filter(i => i.type === 'lottery' && i.status === 'entered')
    .sort((a, c) => (a.steps.find(s => s.key === 'results')?.at ?? 9e15) - (c.steps.find(s => s.key === 'results')?.at ?? 9e15));

  const timed = b.enter.length + b.same.length;
  const bits = [];
  if (b.closed) bits.push(`${b.closed} ${b.closed === 1 ? 'way in' : 'ways in'} for ${dayWord(dateStr)} already closed.`);
  if (b.hidden) bits.push(`${b.hidden} hidden by your answers.`);
  if (DEMO) bits.push('Sample data is on: rows marked "Sample data" are not real.');
  note.textContent = bits.join(' ');

  const todayStr = nyTodayStr();
  const actionToday = [...b.enter, ...b.same].filter(r => r.targetMs != null && nyDateStr(r.targetMs) === todayStr).length;
  summary.innerHTML = timed
    ? `<strong>${timed} ${timed === 1 ? 'way' : 'ways'} in for ${esc(dayWord(dateStr))}</strong>${actionToday ? `<span>${actionToday} need action today</span>` : ''}`
    : `<strong>No timed ways in for ${esc(dayWord(dateStr))}</strong>`;

  let html = laneHtml('Enter by', 'Lotteries to enter before the window closes. Sorted by deadline.', b.enter.map(r => rowHtml(r, now)).join(''), b.enter.length)
           + laneHtml('Waiting on results', 'Lotteries you entered. Mark what happened to update your plan.', waiting.map(i => waitRowHtml(i, now)).join(''), waiting.length)
           + laneHtml('Same day', 'Rush, standing room and promo-code tickets. Sorted by what happens next.', b.same.map(r => rowHtml(r, now)).join(''), b.same.length);
  if (!timed && !waiting.length) {
    html += `<p class="board-empty">Nothing with a confirmed time fits ${esc(fmtDay(dateStr))} right now.${prefs.dayOffset === 0 ? ' Try another day, or loosen your answers.' : ' Try loosening your answers.'} The offers below have no verified timing.</p>`;
  }
  if (b.more.length) {
    html += `
      <section class="lane lane--more" aria-label="More ways in">
        <details class="more"${timed || waiting.length ? '' : ' open'}>
          <summary class="group-title more__summary">More ways in <span class="lane__count">${b.more.length}</span></summary>
          <p class="lane__note">Offers without verified timing, so no countdown. Check the show's site before you go.</p>
          <ul class="more__list">${b.more.map(moreItemHtml).join('')}</ul>
        </details>
      </section>`;
  }
  lanes.innerHTML = html;
}

// ---------- Rendering: plan timeline ----------
// One chronological list across the whole plan: enter, find out, the
// fallback if you lose, then show up.
function timelineEntries(){
  const entries = [];
  for (const item of plan) {
    const state = backupState(item);
    const parent = item.backupFor && plan.find(p => p.id === item.backupFor);
    for (const step of item.steps) {
      if (step.remind === null) continue;   // curtain is context, not an action
      let kind, sub;
      if (item.type === 'lottery') {
        if (step.key === 'enter') {
          kind = 'Enter';
          sub = item.status === 'planned' ? `Closes ${fmtClock(step.at)} ET` : 'Entered';
        } else {
          kind = 'Find out';
          sub = item.status === 'won' ? 'You won' : item.status === 'lost' ? "You didn't win" : 'Results due';
        }
      } else if (parent) {
        kind = state === 'needed' ? 'Your fallback' : state === 'cancelled' ? 'Not needed' : 'If you lose';
        sub = `${item.ruleLabel}${item.priceText ? ' · ' + item.priceText : ''}`;
      } else {
        kind = 'Show up';
        sub = `${item.ruleLabel}${item.priceText ? ' · ' + item.priceText : ''}`;
      }
      entries.push({ item, step, kind, sub, state, parent });
    }
  }
  return entries.sort((a, b) => a.step.at - b.step.at);
}

function timelineHtml(now){
  const entries = timelineEntries();
  const nextIdx = entries.findIndex(e => e.step.at > now && e.state !== 'cancelled');
  return `<ol class="tl">${entries.map((e, i) => {
    const m = TYPE_META[e.item.type];
    const future = e.step.at > now;
    const day = weekdayOf(nyDateStr(e.step.at)).toUpperCase();
    const where = e.item.type === 'lottery' ? `${m.label} · ${e.item.title}` : `${e.item.ruleLabel} · ${e.item.title}`;
    const pending = e.kind === 'Find out' && e.item.status !== 'won' && e.item.status !== 'lost';
    return `
      <li class="tl__item tl__item--${m.css}${future ? '' : ' is-past'}${e.state === 'cancelled' ? ' is-cancelled' : ''}${i === nextIdx ? ' is-next' : ''}">
        <span class="tl__when">${day} ${esc(fmtClock(e.step.at)).toUpperCase()}</span>
        <span class="tl__dot${pending ? ' tl__dot--pending' : ''}" aria-hidden="true"></span>
        <div class="tl__body">
          <span class="tl__kind">${esc(e.kind)}${i === nextIdx ? ' · next' : ''}</span>
          <span class="tl__title">${esc(where)}</span>
          <span class="tl__sub">${esc(e.sub)}${future && e.state !== 'cancelled' ? ` <span class="cd" data-target="${e.step.at}" aria-hidden="true">${fmtCountdown(e.step.at - now)}</span>` : ''}</span>
          ${e.item.sample ? '<span class="chip-note chip-note--sample">Sample data</span>' : ''}
          ${planItemGone(e.item) && !e.item.sample ? '<span class="chip-note chip-note--dashed">Offer no longer listed. Check the show\'s site</span>' : planItemChanged(e.item) ? '<span class="chip-note chip-note--dashed">Offer changed since you added it</span>' : ''}
        </div>
        <button type="button" class="tl__remove" data-remove="${esc(e.item.id)}" data-focus-id="r-${esc(e.item.id)}-${esc(e.step.key)}" aria-label="Remove ${esc(e.item.title)} from plan"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
      </li>`;
  }).join('')}</ol>`;
}

function renderPlan(){
  updatePlanBadge();
  const now = Date.now();
  const root = document.getElementById('planBody');
  const actions = document.getElementById('planActions');
  if (!plan.length) {
    root.innerHTML = `<h2 class="boardtitle boardtitle--plan">My plan</h2>
      <p class="board-empty plan-empty">Nothing yet. Add a lottery or a same-day line from the <button type="button" class="linklike" data-view="board">Board</button>.</p>`;
    actions.hidden = true;
    return;
  }
  actions.hidden = false;
  document.getElementById('planStorage').hidden = planStorageOk;
  const dates = [...new Set(plan.map(i => i.date))].sort();
  const kicker = dates.length === 1 ? `My plan for ${fmtDay(dates[0])}` : `My plan · ${fmtDay(dates[0])} to ${fmtDay(dates[dates.length - 1])}`;
  const hasBackup = plan.some(i => i.backupFor && plan.some(p => p.id === i.backupFor));
  root.innerHTML = `
    <h2 class="boardtitle boardtitle--plan">${esc(kicker)}</h2>
    ${timelineHtml(now)}
    ${hasBackup ? `<div class="plan-note"><strong>If you win</strong> The fallback steps are marked "Not needed" and left out of the calendar file. Calendars can't remove reminders you already imported.</div>` : ''}`;
}

function updatePlanBadge(){
  const el = document.getElementById('planCount');
  el.textContent = plan.length ? String(plan.length) : '';
  el.hidden = !plan.length;
}

function updateClock(){
  const el = document.getElementById('etClock');
  const now = Date.now();
  const text = `${weekdayOf(nyDateStr(now))} · ${fmtDay(nyDateStr(now)).replace(/^\w+, /, '')} · ${fmtClock(now).toUpperCase()} ET`;
  if (el.textContent !== text) el.textContent = text;
}

// ---------- Re-render, keeping the keyboard where it was ----------
let hadPlan = false;
function renderPlanner(){
  updatePlanBadge();
  if (currentView === 'shows') return;
  const focusId = document.activeElement?.dataset?.focusId;
  renderBoard();
  renderPlan();
  updateClock();
  shellGrid.classList.toggle('has-plan', plan.length > 0);
  // Tell screen-reader users when the plan column first appears.
  if (plan.length && !hadPlan) document.getElementById('planLive').textContent = 'Your plan is open. Your steps are listed in order.';
  hadPlan = plan.length > 0;
  if (focusId) document.querySelector(`[data-focus-id="${CSS.escape(focusId)}"]`)?.focus({ preventScroll: true });
}

// ---------- Views ----------
function setView(view, opts = {}){
  if (!VIEWS.includes(view)) view = 'shows';
  const changed = view !== currentView;
  if (changed && document.body.classList.contains('panel-open')) closePanel();
  currentView = view;
  document.body.dataset.view = view;
  cardList.hidden = view !== 'shows';
  shell.hidden = view === 'shows';
  document.querySelectorAll('.view-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  if (!opts.initial) {
    const url = new URL(location.href);
    view === 'shows' ? url.searchParams.delete('view') : url.searchParams.set('view', view);
    history.replaceState(null, '', url);
  }
  if (view === 'shows') { if (!opts.initial) render(); } else renderPlanner();
}

function initPlanner(){
  loadPrefs();
  syncPlannerForm();

  document.querySelectorAll('.view-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  const form = document.getElementById('plannerForm');
  form.addEventListener('input', (e) => {
    if (e.target.id !== 'pbBudget') return;
    const v = Number(e.target.value);
    prefs.budget = v >= ANY_PRICE_STEP ? 0 : v;
    document.getElementById('pbBudgetOut').textContent = prefs.budget ? `$${prefs.budget}` : 'Any price';
    savePrefs();
    renderBoard();
  });
  document.getElementById('plannerShell').addEventListener('click', (e) => {
    const day = e.target.closest('[data-day]');
    const party = e.target.closest('[data-party]');
    const can = e.target.closest('[data-will], #pbStudent, #pbYouth');
    if (day) prefs.dayOffset = Number(day.dataset.day);
    else if (party) prefs.party = Number(party.dataset.party);
    else if (can) {
      if (can.dataset.will) prefs.will[can.dataset.will] = !prefs.will[can.dataset.will];
      else if (can.id === 'pbStudent') prefs.student = !prefs.student;
      else prefs.youth = !prefs.youth;
    } else return;
    savePrefs();
    syncPlannerForm();
    renderBoard();
  });

  const onTap = (e) => {
    const view = e.target.closest('.linklike[data-view]'); // not body[data-view]
    if (view) { setView(view.dataset.view); return; }
    const title = e.target.closest('[data-show]');
    if (title) { selectShow(title.dataset.show); return; }
    const add = e.target.closest('[data-plan]');
    if (add) {
      const existing = planItemFor(add.dataset.plan);
      if (existing) removeFromPlan(existing.id);
      else if (boardRows.has(add.dataset.plan)) {
        const row = boardRows.get(add.dataset.plan);
        const parent = backupParentFor(row);
        addToPlan(row, parent ? parent.id : null);
        document.getElementById('planLive').textContent = `${row.show.title} added to your plan${parent ? ' as a backup for ' + parent.title : ''}.`;
      }
      renderPlanner();
      return;
    }
    const status = e.target.closest('[data-status]');
    if (status) { setPlanStatus(status.dataset.id, status.dataset.status); renderPlanner(); return; }
    const remove = e.target.closest('[data-remove]');
    if (remove) { removeFromPlan(remove.dataset.remove); renderPlanner(); return; }
  };
  boardMain.addEventListener('click', onTap);
  planView.addEventListener('click', onTap);
  document.getElementById('planExport').addEventListener('click', () => {
    const n = downloadIcs();
    document.getElementById('planMsg').textContent = n
      ? `Downloaded ${n} reminder${n === 1 ? '' : 's'}. Calendars can't cancel them for you: backup reminders say "only if you didn't win".`
      : 'Nothing to export: every step in your plan has passed or no longer applies.';
  });

  const v = new URLSearchParams(location.search).get('view');
  setView(VIEWS.includes(v) ? v : 'shows', { initial: true });
  loadAccessData().then(renderPlanner);

  // One clock for every countdown. When one hits zero the lane it belongs
  // to changes, so the whole view is rebuilt.
  setInterval(tick, 1000);
  document.addEventListener('visibilitychange', tick);
}

function tick(){
  if (document.hidden || currentView === 'shows') return;
  const now = Date.now();
  updateClock();
  let rebuild = false;
  document.querySelectorAll('.cd[data-target]').forEach(el => {
    const left = Number(el.dataset.target) - now;
    if (left <= 0) { rebuild = true; return; }
    const text = fmtCountdown(left);
    if (el.textContent !== text) el.textContent = text;
    const soon = left < 3600000;
    el.classList.toggle('cd--soon', soon);
    const row = el.closest('.brow');
    if (row && !row.classList.contains('brow--wait') && !row.querySelector('.chip-note--pending')) row.classList.toggle('brow--soon', soon);
  });
  if (rebuild) renderPlanner();
}
