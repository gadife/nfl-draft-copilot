// Post-week review: how did the team actually do? Reads a completed week's
// team page (actual "Fan Pts" vs "Proj Pts" per roster slot) plus the matchup
// score, and reports start/sit accuracy — the points left on the bench.
// Read-only. Never submits a roster move (CLAUDE.md: "must ask the manager
// first: anything touching the real league").
import { ensureYahooPage, runJs, cd } from './lib/cdp.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import config from './config.json' with { type: 'json' };

const args = process.argv.slice(2);
const argVal = (flag, def = null) => {
  const i = args.indexOf(flag);
  return i === -1 ? def : args[i + 1];
};
const week = Number(argVal('--week', 1));
const fromCache = args.includes('--from-cache');
const skipLeague = args.includes('--no-league'); // skips the 12-matchup walk
const dryRun = args.includes('--dry-run');

const teamId = 12; // matches check-lineup.mjs / weekly-check.mjs for this league
const today = new Date().toISOString().slice(0, 10);
const cachePath = `data/week-review-${week}.json`;
const degradedFields = [];

const STARTER_SLOTS = new Set(config.roster.starters.map(s => s.replace(/_/g, '/')));
const FLEX = new Set(config.roster.flexEligible);

// Column lookup by header text, so a Yahoo column reshuffle doesn't silently
// read the wrong number (the whole point of research/dom-contract.md).
const SCRAPE = `async () => {
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  const num = s => { const m = txt(s).replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
  const rows = [];
  for (const table of Array.from(document.querySelectorAll('table'))) {
    // Yahoo's thead has TWO rows: a group row ("Fantasy", "Trends", ...) and
    // the real column row. Only the last row's indices line up with tbody.
    const headRows = Array.from(table.querySelectorAll('thead tr'));
    const ths = Array.from(headRows.at(-1)?.querySelectorAll('th') || []).map(th => txt(th.textContent));
    const iFan = ths.findIndex(h => /^Fan Pts$/i.test(h));
    const iProj = ths.findIndex(h => /^Proj Pts$/i.test(h));
    const iBye = ths.findIndex(h => /^Bye$/i.test(h));
    if (iFan === -1) continue;
    for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
      const link = tr.querySelector('a.name[data-ys-playerid], a[href*="/nfl/players/"]');
      if (!link) continue;
      const id = link.getAttribute('data-ys-playerid')
        || (link.href.match(/players\\/(\\d+)/) || [])[1] || null;
      // Expand colspans: a bye row collapses its game columns into one "Bye"
      // cell, which shifted Proj Pts onto a % column (a benched bye player
      // "projected" 96.00 in the week 10 review).
      const tds = Array.from(tr.querySelectorAll('td')).flatMap(td => Array(Math.max(1, td.colSpan || 1)).fill(td));
      // The header row and the body row share a column count, so the same
      // index applies to both; the slot is whatever the row declares.
      const slot = (tr.getAttribute('data-pos') || txt(tds[0]?.textContent)).replace(/_/g, '/');
      const cell = txt(link.closest('td')?.textContent || tr.textContent);
      const posTeam = (cell.match(/([A-Za-z]{2,3})\\s+-\\s+([A-Za-z/]+)/) || []);
      rows.push({
        id,
        name: link.getAttribute('title') || txt(link.textContent),
        slot,
        team: posTeam[1] || null,
        pos: posTeam[2] || null,
        bye: iBye === -1 ? null : num(tds[iBye]?.textContent),
        fan: num(tds[iFan]?.textContent),
        proj: iProj === -1 ? null : num(tds[iProj]?.textContent),
      });
    }
  }
  return JSON.stringify({ url: location.href, rows });
}`;

const SCRAPE_MATCHUP = `async () => {
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  // The two headline totals are the only .Fz-xxl numbers on the page; the
  // .F-shade pair right under them is each side's original projection.
  const pick = sel => Array.from(document.querySelectorAll(sel))
    .filter(e => e.children.length === 0 && /^\\d{1,3}\\.\\d{2}$/.test(txt(e.textContent)))
    .map(e => parseFloat(txt(e.textContent)));
  const totals = pick('.Fz-xxl');
  const projs = pick('.F-shade.Fz-med');
  // Yahoo renders our side first (Ta-end) and the opponent second (Ta-start).
  const summary = Array.from(document.querySelectorAll('[class*="Grid"],section,header'))
    .map(e => { const c = e.cloneNode(true); c.querySelectorAll('style,script').forEach(x => x.remove()); return txt(c.textContent); })
    .filter(t => t.length < 600 && /\\bvs\\b/.test(t) && /\\d-\\d-\\d/.test(t))
    .sort((a, b) => b.length - a.length)[0] || null;
  const teams = Array.from(document.querySelectorAll('a[href*="/f1/"]'))
    .filter(a => /\\/f1\\/\\d+\\/\\d+$/.test(new URL(a.href).pathname))
    .map(a => ({ tid: (a.href.match(/\\/f1\\/\\d+\\/(\\d+)/) || [])[1], name: txt(a.textContent) }))
    .filter(t => t.name && t.name !== 'My Team');
  return JSON.stringify({ url: location.href, totals, projs, summary, teams });
}`;

// League-wide scores for the week. Yahoo has no scoreboard page in this league
// (Live Standings replaces it and /scoreboard 404s), so walk the matchup pages
// and dedupe by team id — each page yields both sides.
const SCRAPE_ONE_MATCHUP = `async () => {
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  for (let i = 0; i < 24; i++) {
    const nums = Array.from(document.querySelectorAll('.Fz-xxl'))
      .filter(e => e.children.length === 0 && /^\\d{1,3}\\.\\d{2}$/.test(txt(e.textContent)))
      .map(e => parseFloat(txt(e.textContent)));
    const teams = Array.from(document.querySelectorAll('a[href*="/f1/"]'))
      .filter(a => /\\/f1\\/\\d+\\/\\d+$/.test(new URL(a.href).pathname)
        && txt(a.textContent) !== 'My Team' && txt(a.textContent).length > 1)
      .map(a => ({ tid: (a.href.match(/\\/f1\\/\\d+\\/(\\d+)/) || [])[1], name: txt(a.textContent) }));
    if (nums.length === 2 && teams.length >= 2) return JSON.stringify({ nums, teams: teams.slice(0, 2) });
    await new Promise(r => setTimeout(r, 400));
  }
  return JSON.stringify({ err: 'timeout', url: location.href });
}`;

function fetchLeagueScores() {
  const seen = new Map();
  for (let mid = 1; mid <= config.league.teams && seen.size < config.league.teams; mid++) {
    if (seen.has(String(mid))) continue;
    cd(['navigate_page', '--url', `${config.league.url}/matchup?week=${week}&mid1=${mid}`, '--timeout', '45000'], { timeout: 90_000 });
    const r = runJs(SCRAPE_ONE_MATCHUP);
    if (r.err) continue;
    // mid1's own team renders first (Ta-end), the opponent second.
    seen.set(r.teams[0].tid, { name: r.teams[0].name, pts: r.nums[0] });
    seen.set(r.teams[1].tid, { name: r.teams[1].name, pts: r.nums[1] });
  }
  return [...seen.entries()].map(([tid, v]) => ({ tid, ...v })).sort((a, b) => b.pts - a.pts);
}

function fetchLive() {
  ensureYahooPage(config.league.url);
  cd(['navigate_page', '--url', `${config.league.url}/${teamId}/team?&week=${week}`, '--timeout', '45000'], { timeout: 90_000 });
  const roster = runJs(SCRAPE);
  cd(['navigate_page', '--url', `${config.league.url}/matchup?week=${week}&mid1=${teamId}`, '--timeout', '45000'], { timeout: 90_000 });
  const matchup = runJs(SCRAPE_MATCHUP);
  const leagueScores = skipLeague ? null : fetchLeagueScores();
  return { fetchedAt: new Date().toISOString(), week, roster, matchup, leagueScores };
}

let snap;
if (fromCache) {
  if (!existsSync(cachePath)) throw new Error(`no cache at ${cachePath} — run without --from-cache`);
  snap = JSON.parse(readFileSync(cachePath, 'utf8'));
} else {
  snap = fetchLive();
  if (!dryRun) { mkdirSync('data', { recursive: true }); writeFileSync(cachePath, JSON.stringify(snap, null, 2)); }
}

const rows = snap.roster.rows.filter(r => r.slot && r.slot !== 'IR');
const started = rows.filter(r => STARTER_SLOTS.has(r.slot));
const bench = rows.filter(r => r.slot === 'BN');
const irRows = snap.roster.rows.filter(r => r.slot === 'IR');

const sum = (a, k) => a.reduce((s, r) => s + (r[k] ?? 0), 0);
const actual = sum(started, 'fan');
const projected = sum(started, 'proj');

// Optimal lineup: greedy fill of the required slots by actual points, flex last.
function optimal(all) {
  const pool = all.filter(r => r.fan != null && r.pos).slice().sort((a, b) => b.fan - a.fan);
  const used = new Set();
  const picked = [];
  const need = config.roster.starters.map(s => s.replace(/_/g, '/'));
  const fixed = need.filter(s => s !== 'W/R/T');
  for (const slot of fixed) {
    const cand = pool.find(r => !used.has(r) && (r.pos === slot || (slot === 'DEF' && /^DEF|DST$/.test(r.pos))));
    if (cand) { used.add(cand); picked.push({ slot, ...cand }); }
  }
  for (const slot of need.filter(s => s === 'W/R/T')) {
    const cand = pool.find(r => !used.has(r) && FLEX.has(r.pos));
    if (cand) { used.add(cand); picked.push({ slot, ...cand }); }
  }
  return picked;
}
const best = optimal(rows);
const bestPts = sum(best, 'fan');

const misses = bench
  .filter(b => b.fan != null)
  .map(b => {
    const beaten = started
      .filter(s => s.fan != null && b.pos && (s.pos === b.pos || (FLEX.has(b.pos) && FLEX.has(s.pos) && (s.slot === 'W/R/T' || s.pos === b.pos))))
      .sort((x, y) => x.fan - y.fan)[0];
    return beaten && b.fan > beaten.fan ? { bench: b, over: beaten, delta: +(b.fan - beaten.fan).toFixed(2) } : null;
  })
  .filter(Boolean)
  .sort((a, b) => b.delta - a.delta);

const mu = snap.matchup || {};
const [myScore, oppScore] = mu.totals || [];
const myTeam = (mu.teams || []).find(t => t.tid === String(teamId)) || null;
const oppTeam = (mu.teams || []).find(t => t.tid !== String(teamId)) || null;
const record = (mu.summary || '').match(/(\d+-\d+-\d+)\s*\|\s*(\d+(?:st|nd|rd|th))/);
if (myScore == null || oppScore == null) degradedFields.push('matchupScore (no headline totals found on the matchup page)');
if (rows.some(r => r.fan == null)) degradedFields.push('fanPts (missing for some rows)');

const f = n => (n == null ? '—' : n.toFixed(2));
const L = [];
L.push(`# Week ${week} review — ${today}`, '');
L.push(`**Started:** ${f(actual)} actual vs ${f(projected)} projected (${actual >= projected ? '+' : ''}${f(actual - projected)}).`);
L.push(`**Best possible lineup:** ${f(bestPts)} — left ${f(bestPts - actual)} on the bench.`, '');
if (myScore != null && oppScore != null) {
  const verdict = myScore > oppScore ? 'WIN' : myScore < oppScore ? 'LOSS' : 'TIE';
  L.push(`**Matchup:** ${verdict} ${f(myScore)} – ${f(oppScore)} vs ${oppTeam?.name ?? 'opponent'}` +
    (record ? ` · record ${record[1]}, ${record[2]} in the league.` : '.'));
  if (mu.projs?.length === 2) L.push(`Pre-week projections had it ${f(mu.projs[0])} – ${f(mu.projs[1])} — ${Math.abs(mu.projs[0] - mu.projs[1]) < 3 ? 'a coin flip' : mu.projs[0] > mu.projs[1] ? 'us favored' : 'us the underdog'} on paper.`);
  L.push('');
}

L.push('## Starters', '', '| Slot | Player | Actual | Proj | Δ |', '|---|---|--:|--:|--:|');
for (const r of started.slice().sort((a, b) => (b.fan ?? 0) - (a.fan ?? 0))) {
  L.push(`| ${r.slot} | ${r.name} (${r.team ?? '?'} ${r.pos ?? '?'}) | ${f(r.fan)} | ${f(r.proj)} | ${r.fan != null && r.proj != null ? (r.fan - r.proj >= 0 ? '+' : '') + f(r.fan - r.proj) : '—'} |`);
}
L.push('');
L.push('## Bench', '', '| Player | Actual | Proj |', '|---|--:|--:|');
for (const r of bench.slice().sort((a, b) => (b.fan ?? 0) - (a.fan ?? 0))) {
  L.push(`| ${r.name} (${r.team ?? '?'} ${r.pos ?? '?'}) | ${f(r.fan)} | ${f(r.proj)} |`);
}
L.push('');
if (misses.length) {
  L.push('## Start/sit misses', '');
  for (const m of misses) L.push(`- **${m.bench.name}** ${f(m.bench.fan)} on the bench vs **${m.over.name}** ${f(m.over.fan)} started (${m.over.slot}) — ${m.delta} pts.`);
  L.push('');
}
const ls = snap.leagueScores;
if (!ls) degradedFields.push('leagueScores (--no-league, or the matchup walk found nothing)');
else {
  const rank = ls.findIndex(t => t.tid === String(teamId)) + 1;
  const pts = ls.map(t => t.pts).sort((a, b) => a - b);
  const median = pts.length % 2 ? pts[(pts.length - 1) / 2] : (pts[pts.length / 2 - 1] + pts[pts.length / 2]) / 2;
  L.splice(3, 0, `**League context:** ${f(actual)} ranked **${rank} of ${ls.length}** in week ${week} scoring (league median ${f(median)}).`);
  L.push(`## League week ${week} scoring`, '', '| # | Team | Pts |', '|--:|---|--:|');
  ls.forEach((t, i) => L.push(`| ${i + 1} | ${t.name}${t.tid === String(teamId) ? ' **(us)**' : ''} | ${f(t.pts)} |`));
  L.push('');
}
if (irRows.length) { L.push('## IR', ''); for (const r of irRows) L.push(`- ${r.name} (${r.team ?? '?'} ${r.pos ?? '?'}) — ${f(r.fan)}`); L.push(''); }
if (degradedFields.length) { L.push('## Degraded fields', ''); for (const d of degradedFields) L.push(`- ${d}`); L.push(''); }

const md = L.join('\n');
if (!dryRun) { mkdirSync('reports', { recursive: true }); writeFileSync(`reports/${today}-week${week}-review.md`, md); }
console.log(md);
