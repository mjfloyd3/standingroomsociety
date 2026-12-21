// Report statistics: tiers, feature flag and display slots.
//
// Everything here is OFF by default. With the flag off nothing is fetched and
// every slot renders as an empty string, so no "0 reports" or empty states
// ever appear. Figures come only from the report_stats() database function
// (supabase/schema.sql); nothing is estimated or invented on the client.
//
// Wording note: reports come from visitors who chose to share, so people
// with a strong experience (good or bad) are likelier to report. Every
// figure therefore carries its report count and a plain caveat.
const REPORT_CONFIG = {
  statsEnabled: false,   // THE feature flag. Preview locally: localStorage.setItem('srs-flag-stats', '1')
  summaryMin: 5,         // 5-14 reports: the existing per-method summary line
  statsMin: 15,          // 15+: success rate and median wait, "based on N reports"
  visibleReports: 3,     // reports shown before "Show N more"
  windowDays: 180        // recency window passed to report_stats()
};

function statsEnabled(){
  if (REPORT_CONFIG.statsEnabled) return true;
  try { return localStorage.getItem('srs-flag-stats') === '1'; } catch { return false; }
}

// `${slug}|${method}` -> row from report_stats()
const statsByKey = new Map();

async function loadReportStats(){
  if (!statsEnabled()) return;
  requireDb();
  const { data, error } = await db.rpc('report_stats', { p_days: REPORT_CONFIG.windowDays });
  if (error) throw error;
  statsByKey.clear();
  for (const row of data) statsByKey.set(`${row.show_slug}|${row.method}`, row);
}

// Text lines for one show + access type, or null when there is nothing to
// show (flag off, no data, or under the tier). type: lottery | rush |
// standing_room | promo.
function reportStatsLines(slug, type){
  if (!statsEnabled()) return null;
  const r = statsByKey.get(`${slug}|${type}`);
  if (!r || Number(r.n_reports) < REPORT_CONFIG.statsMin) return null;
  const n = Number(r.n_reports);
  const parts = [`${Math.round(Number(r.success_rate) * 100)}% ${type === 'lottery' ? 'won' : 'got a ticket'}`];
  if (type !== 'lottery' && Number(r.n_wait) >= REPORT_CONFIG.statsMin && r.median_wait_min !== null) {
    parts.push(`median wait ${Math.round(Number(r.median_wait_min))} min`);
  }
  if (type !== 'lottery' && Number(r.n_arrival) >= REPORT_CONFIG.statsMin && r.median_min_before_curtain !== null) {
    parts.push(`usually arrive ${Math.round(Number(r.median_min_before_curtain))} min before curtain`);
  }
  return { figures: parts.join(' · '), note: `Based on ${n} visitor reports. Their experience may not match yours.` };
}

// Inline slot (board rows). Empty string when there is nothing to show.
function reportStatsInline(slug, type){
  const s = reportStatsLines(slug, type);
  return s ? `<span class="rstat"><span class="rstat__figs">${esc(s.figures)}</span> <span class="rstat__note">${esc(s.note)}</span></span>` : '';
}

// Detail-panel slot: one block per access type that has data. Empty string
// when none does.
function reportStatsBlock(slug){
  if (!statsEnabled()) return '';
  const rows = ['lottery', 'rush', 'standing_room', 'promo'].flatMap(type => {
    const s = reportStatsLines(slug, type);
    return s ? [`<li><span class="rstat__type">${esc(TYPE_META[type].label)}</span> <span class="rstat__figs">${esc(s.figures)}</span><span class="rstat__note">${esc(s.note)}</span></li>`] : [];
  });
  return rows.length ? `<ul class="rstat-list" aria-label="Visitor report statistics">${rows.join('')}</ul>` : '';
}
