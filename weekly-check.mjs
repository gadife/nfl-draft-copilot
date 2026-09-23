// In-season team check: lineup health (injuries/byes), start/sit (bench
// outprojecting a starter), and waiver-wire upgrade candidates, all
// cross-referenced against the draft rankings model.
//
// Read-only — never submits a roster move. See CLAUDE.md: "Must ask the
// manager first: anything touching the real league."
//
// Scrapers and the lineup solver are shared with optimize-lineup.mjs via
// lib/yahoo-scrape.mjs.
import { ensureYahooPage } from './lib/cdp.mjs';
import {
  scrapeRoster, scrapePool, optimalLineup, pairSwaps,
  OUT_STATUSES, WATCH_STATUSES,
} from './lib/yahoo-scrape.mjs';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import config from './config.json' with { type: 'json' };

const args = process.argv.slice(2);
const argVal = (flag, def = null) => {
  const i = args.indexOf(flag);
  return i === -1 ? def : args[i + 1];
};
const weekOverride = argVal('--week');
const fromCache = args.includes('--from-cache');
const dryRun = args.includes('--dry-run');
// Below this projected gain a start/sit swap is inside the noise floor of
// Yahoo's own weekly projections, so it is not worth naming.
const startSitMin = Number(argVal('--startsit-min', '2'));

const teamId = 12; // matches check-lineup.mjs / optimize-lineup.mjs for this league
const today = new Date().toISOString().slice(0, 10);
const cachePath = 'data/team-check-latest.json';
const CACHE_SCHEMA = 2;
// Offense only. K/DEF streaming is intentionally out of scope here — it lives
// in `optimize-lineup.mjs --stream K,DEF`, which compares against the
// incumbent starter rather than the weakest bench player.
const FA_POSITIONS = ['QB', 'RB', 'WR', 'TE'];
const NEED = config.roster.starters.map(s => s.replace(/_/g, '/'));
const FLEX = new Set(config.roster.flexEligible);

function latestRankingsFile() {
  const files = readdirSync('data').filter(f => /^rankings-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  return files.length ? `data/${files.at(-1)}` : null;
}

function loadRankings() {
  const path = latestRankingsFile();
  if (!path) return { byId: new Map(), path: null };
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return { byId: new Map(data.players.map(p => [String(p.id), p])), path };
}

function fetchLive(week) {
  ensureYahooPage(config.league.url);
  const roster = scrapeRoster(config.league.url, teamId, week);
  const resolvedWeek = week ?? roster.week;
  const pools = {};
  for (const pos of FA_POSITIONS) pools[pos] = scrapePool(config.league.url, pos, resolvedWeek);
  return { schema: CACHE_SCHEMA, fetchedAt: new Date().toISOString(), week: resolvedWeek, roster, pools };
}

function loadSnapshot() {
  if (fromCache || dryRun) {
    if (!existsSync(cachePath)) throw new Error(`--from-cache/--dry-run requested but ${cachePath} does not exist yet — run once without it first`);
    const s = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (s.schema !== CACHE_SCHEMA) {
      throw new Error(`${cachePath} is schema ${s.schema ?? 1}, this build needs ${CACHE_SCHEMA} — re-run live once (no --from-cache) to refresh it`);
    }
    return s;
  }
  return fetchLive(weekOverride ? +weekOverride : null);
}

const { byId: rankById, path: rankingsPath } = loadRankings();
const degradedFields = [];
if (!rankingsPath) degradedFields.push('rankings — no data/rankings-*.json found, VORP comparisons skipped');

const snapshot = loadSnapshot();
const week = weekOverride ? +weekOverride : snapshot.week;

// Position comes from the DOM first, rankings only as a fallback: a waiver add
// that postdates the rankings file still needs to be slot-eligible.
const enrich = r => ({
  ...r,
  pos: r.pos ?? rankById.get(String(r.id))?.pos ?? null,
  vorp: rankById.get(String(r.id))?.vorp ?? null,
});
const lineup = (snapshot.roster.rows || []).filter(r => r.slot && r.slot !== 'IR').map(enrich);
if (lineup.some(r => r.proj == null)) degradedFields.push('proj — missing for some roster rows');

const starters = lineup.filter(r => r.slot !== 'BN');
const bench = lineup.filter(r => r.slot === 'BN');

const isOut = p => p.bye === week || OUT_STATUSES.has(p.status || '');

// --- Lineup health: starters who need a swap this week vs. starters to monitor ---
function eligibleReplacements(slot) {
  const wantPos = slot === 'W/R/T' ? null : slot;
  return bench.filter(b => {
    if (isOut(b)) return false;
    if (wantPos) return b.pos === wantPos;
    return b.pos && FLEX.has(b.pos);
  }).sort((a, b) => (b.proj ?? -Infinity) - (a.proj ?? -Infinity));
}

const swapNeeded = [];
const watch = [];
for (const s of starters) {
  if (isOut(s)) {
    const reason = s.bye === week ? `bye week ${week}` : s.status;
    const [best] = eligibleReplacements(s.slot);
    swapNeeded.push({ slot: s.slot, out: s, reason, replacement: best ?? null });
  } else if (WATCH_STATUSES.has(s.status || '')) {
    watch.push(s);
  }
}

// --- Start/sit: a healthy bench player outprojecting a healthy starter ---
// The OUT/bye check above cannot see this: a Questionable-but-projected-high
// bench player beating a healthy starter leaves points on the bench while
// every starter still looks "fine".
const startable = lineup.filter(r => r.proj != null && r.pos && !isOut(r));
const { picked: best, degraded: solverDegraded } = optimalLineup(startable, NEED, FLEX);
degradedFields.push(...solverDegraded);
const { swaps } = pairSwaps(best, starters);
const startSit = swaps.filter(s => s.out && s.gain != null && s.gain >= startSitMin);
const currentProj = starters.reduce((s, r) => s + (r.proj ?? 0), 0);
const bestProj = best.reduce((s, b) => s + (b.player.proj ?? 0), 0);

// --- Waiver upgrades: weakest bench player per position vs. best available FA ---
const benchByPos = new Map();
for (const b of bench) {
  if (!b.pos) continue;
  if (!benchByPos.has(b.pos) || (b.vorp ?? -Infinity) < (benchByPos.get(b.pos).vorp ?? -Infinity)) benchByPos.set(b.pos, b);
}

const faByPos = new Map();
for (const pos of FA_POSITIONS) {
  const pool = snapshot.pools?.[pos];
  if (!pool || !pool.rows?.length) { degradedFields.push(`${pos} free-agent pool — scrape returned no rows, upgrades at ${pos} not evaluated`); continue; }
  if (!pool.projHeaderFound) degradedFields.push(`${pos} free-agent pool — week-${week} projection column not found`);
  const rows = pool.rows.map(enrich).filter(r => !isOut(r));
  // The pool arrives sorted by week projection desc; VORP decides the add.
  const ranked = rows.filter(r => r.vorp != null);
  if (rows.slice(0, 5).some(r => r.vorp == null)) {
    degradedFields.push(`${pos} — a top-5 free agent is absent from the rankings file (post-draft riser), so it has no VORP and was excluded rather than scored as zero`);
  }
  const top = ranked.sort((a, b) => b.vorp - a.vorp)[0];
  if (top) faByPos.set(pos, top);
}

const upgrades = [];
for (const [pos, weakest] of benchByPos) {
  const bestFa = faByPos.get(pos);
  if (bestFa && weakest.vorp != null && bestFa.vorp - weakest.vorp > 5) {
    upgrades.push({ pos, drop: weakest, add: bestFa, delta: +(bestFa.vorp - weakest.vorp).toFixed(1) });
  }
}
upgrades.sort((a, b) => b.delta - a.delta);

// --- Report ---
const f = n => (n == null ? 'n/a' : n.toFixed(2));
const lines = [];
lines.push(`# Team check — ${today}${week ? ` (Week ${week})` : ''}`);
lines.push('');
lines.push(rankingsPath ? `Rankings source: \`${rankingsPath}\`` : '**Degraded: no rankings file found.**');
lines.push('');

lines.push('## Lineup health');
if (swapNeeded.length === 0) lines.push('No starters flagged OUT/bye this week.');
for (const s of swapNeeded) {
  lines.push(`- **${s.slot}: ${s.out.name}** — ${s.reason}. ${s.replacement ? `Suggest **${s.replacement.name}** (${s.replacement.pos}, proj ${f(s.replacement.proj)}) from bench.` : '_No eligible bench replacement found — check waivers._'}`);
}
if (watch.length) {
  lines.push('');
  lines.push('**Monitor before kickoff (Questionable):** ' + watch.map(w => w.name).join(', '));
}
lines.push('');

lines.push('## Start/sit');
lines.push(`Current starters project **${f(currentProj)}**; best legal lineup projects **${f(bestProj)}** (${bestProj - currentProj >= 0 ? '+' : ''}${f(bestProj - currentProj)}).`);
lines.push('');
if (startSit.length === 0) {
  lines.push(`No bench player outprojects an eligible starter by ≥${startSitMin} pts.`);
} else {
  for (const s of startSit) {
    const q = WATCH_STATUSES.has(s.in.status || '') ? ` _(${s.in.status} — confirm before kickoff)_` : '';
    lines.push(`- **${s.slot}:** start **${s.in.name}** (${s.in.team ?? '?'} ${s.in.pos ?? '?'}, proj ${f(s.in.proj)}${s.in.opp ? `, ${s.in.opp}` : ''}) over **${s.out.name}** (proj ${f(s.out.proj)}${s.out.opp ? `, ${s.out.opp}` : ''}) — **+${f(s.gain)}**${q}`);
  }
}
lines.push('');

lines.push('## Waiver-wire upgrades');
if (upgrades.length === 0) {
  const scanned = FA_POSITIONS.filter(p => snapshot.pools?.[p]?.rows?.length).join('/');
  lines.push(`No bench position is significantly behind the best available free agent (scanned best-available at ${scanned || 'no positions'}).`);
}
for (const u of upgrades) {
  const url = u.add.addPath ? new URL(u.add.addPath, config.league.url).href : 'n/a';
  lines.push(`- **${u.pos}:** drop **${u.drop.name}** (VORP ${u.drop.vorp.toFixed(1)}) → add **${u.add.name}** (VORP ${u.add.vorp.toFixed(1)}, Δ${u.delta}; week proj ${f(u.add.proj)}). ${url}`);
}
lines.push('');
lines.push('_K/DEF streaming is not covered here — use `node optimize-lineup.mjs --stream K,DEF`._');

if (degradedFields.length) {
  lines.push('');
  lines.push('## Degraded fields');
  [...new Set(degradedFields)].forEach(d => lines.push(`- ${d}`));
}
const report = lines.join('\n') + '\n';

if (!dryRun) {
  mkdirSync('data', { recursive: true });
  writeFileSync(cachePath, JSON.stringify(snapshot, null, 2));
}
mkdirSync('reports', { recursive: true });
const reportPath = `reports/${today}-team-check.md`;
if (!dryRun) writeFileSync(reportPath, report);
console.log(report);
if (!dryRun) console.log(`\n(written to ${reportPath})`);
