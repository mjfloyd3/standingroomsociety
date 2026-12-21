// The structured access layer: data/access.json (hand-maintained, never
// touched by the scraper) joined to data/shows.json by show slug.
//
// A show resolves to "ways in" from one or both sources:
//   * access.json rules: have timing, so they can sit on the board.
//   * shows.json discount text: kept as the fallback for any show without
//     rules (or alongside rules when discountText is "append").
// Rules marked placeholder are sample data and only load with ?demo=1.
const ACCESS_CONFIG = {
  freshDays: 30,   // up to this old: shown as verified
  staleDays: 60    // older (or never verified): no countdown, "More ways in" only
};
const DEMO = new URLSearchParams(location.search).get('demo') === '1';

let accessData = { templates: {}, shows: {} };

async function loadAccessData(){
  try {
    const res = await fetch('data/access.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('Bad response: ' + res.status);
    const data = await res.json();
    if (data.schemaVersion !== 1) throw new Error('Unknown access.json schemaVersion');
    accessData = { templates: data.templates || {}, shows: data.shows || {} };
  } catch (err) {
    // Without it the site behaves exactly as before: text offers only.
    console.warn('Could not load data/access.json.', err);
    accessData = { templates: {}, shows: {} };
  }
}

const isPlainObject = v => v && typeof v === 'object' && !Array.isArray(v);

// Template first, then the rule on top. Objects (where, eligibility, timing,
// source) merge one level deep; anything else the rule sets replaces.
function resolveRule(rule){
  const tpl = accessData.templates[rule.extends] || {};
  const out = { ...tpl };
  for (const [k, v] of Object.entries(rule)) {
    out[k] = isPlainObject(v) && isPlainObject(tpl[k]) ? { ...tpl[k], ...v } : v;
  }
  return out;
}

function activeRules(slug){
  const entry = accessData.shows[slug];
  if (!entry) return [];
  return (entry.rules || []).filter(r => DEMO || !r.placeholder).map(resolveRule);
}

const PLACEHOLDER_TEXT = /^check the show/i;

// Free-text offers from shows.json, parsed. The "check the official site"
// placeholder isn't a way in, so it is left out.
function textOffersFor(show){
  return (show.discount || []).filter(t => !PLACEHOLDER_TEXT.test(t)).map(parseOffer);
}

// ---------- Freshness ----------
function agoText(days){
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}

// level: sample | fresh | check | stale | unverified
function freshnessOf(dateStr, isSample){
  if (isSample) return { level: 'sample', days: null, label: 'Sample data' };
  if (!dateStr) return { level: 'unverified', days: null, label: 'Not verified yet' };
  const days = daysBetween(dateStr, nyTodayStr());
  const when = agoText(days);
  if (days <= ACCESS_CONFIG.freshDays) return { level: 'fresh', days, label: `Verified ${when}` };
  if (days <= ACCESS_CONFIG.staleDays) return { level: 'check', days, label: `Verified ${when}. Check before you go` };
  return { level: 'stale', days, label: `Last checked ${days} days ago` };
}

const ruleFreshness = rule => freshnessOf(rule.lastVerified, rule.placeholder);
const textFreshness = show => freshnessOf(show.discountCheckedAt, false);

// ---------- Types ----------
// css is the suffix of the existing .kind--* / .offer__icon--* classes.
const TYPE_META = {
  lottery:       { label: 'Lottery',        css: 'lottery',  icon: 'bi-dice-5-fill' },
  rush:          { label: 'Rush',           css: 'rush',     icon: 'bi-lightning-fill' },
  standing_room: { label: 'Standing room',  css: 'standing', icon: 'bi-person-standing' },
  promo:         { label: 'Promo code',     css: 'promo',    icon: 'bi-ticket-perforated-fill' },
  age:           { label: 'Age-restricted', css: 'promo',    icon: 'bi-person-badge-fill' }
};
const TYPE_ORDER = ['lottery', 'rush', 'standing_room', 'promo', 'age'];
const TEXT_KIND_TO_TYPE = { lottery: 'lottery', rush: 'rush', standing: 'standing_room', age: 'age' };

// How much effort it takes, from the access type. Fixed wording, not measured.
function effortOf(rule){
  if (rule.type === 'lottery') return 'Enter online';
  if (rule.type === 'promo') return 'Promo code + ID';
  if (rule.type === 'standing_room') return 'Box office, if sold out';
  return rule.where?.kind === 'app' ? 'In the app' : 'Box-office line';
}

// ---------- Prices by access type ----------
function priceText(low, high){
  if (low === null || low === undefined) return '';
  return high && high !== low ? `${formatPrice(low)}–${formatPrice(high).slice(1)}` : formatPrice(low);
}

// One entry per access type the show has, cheapest first within a type:
// [{ type, low, high }]. From the rules when there are any, plus the text
// offers when there are none (or the show appends them).
function priceSummary(show){
  const found = new Map();
  const note = (type, low, high) => {
    if (!type || low === null || low === undefined) return;
    const cur = found.get(type);
    if (!cur || low < cur.low) found.set(type, { type, low, high: high ?? low });
  };
  const rules = activeRules(show.slug);
  rules.forEach(r => r.price && note(r.type, r.price.low, r.price.high));
  if (!rules.length || accessData.shows[show.slug]?.discountText === 'append') {
    textOffersFor(show).forEach(o => note(TEXT_KIND_TO_TYPE[o.kind], o.low, o.high));
  }
  return TYPE_ORDER.filter(t => found.has(t)).map(t => found.get(t));
}

// Types a show has at all, even when no price is known (for the card chips).
function typesOf(show){
  const types = new Set();
  const rules = activeRules(show.slug);
  rules.forEach(r => types.add(r.type));
  if (!rules.length || accessData.shows[show.slug]?.discountText === 'append') {
    textOffersFor(show).forEach(o => TEXT_KIND_TO_TYPE[o.kind] && types.add(TEXT_KIND_TO_TYPE[o.kind]));
  }
  return TYPE_ORDER.filter(t => types.has(t));
}

// ---------- Plain-language timing ----------
function hhmmText(hhmm){
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}${m ? ':' + pad2(m) : ''}${h < 12 ? 'am' : 'pm'}`;
}

function anchorText(a){
  if (!a) return '';
  if ('beforeCurtain' in a) {
    const m = a.beforeCurtain;
    if (m === 0) return 'at curtain';
    return m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'} before curtain` : `${m} minutes before curtain`;
  }
  const when = hhmmText(a.at);
  if (a.day === 0) return `${when} on the day`;
  if (a.day === -1) return `${when} the day before`;
  return `${when}, ${-a.day} days before`;
}

function describeTiming(rule){
  const t = rule.timing;
  if (!t) return '';
  if (t.kind === 'lottery') {
    return `Enter ${anchorText(t.entryOpens)} to ${anchorText(t.entryCloses)}` +
      (t.resultsBy ? `. Results by ${anchorText(t.resultsBy)}` : '') +
      (t.claimWithin ? `. Claim within ${t.claimWithin.minutes} minutes` : '');
  }
  if (t.kind === 'rush') return `Opens ${anchorText(t.opens)}${t.closes ? `, until ${anchorText(t.closes)}` : ''}`;
  if (t.kind === 'standing_room') return `Opens ${anchorText(t.opens)}${t.onlyIfSoldOut ? ', only if sold out' : ''}`;
  if (t.kind === 'promo') return `Pick up from ${anchorText(t.pickupFrom)}`;
  return '';
}

function eligibilityText(rule){
  const e = rule.eligibility || {};
  const parts = [];
  if (e.studentId) parts.push('Student ID');
  if (e.maxAge) parts.push(`Ages ${e.maxAge} and under`);
  if (e.minAge) parts.push(`Ages ${e.minAge} and over`);
  if (e.govId) parts.push('Government ID');
  if (e.notes && !parts.length) parts.push(e.notes);
  return parts.join(' · ');
}

// Where to act on it: a link when there is one.
function whereHtml(rule){
  const w = rule.where || {};
  const name = w.name ? esc(w.name) : '';
  if (w.url) return `<a href="${esc(withUtmSource(w.url))}" target="_blank" rel="noopener">${name || 'Link'}</a>`;
  return name;
}
