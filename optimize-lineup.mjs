// Week-N lineup optimizer: the deep start/sit view plus K/DEF streaming
// candidates. weekly-check.mjs now covers the headline start/sit swaps too;
// this stays the place for the full projection table and for streaming, which
// compares free agents against the incumbent STARTER rather than the weakest
// bench player.
//
// Read-only. Never submits a lineup change or an add/drop — see CLAUDE.md
// "must ask the manager first: anything touching the real league."
//
// Scrapers and the lineup solver are shared with weekly-check.mjs via
// lib/yahoo-scrape.mjs.
import { ensureYahooPage } from './lib/cdp.mjs';
import {
  scrapeRoster, scrapePool, optimalLineup, pairSwaps, OUT_STATUSES,
} from './lib/yahoo-scrape.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import config from './config.json' with { type: 'json' };

const args = process.argv.slice(2);
const argVal = (flag, def = null) => {
  const i = args.indexOf(flag);
  return i === -1 ? def : args[i + 1];
};
const week = Number(argVal('--week', 2));
const fromCache = args.includes('--from-cache');
const dryRun = args.includes('--dry-run');
const streamPos = (argVal('--stream', 'K,DEF') || '').split(',').filter(Boolean);

const teamId = 12; // matches check-lineup.mjs / weekly-check.mjs for this league
const today = new Date().toISOString().slice(0, 10);
const cachePath = `data/optimize-week${week}.json`;
const degradedFields = [];

const NEED = config.roster.starters.map(s => s.replace(/_/g, '/'));
const FLEX = new Set(config.roster.flexEligible);

function fetchLive() {
  ensureYahooPage(config.league.url);
  const roster = scrapeRoster(config.league.url, teamId, week);
  const pools = {};
  for (const pos of streamPos) pools[pos] = scrapePool(config.league.url, pos, week);
  return { fetchedAt: new Date().toISOString(), week, roster, pools };
}

let snap;
if (fromCache) {
  if (!existsSync(cachePath)) throw new Error(`no cache at ${cachePath} — run once without --from-cache`);
  snap = JSON.parse(readFileSync(cachePath, 'utf8'));
} else {
  snap = fetchLive();
  if (!dryRun) { mkdirSync('data', { recursive: true }); writeFileSync(cachePath, JSON.stringify(snap, null, 2)); }
}

const all = snap.roster.rows.filter(r => r.slot && r.slot !== 'IR');
const isOut = r => OUT_STATUSES.has(r.status || '') || r.bye === week;
const startable = all.filter(r => r.proj != null && r.pos && !isOut(r));
if (all.some(r => r.proj == null)) degradedFields.push('proj (missing for some roster rows)');

const { picked: best, degraded: solverDegraded } = optimalLineup(startable, NEED, FLEX);
degradedFields.push(...solverDegraded);

const currentStarters = all.filter(r => r.slot !== 'BN');
const currentProj = currentStarters.reduce((s, r) => s + (r.proj ?? 0), 0);
const bestProj = best.reduce((s, b) => s + (b.player.proj ?? 0), 0);
const { swaps } = pairSwaps(best, currentStarters);

// K/DEF streaming: compare the best free agent to the incumbent starter.
const streams = [];
for (const pos of streamPos) {
  const pool = (snap.pools?.[pos]?.rows || []).filter(r => r.proj != null && !isOut(r));
  if (!snap.pools?.[pos]?.projHeaderFound) degradedFields.push(`${pos} pool — week-${week} projection column not found`);
  const incumbent = currentStarters.find(r => r.slot === pos) || all.find(r => r.pos === pos);
  const top = pool.sort((a, b) => b.proj - a.proj).slice(0, 4);
  if (incumbent && top.length) streams.push({ pos, incumbent, top, delta: +(top[0].proj - (incumbent.proj ?? 0)).toFixed(2) });
}

const f = n => (n == null ? '—' : n.toFixed(2));
const L = [];
L.push(`# Week ${week} lineup optimization — ${today}`, '');
L.push(`**Current starters project ${f(currentProj)}. Best legal lineup projects ${f(bestProj)} (+${f(bestProj - currentProj)}).**`, '');

if (!swaps.length) {
  L.push('The lineup is already projection-optimal — no swap improves it.', '');
} else {
  L.push('## Suggested swaps', '');
  for (const s of swaps) {
    L.push(`- **${s.slot}:** start **${s.in.name}** (${s.in.team ?? '?'} ${s.in.pos ?? '?'}, proj ${f(s.in.proj)}${s.in.opp ? `, ${s.in.opp}` : ''})` +
      (s.out ? ` over **${s.out.name}** (proj ${f(s.out.proj)}${s.out.opp ? `, ${s.out.opp}` : ''}) — +${f(s.gain)}` : ''));
  }
  L.push('');
}

L.push('## Roster, by week projection', '', '| Slot | Player | Proj | Opp | Status |', '|---|---|--:|---|---|');
for (const r of all.slice().sort((a, b) => (b.proj ?? -1) - (a.proj ?? -1))) {
  L.push(`| ${r.slot} | ${r.name} (${r.team ?? '?'} ${r.pos ?? '?'}) | ${f(r.proj)} | ${r.opp ?? '—'} | ${r.status ?? ''} |`);
}
L.push('');

for (const s of streams) {
  L.push(`## ${s.pos} streaming`, '');
  L.push(`Incumbent: **${s.incumbent.name}** (${s.incumbent.team}) proj ${f(s.incumbent.proj)}${s.incumbent.opp ? ` ${s.incumbent.opp}` : ''}.`, '');
  L.push('| Free agent | Proj | Opp | Δ vs incumbent | Add URL |', '|---|--:|---|--:|---|');
  for (const t of s.top) {
    const url = t.addPath ? new URL(t.addPath, config.league.url).href : '—';
    L.push(`| ${t.name} (${t.team}) | ${f(t.proj)} | ${t.opp ?? '—'} | ${(t.proj ?? 0) - (s.incumbent.proj ?? 0) >= 0 ? '+' : ''}${f((t.proj ?? 0) - (s.incumbent.proj ?? 0))} | ${url} |`);
  }
  L.push('');
}

if (degradedFields.length) { L.push('## Degraded fields', ''); for (const d of [...new Set(degradedFields)]) L.push(`- ${d}`); L.push(''); }

const md = L.join('\n');
if (!dryRun) { mkdirSync('reports', { recursive: true }); writeFileSync(`reports/${today}-week${week}-optimize.md`, md); }
console.log(md);
