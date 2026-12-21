// New York clock helpers. Everything on the board is computed in
// America/New_York using the time of day, not just the weekday, whatever
// timezone the visitor's device is in. No libraries: Intl does the DST work.
const NY_TZ = 'America/New_York';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const nyPartsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: NY_TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'
});

function nyParts(ms){
  const o = {};
  for (const p of nyPartsFormat.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, weekday: o.weekday };
}

const pad2 = n => String(n).padStart(2, '0');

// "2026-12-21" for the New York calendar day containing this instant.
function nyDateStr(ms){
  const p = nyParts(ms);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

function nyTodayStr(){ return nyDateStr(Date.now()); }

function addDays(dateStr, n){
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

function daysBetween(fromStr, toStr){
  const f = fromStr.split('-').map(Number), t = toStr.split('-').map(Number);
  return Math.round((Date.UTC(t[0], t[1] - 1, t[2]) - Date.UTC(f[0], f[1] - 1, f[2])) / 864e5);
}

function weekdayOf(dateStr){
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

// Offset of New York from UTC at this instant, in ms (negative: behind UTC).
function nyOffsetMs(utcMs){
  const p = nyParts(utcMs);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

// The UTC instant at which a New York wall clock reads dateStr + "HH:MM".
// Looked up twice so a date that straddles a DST change still lands right.
function nyWallToUtc(dateStr, hhmm){
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const first = nyOffsetMs(guess);
  let utc = guess - first;
  const second = nyOffsetMs(utc);
  if (second !== first) utc = guess - second;
  return utc;
}

// "6pm", "6:30pm", "noon"-less: 12-hour clock in New York time.
function fmtClock(ms){
  return new Date(ms)
    .toLocaleTimeString('en-US', { timeZone: NY_TZ, hour: 'numeric', minute: '2-digit' })
    .replace(':00', '')
    .replace(/\s?([AP])M/, (_, a) => a.toLowerCase() + 'm');
}

// "Tue Dec 22" for a calendar day string.
function fmtDay(dateStr){
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
}

// "Today 6pm", "Tomorrow 9am", "Tue 9am", "Dec 30 9am" for an instant, in NY time.
function fmtWhen(ms){
  const day = nyDateStr(ms);
  const diff = daysBetween(nyTodayStr(), day);
  const dayText = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday'
    : diff > 1 && diff < 7 ? weekdayOf(day) : fmtDay(day).replace(/^\w+ /, '');
  return `${dayText} ${fmtClock(ms)}`;
}

// 93784000 -> "1d 2h", 7500000 -> "2h 05m", 754000 -> "12:34".
function fmtCountdown(remainingMs){
  const s = Math.max(0, Math.floor(remainingMs / 1000));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${pad2(m)}m`;
  return `${pad2(m)}:${pad2(sec)}`;
}

// ---------- Which performances a show has on a given day ----------
// "2pm", "7:30pm" -> "14:00", "19:30"; null if it isn't a plain clock time.
function parseClock(text){
  const m = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toLowerCase() === 'pm') h += 12;
  return `${pad2(h)}:${m[2] || '00'}`;
}

// Like mayPlayToday() in app.js, but for any day: false only when the show
// is known not to perform (not open yet, closed, or its listed schedule has
// no slot that weekday). Unknown schedules stay in.
function mayPlayOn(show, dateStr){
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const open = parseShowDate(show.opened);
  const inPreviews = /in previews|^opens/i.test(show.opened || '');
  if (open && open > date && !inPreviews) return false;
  const close = parseShowDate(show.closes);
  if (close && close < date) return false;
  if (!show.schedule || show.schedule === SCHEDULE_NOT_LISTED) return true;
  const parsed = parseSchedule(show.schedule);
  if (!parsed) return true;
  return parsed.days.some(day => day.day === weekdayOf(dateStr));
}

// Curtain times that day: a hand-entered override in access.json wins,
// otherwise the show's parsed schedule. [] when neither gives clock times.
// Each: { time: "19:30", utc: ms, label: "7:30pm", slot: "matinee"|"evening" }
function curtainsFor(show, dateStr, accessEntry){
  const wd = weekdayOf(dateStr);
  let times = accessEntry?.curtains?.[wd] || null;
  if (!times && show.schedule && show.schedule !== SCHEDULE_NOT_LISTED) {
    const parsed = parseSchedule(show.schedule);
    const day = parsed?.days.find(x => x.day === wd);
    if (day) times = day.times.split(/\s*(?:&|,)\s*/).map(parseClock).filter(Boolean);
  }
  return (times || []).map(time => {
    const utc = nyWallToUtc(dateStr, time);
    return { time, utc, label: fmtClock(utc), slot: Number(time.slice(0, 2)) < 17 ? 'matinee' : 'evening' };
  });
}
