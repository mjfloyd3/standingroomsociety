// The board ("what can I get into, and by when?") and the plan view.
// Depends on time.js, access.js, plan.js and report-stats.js, plus esc(),
// linkify(), parseOffer(), selectShow() and the shows list from app.js (all
// used at call time, so load order only matters for initPlanner() being
// called after app.js has defined them).
const VIEWS = ['shows', 'board', 'plan'];
const PREFS_KEY = 'srs-board-prefs-v1';
const BUDGETS = [[0, 'Any price'], [30, 'Up to $30'], [40, 'Up to $40'], [50, 'Up to $50'], [60, 'Up to $60'], [80, 'Up to $80']];
const WILL_TYPES = ['lottery', 'rush', 'standing_room', 'promo'];

const prefs = {
  dayOffset: 0, budget: 0, party: 1,
  will: { lottery: true, rush: true, standing_room: true, promo: true },
  student: false, youth: false
};
let boardRows = new Map();   // key -> row, from the last render, for "Add to plan"

const boardView = document.getElementById('boardView');
const planView = document.getElementById('planView');

function loadPrefs(){
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY));
    if (!saved) return;
    Object.assign(prefs, saved, { will: { ...prefs.will, ...(saved.will || {}) } });
    if (!(prefs.dayOffset >= 0 && prefs.dayOffset <= 6)) prefs.dayOffset = 0;
  } catch { /* defaults */ }
}
function savePrefs(){
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* not saved */ }
}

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

function typeBubble(type){
  const m = TYPE_META[type];
  return `<span class="brow__icon brow__icon--${m.css}" aria-hidden="true"><i class="bi ${m.icon}"></i></span>`;
}

function rowHtml(row, now){
  const { show, rule } = row;
  const m = TYPE_META[rule.type];
  const inPlan = Boolean(planItemFor(row.key));
  const elig = eligibilityText(rule);
  const limit = rule.ticketLimit ? `Limit ${rule.ticketLimit}` : '';
  const extra = [effortOf(rule), elig, limit].filter(Boolean).map(esc).join(' · ');
  const countdown = row.targetMs != null
    ? `<span class="cd" data-target="${row.targetMs}" aria-hidden="true">${fmtCountdown(row.targetMs - now)}</span>` : '';
  const stateChip = row.state === 'open'
    ? '<span class="chip-note chip-note--open">Open now</span>'
    : '<span class="chip-note chip-note--pending">Not open yet</span>';
  const abs = row.shownAt != null
    ? `<span class="brow__abs">${row.state === 'upcoming' ? 'Opens' : row.closesMs != null ? 'Closes' : 'Curtain'} ${esc(fmtWhen(row.shownAt))} ET</span>` : '';
  return `
    <li class="brow brow--${m.css}" data-key="${esc(row.key)}">
      <div class="brow__type">${typeBubble(rule.type)}<span class="brow__typetext"><span class="brow__typename">${esc(m.label)}</span><span class="brow__rulelabel">${esc(rule.label)}</span></span></div>
      <div class="brow__show">
        <button type="button" class="brow__title" data-show="${esc(showId(show))}" data-focus-id="t-${esc(row.key)}">${esc(show.title)}</button>
        <span class="brow__meta">${esc(show.theater)}${row.curtain ? ` · ${esc(row.curtain.label)} show` : ''}</span>
      </div>
      <div class="brow__price">
        <strong>${rule.price ? esc(priceText(rule.price.low, rule.price.high)) : '<span class="brow__noprice">Price not listed</span>'}</strong>
        <span class="brow__extra">${extra}</span>
      </div>
      <div class="brow__clock">
        <span class="brow__state">${stateChip}</span>
        <span class="brow__count"><span class="brow__verb">${row.targetMs != null ? esc(row.verb) : ''}</span> ${countdown}</span>
        ${abs}
      </div>
      <div class="brow__trust">${freshChip(row.fr)}${reportStatsInline(show.slug, rule.type)}</div>
      <div class="brow__actions">
        <button type="button" class="btn-plan${inPlan ? ' is-added' : ''}" data-plan="${esc(row.key)}" data-focus-id="p-${esc(row.key)}" aria-pressed="${inPlan}">
          <i class="bi ${inPlan ? 'bi-check-lg' : 'bi-plus-lg'}" aria-hidden="true"></i>${inPlan ? 'In plan' : 'Add to plan'}<span class="visually-hidden"> ${esc(show.title)} ${esc(rule.label)}${inPlan ? ', remove' : ''}</span>
        </button>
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

function laneHtml(title, note, rows, now){
  if (!rows.length) return '';
  return `
    <section class="lane" aria-label="${esc(title)}">
      <h2 class="group-title">${esc(title)} <span class="lane__count">${rows.length}</span></h2>
      <p class="lane__note">${esc(note)}</p>
      <ul class="board">${rows.map(r => rowHtml(r, now)).join('')}</ul>
    </section>`;
}

function renderBoard(){
  const lanes = document.getElementById('boardLanes');
  const note = document.getElementById('boardNote');
  if (!shows.length) { lanes.innerHTML = '<p class="board-empty">Loading shows…</p>'; note.textContent = ''; return; }
  fillDayOptions();
  const now = Date.now();
  const dateStr = boardDate();
  const b = buildBoard(dateStr, now);
  boardRows = new Map([...b.enter, ...b.same].map(r => [r.key, r]));

  const timed = b.enter.length + b.same.length;
  const bits = [`All times Eastern (New York).`];
  if (b.closed) bits.push(`${b.closed} ${b.closed === 1 ? 'way in' : 'ways in'} for ${fmtDay(dateStr)} already closed.`);
  if (b.hidden) bits.push(`${b.hidden} hidden by your answers above.`);
  if (DEMO) bits.push('Sample data is on (?demo=1): rows marked "Sample data" are not real.');
  note.textContent = bits.join(' ');

  let html = laneHtml('Enter by', 'Lotteries to enter before the window closes. Sorted by deadline.', b.enter, now)
           + laneHtml('Same day', 'Rush, standing room and promo-code tickets. Sorted by what happens next.', b.same, now);
  if (!timed) {
    html += `<p class="board-empty">Nothing with a confirmed time fits ${esc(fmtDay(dateStr))} right now.${prefs.dayOffset === 0 ? ' Try another day, or loosen your answers.' : ' Try loosening your answers.'} The offers below have no verified timing.</p>`;
  }
  if (b.more.length) {
    html += `
      <section class="lane lane--more" aria-label="More ways in">
        <details class="more"${timed ? '' : ' open'}>
          <summary class="group-title more__summary">More ways in <span class="lane__count">${b.more.length}</span></summary>
          <p class="lane__note">Offers without verified timing, so no countdown. Check the show's site before you go.</p>
          <ul class="more__list">${b.more.map(moreItemHtml).join('')}</ul>
        </details>
      </section>`;
  }
  lanes.innerHTML = html;
}

// ---------- Rendering: plan ----------
function stepLiHtml(item, step, cancelled, now){
  const future = step.at > now;
  const when = `${esc(fmtWhen(step.at))} ET`;
  const cd = future && !cancelled ? `<span class="cd" data-target="${step.at}" aria-hidden="true">${fmtCountdown(step.at - now)}</span>` : '';
  return `<li class="pstep${future ? '' : ' pstep--past'}"><span class="pstep__label">${esc(step.label)}</span> <span class="pstep__when">${when}${future ? '' : ' (passed)'}</span> ${cd}</li>`;
}

function planCardHtml(item, now, nested){
  const m = TYPE_META[item.type];
  const state = backupState(item);
  const cancelled = state === 'cancelled';
  const children = plan.filter(p => p.backupFor === item.id);
  const changed = planItemChanged(item), gone = planItemGone(item);
  const stateText = state === 'cancelled' ? "Not needed: you won." : state === 'needed' ? "Your fallback now: you didn't win." : state === 'standby' ? "Only if you don't win." : '';

  const statusBtns = item.type === 'lottery'
    ? `<div class="pcard__status" role="group" aria-label="What happened with ${esc(item.title)}">${[['entered', 'I entered'], ['won', 'I won'], ['lost', "Didn't win"]].map(([s, label]) =>
        `<button type="button" class="chip chip--small" data-status="${s}" data-id="${esc(item.id)}" data-focus-id="s-${esc(item.id)}-${s}" aria-pressed="${item.status === s}">${label}</button>`).join('')}</div>`
    : '';
  const cands = backupCandidates(item);
  const backupSel = cands.length
    ? `<label class="pcard__backup">Backup for <select data-backup="${esc(item.id)}" data-focus-id="b-${esc(item.id)}"><option value="">Nothing</option>${cands.map(c =>
        `<option value="${esc(c.id)}"${c.id === item.backupFor ? ' selected' : ''}>${esc(c.title)} lottery</option>`).join('')}</select></label>` : '';

  return `
    <article class="pcard pcard--${m.css}${cancelled ? ' pcard--cancelled' : ''}${nested ? ' pcard--nested' : ''}" data-id="${esc(item.id)}">
      <header class="pcard__head">
        <span class="brow__icon brow__icon--${m.css}" aria-hidden="true"><i class="bi ${m.icon}"></i></span>
        <div class="pcard__titles">
          <button type="button" class="pcard__title" data-show="${esc(item.slug)}">${esc(item.title)}</button>
          <span class="pcard__meta">${esc(m.label)}: ${esc(item.ruleLabel)}${item.priceText ? ' · ' + esc(item.priceText) : ''} · ${esc(fmtDay(item.date))}${item.curtainLabel ? ' ' + esc(item.curtainLabel) : ''}</span>
        </div>
        <button type="button" class="pcard__remove" data-remove="${esc(item.id)}" data-focus-id="r-${esc(item.id)}" aria-label="Remove ${esc(item.title)} from plan"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
      </header>
      ${item.sample ? '<p class="pcard__flag pcard__flag--sample">Sample data, not a real offer.</p>' : ''}
      ${gone ? '<p class="pcard__flag">This offer is no longer listed. Check the show\'s site.</p>' : changed ? '<p class="pcard__flag">This offer changed since you added it. Check the times again.</p>' : ''}
      ${stateText ? `<p class="pcard__state">${esc(stateText)}</p>` : ''}
      <ul class="pcard__steps">${item.steps.map(s => stepLiHtml(item, s, cancelled, now)).join('')}</ul>
      ${statusBtns}${backupSel}
      ${children.length ? `<div class="pcard__backups"><h3 class="pcard__sub">If you don't win</h3>${children.map(c => planCardHtml(c, now, true)).join('')}</div>` : ''}
    </article>`;
}

function renderPlan(){
  updatePlanBadge();
  const now = Date.now();
  const root = document.getElementById('planBody');
  if (!plan.length) {
    root.innerHTML = `<p class="board-empty plan-empty">Your plan is empty. Add a lottery or a same-day line from the <button type="button" class="linklike" data-view="board">Board</button>.</p>`;
    document.getElementById('planActions').hidden = true;
    return;
  }
  document.getElementById('planActions').hidden = false;
  document.getElementById('planStorage').hidden = planStorageOk;

  const top = plan.filter(i => !(i.backupFor && plan.some(p => p.id === i.backupFor)));
  const firstAt = i => Math.min(...i.steps.map(s => s.at), Infinity);
  const days = [...new Set(top.map(i => i.date))].sort();

  // the soonest reminder still ahead, among steps that still matter
  const upcoming = plan.filter(i => backupState(i) !== 'cancelled')
    .flatMap(i => i.steps.filter(s => s.remind !== null && s.at > now).map(s => ({ i, s })))
    .sort((a, b) => a.s.at - b.s.at)[0];
  const next = upcoming
    ? `<p class="plan-next"><span class="plan-next__label">Next up</span> ${esc(upcoming.s.label)}: ${esc(upcoming.i.title)} <span class="cd" data-target="${upcoming.s.at}" aria-hidden="true">${fmtCountdown(upcoming.s.at - now)}</span> <span class="brow__abs">${esc(fmtWhen(upcoming.s.at))} ET</span></p>` : '';

  root.innerHTML = next + days.map(d => `
    <section class="plan-day" aria-label="${esc(fmtDay(d))}">
      <h2 class="group-title">${esc(fmtDay(d))}</h2>
      ${top.filter(i => i.date === d).sort((a, b) => firstAt(a) - firstAt(b)).map(i => planCardHtml(i, now, false)).join('')}
    </section>`).join('');
}

function updatePlanBadge(){
  const el = document.getElementById('planCount');
  el.textContent = plan.length ? String(plan.length) : '';
  el.hidden = !plan.length;
}

// ---------- Re-render, keeping the keyboard where it was ----------
function renderPlanner(){
  updatePlanBadge();
  if (currentView === 'shows') return;
  const focusId = document.activeElement?.dataset?.focusId;
  if (currentView === 'board') renderBoard(); else renderPlan();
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
  boardView.hidden = view !== 'board';
  planView.hidden = view !== 'plan';
  document.querySelectorAll('.view-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  if (!opts.initial) {
    const url = new URL(location.href);
    view === 'shows' ? url.searchParams.delete('view') : url.searchParams.set('view', view);
    history.replaceState(null, '', url);
  }
  if (view === 'shows') { if (!opts.initial) render(); } else renderPlanner();
}

// ---------- Planner form ----------
function fillDayOptions(){
  const sel = document.getElementById('pbDay');
  const today = nyTodayStr();
  const wanted = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  if (sel.options.length === 7 && sel.options[0].value === today) { sel.value = wanted[prefs.dayOffset]; return; }
  sel.innerHTML = wanted.map((d, i) => `<option value="${d}">${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : weekdayOf(d)} · ${esc(fmtDay(d))}</option>`).join('');
  sel.value = wanted[prefs.dayOffset];
}

function syncPlannerForm(){
  fillDayOptions();
  document.getElementById('pbBudget').value = String(prefs.budget);
  document.getElementById('pbParty').value = String(prefs.party);
  document.querySelectorAll('[data-will]').forEach(b => b.setAttribute('aria-pressed', String(prefs.will[b.dataset.will])));
  document.getElementById('pbStudent').setAttribute('aria-pressed', String(prefs.student));
  document.getElementById('pbYouth').setAttribute('aria-pressed', String(prefs.youth));
}

function initPlanner(){
  loadPrefs();
  document.getElementById('pbBudget').innerHTML = BUDGETS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  document.getElementById('pbParty').innerHTML = [1, 2, 3, 4].map(n => `<option value="${n}">${n} ${n === 1 ? 'person' : 'people'}</option>`).join('');
  syncPlannerForm();

  document.querySelectorAll('.view-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  document.getElementById('plannerForm').addEventListener('change', (e) => {
    if (e.target.id === 'pbDay') prefs.dayOffset = Math.max(0, daysBetween(nyTodayStr(), e.target.value));
    if (e.target.id === 'pbBudget') prefs.budget = Number(e.target.value);
    if (e.target.id === 'pbParty') prefs.party = Number(e.target.value);
    savePrefs();
    renderBoard();
  });
  document.getElementById('plannerForm').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-will], #pbStudent, #pbYouth');
    if (!chip) return;
    if (chip.dataset.will) prefs.will[chip.dataset.will] = !prefs.will[chip.dataset.will];
    else if (chip.id === 'pbStudent') prefs.student = !prefs.student;
    else prefs.youth = !prefs.youth;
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
      else if (boardRows.has(add.dataset.plan)) addToPlan(boardRows.get(add.dataset.plan));
      renderPlanner();
      return;
    }
    const status = e.target.closest('[data-status]');
    if (status) { setPlanStatus(status.dataset.id, status.dataset.status); renderPlanner(); return; }
    const remove = e.target.closest('[data-remove]');
    if (remove) { removeFromPlan(remove.dataset.remove); renderPlanner(); return; }
  };
  boardView.addEventListener('click', onTap);
  planView.addEventListener('click', onTap);
  planView.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-backup]');
    if (sel) { setPlanBackup(sel.dataset.backup, sel.value); renderPlanner(); }
  });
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
  let rebuild = false;
  document.querySelectorAll('.cd[data-target]').forEach(el => {
    const left = Number(el.dataset.target) - now;
    if (left <= 0) { rebuild = true; return; }
    const text = fmtCountdown(left);
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('cd--soon', left < 3600000);
  });
  if (rebuild) renderPlanner();
}
