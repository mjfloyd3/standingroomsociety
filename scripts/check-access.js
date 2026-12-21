// Checks data/access.json by hand or in CI: `node scripts/check-access.js`.
// Errors (exit 1): structure problems, unknown template, duplicate rule id,
//   an access.json slug that is not in shows.json is only a warning.
// Warnings (exit 0): orphan slugs, rules never verified or past the stale
//   cutoff, and rules older than the show's discountCheckedAt (the free text
//   was re-checked after the structured rule).
// Never writes anything. Dependency-free on purpose.
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const access = JSON.parse(fs.readFileSync(path.join(DATA, 'access.json'), 'utf8'));
const { shows } = JSON.parse(fs.readFileSync(path.join(DATA, 'shows.json'), 'utf8'));
const bySlug = new Map(shows.map(s => [s.slug, s]));

const STALE_DAYS = 60;   // keep in step with ACCESS_CONFIG in the app
const TYPES = ['lottery', 'rush', 'standing_room', 'promo'];
const TIMING_KEYS = { lottery: ['entryOpens', 'entryCloses'], rush: ['opens'], standing_room: ['opens'], promo: ['pickupFrom'] };
const errors = [], warnings = [];
let samples = 0;
const err = (m) => errors.push(m), warn = (m) => warnings.push(m);

const validAnchor = a => a && typeof a === 'object' && (
  (Number.isInteger(a.day) && a.day <= 0 && /^([01]\d|2[0-3]):[0-5]\d$/.test(a.at || '')) ||
  (Number.isInteger(a.beforeCurtain) && a.beforeCurtain >= 0));
const daysAgo = iso => (Date.now() - new Date(iso + 'T00:00:00Z').getTime()) / 864e5;

if (access.schemaVersion !== 1) err('schemaVersion must be 1');
const templates = access.templates || {};

for (const [slug, entry] of Object.entries(access.shows || {})) {
  const show = bySlug.get(slug);
  if (!show) warn(`${slug}: not in shows.json (closed or renamed?)`);
  const ids = new Set();
  for (const rule of entry.rules || []) {
    const at = `${slug} / ${rule.id}`;
    if (!/^[a-z0-9-]{1,80}$/.test(rule.id || '')) err(`${at}: bad or missing id`);
    if (ids.has(rule.id)) err(`${at}: duplicate id`);
    ids.add(rule.id);
    if (rule.extends && !templates[rule.extends]) err(`${at}: unknown template "${rule.extends}"`);
    const merged = { ...(templates[rule.extends] || {}), ...rule };
    if (!TYPES.includes(merged.type)) err(`${at}: type must be one of ${TYPES.join(', ')}`);
    if (!merged.label) err(`${at}: missing label`);
    const t = merged.timing;
    if (!t) warn(`${at}: no timing (will show as text only)`);
    else {
      if (t.kind !== merged.type) err(`${at}: timing.kind "${t.kind}" does not match type "${merged.type}"`);
      for (const k of TIMING_KEYS[t.kind] || []) if (!validAnchor(t[k])) err(`${at}: timing.${k} is missing or malformed`);
    }
    if (merged.price && !(merged.price.low <= merged.price.high)) err(`${at}: price.low must be <= price.high`);
    if (!('lastVerified' in rule)) err(`${at}: lastVerified is required (use null if unverified)`);
    else if (rule.placeholder) samples++;   // sample data: only ever shown with ?demo=1
    else if (rule.lastVerified === null) warn(`${at}: never verified, will not get a countdown`);
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(rule.lastVerified)) err(`${at}: lastVerified must be YYYY-MM-DD`);
    else {
      if (daysAgo(rule.lastVerified) > STALE_DAYS) warn(`${at}: verified ${Math.floor(daysAgo(rule.lastVerified))} days ago (stale after ${STALE_DAYS})`);
      if (show && show.discountCheckedAt && show.discountCheckedAt > rule.lastVerified) warn(`${at}: shows.json text was checked ${show.discountCheckedAt}, after this rule (${rule.lastVerified})`);
    }
  }
}

for (const w of warnings) console.warn('warn  ' + w);
for (const e of errors) console.error('error ' + e);
console.log(`${Object.keys(access.shows || {}).length} shows, ${samples} sample rules (demo only), ${errors.length} errors, ${warnings.length} warnings`);
process.exit(errors.length ? 1 : 0);
