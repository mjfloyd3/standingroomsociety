// The plan: ways in the visitor has chosen, with fallbacks across days,
// kept in localStorage (no accounts) and exportable as .ics reminders.
//
// A plan item is a snapshot taken when it was added: show, rule, the day and
// the exact moments (UTC ms) that matter. Lottery items track what happened
// (planned / entered / won / lost). Any other item can be linked as the
// backup for a lottery; a win cancels it, a loss makes it the live fallback.
const PLAN_KEY = 'srs-plan-v1';
let plan = [];
let planStorageOk = true;

function loadPlan(){
  try {
    const saved = JSON.parse(localStorage.getItem(PLAN_KEY));
    plan = Array.isArray(saved?.items) ? saved.items : [];
  } catch {
    plan = [];
    planStorageOk = false;
  }
}

function savePlan(){
  try {
    localStorage.setItem(PLAN_KEY, JSON.stringify({ v: 1, items: plan }));
    planStorageOk = true;
  } catch {
    planStorageOk = false; // private mode or storage full: the plan lives until the page closes
  }
}

const newPlanId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const STEP_LABELS = {
  rush: 'Rush opens',
  standing_room: 'Standing room opens',
  promo: 'Promo-code tickets available'
};

// When a rule's moments are known, in the shape the plan stores.
function stepsForRow(row){
  const steps = [];
  if (row.rule.type === 'lottery') {
    steps.push({ key: 'enter', label: 'Enter before it closes', at: row.closesMs, remind: 60 });
    if (row.resultsMs) steps.push({ key: 'results', label: 'Results due', at: row.resultsMs, remind: 0 });
  } else {
    steps.push({ key: 'go', label: STEP_LABELS[row.rule.type] || 'Opens', at: row.opensMs, remind: 30 });
  }
  if (row.curtainMs) steps.push({ key: 'curtain', label: 'Curtain', at: row.curtainMs, remind: null });
  return steps.filter(s => s.at);
}

const ruleSignature = rule => JSON.stringify([rule.timing, rule.price, rule.lastVerified]);

function planKeyOf(row){ return row.key; }
function planItemFor(key){ return plan.find(i => i.key === key); }

function addToPlan(row, backupFor = null){
  if (planItemFor(planKeyOf(row))) return;
  plan.push({
    id: newPlanId(),
    key: planKeyOf(row),
    slug: row.show.slug || row.show.title,
    title: row.show.title,
    theater: row.show.theater,
    address: row.show.address || '',
    ruleId: row.rule.id,
    ruleLabel: row.rule.label,
    type: row.rule.type,
    priceText: row.rule.price ? priceText(row.rule.price.low, row.rule.price.high) : '',
    sample: Boolean(row.rule.placeholder),
    date: row.dateStr,
    curtainLabel: row.curtain ? row.curtain.label : null,
    steps: stepsForRow(row),
    sig: ruleSignature(row.rule),
    status: 'planned',
    backupFor,
    addedAt: Date.now()
  });
  savePlan();
}

function removeFromPlan(id){
  plan = plan.filter(i => i.id !== id);
  plan.forEach(i => { if (i.backupFor === id) i.backupFor = null; });
  savePlan();
}

// Clicking the active status again clears it.
function setPlanStatus(id, status){
  const item = plan.find(i => i.id === id);
  if (!item) return;
  item.status = item.status === status ? 'planned' : status;
  savePlan();
}

function setPlanBackup(id, parentId){
  const item = plan.find(i => i.id === id);
  if (item) { item.backupFor = parentId || null; savePlan(); }
}

// Lotteries a non-lottery item could back up: same performance day.
function backupCandidates(item){
  if (item.type === 'lottery') return [];
  return plan.filter(p => p.type === 'lottery' && p.date === item.date);
}

// For a backup: 'cancelled' (you won), 'needed' (you didn't win) or 'standby'.
function backupState(item){
  const parent = item.backupFor && plan.find(p => p.id === item.backupFor);
  if (!parent) return null;
  return parent.status === 'won' ? 'cancelled' : parent.status === 'lost' ? 'needed' : 'standby';
}

// Has the rule behind this item changed since it was added?
function planItemChanged(item){
  const entry = accessData.shows[item.slug];
  const rule = entry && activeRules(item.slug).find(r => r.id === item.ruleId);
  return Boolean(rule) && ruleSignature(rule) !== item.sig;
}

function planItemGone(item){
  if (item.sample && !DEMO) return true;
  return !activeRules(item.slug).some(r => r.id === item.ruleId);
}

// ---------- .ics export ----------
// Calendar files can't be cancelled once imported, so a backup's reminder
// says it only applies if the lottery wasn't won, and cancelled backups are
// left out of the file altogether.
function icsEscape(text){
  return String(text).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

// Lines over 75 octets must be folded with CRLF + space.
function icsFold(line){
  const out = [];
  let rest = line;
  while (new TextEncoder().encode(rest).length > 75) {
    let cut = 75;
    while (new TextEncoder().encode(rest.slice(0, cut)).length > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = ' ' + rest.slice(cut);
  }
  out.push(rest);
  return out.join('\r\n');
}

const icsStamp = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function buildIcs(nowMs = Date.now()){
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Standing Room Society//Plan//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  let events = 0;
  for (const item of plan) {
    const state = backupState(item);
    if (state === 'cancelled') continue;
    const parent = item.backupFor && plan.find(p => p.id === item.backupFor);
    for (const step of item.steps) {
      if (step.remind === null || step.at < nowMs) continue;
      const conditional = parent && state !== 'needed'
        ? `ONLY IF you did not win the ${parent.title} lottery. ` : '';
      const summary = `${parent ? 'Backup: ' : ''}${step.label}: ${item.title}${item.ruleLabel ? ' (' + item.ruleLabel + ')' : ''}`;
      const desc = `${conditional}${item.ruleLabel || ''}${item.priceText ? ' ' + item.priceText : ''} for ${fmtDay(item.date)}` +
        `${item.curtainLabel ? ' at ' + item.curtainLabel : ''}. Times are New York time. Check the official site before you go.`;
      lines.push(
        'BEGIN:VEVENT',
        `UID:${item.id}-${step.key}@standingroomsociety.com`,
        `DTSTAMP:${icsStamp(nowMs)}`,
        `DTSTART:${icsStamp(step.at)}`,
        `DTEND:${icsStamp(step.at + 15 * 60000)}`,
        `SUMMARY:${icsEscape(summary)}`,
        `DESCRIPTION:${icsEscape(desc)}`,
        `LOCATION:${icsEscape(`${item.theater}${item.address ? ', ' + item.address : ''}`)}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${icsEscape(summary)}`,
        `TRIGGER:${step.remind ? '-PT' + step.remind + 'M' : 'PT0S'}`,
        'END:VALARM',
        'END:VEVENT'
      );
      events++;
    }
  }
  lines.push('END:VCALENDAR');
  return { text: lines.map(icsFold).join('\r\n') + '\r\n', events };
}

function downloadIcs(){
  const { text, events } = buildIcs();
  if (!events) return 0;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'standing-room-plan.ics';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return events;
}

loadPlan();
