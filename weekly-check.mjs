// In-season team check: lineup health, start/sit, roster shape over the next
// few weeks, and add/drop moves — all from LIVE Yahoo projections.
//
// Rewritten 2026-11-20 after three straight losses. What changed and why:
//   - The add/drop gate used season VORP from data/rankings-<date>.json and
//     only ever compared the weakest bench player with a free agent AT THE
//     SAME POSITION. That file was 3+ weeks stale by November, and the
//     same-position rule could never say "drop the third QB for a WR" — so the
//     roster drifted to 3 QBs and one healthy WR while the report said "no
//     upgrades". The gate is now the change in projected optimal-lineup points
//     over the next --horizon weeks, for any add paired with any drop.
//   - K and DEF are in the same scan (streaming is just an add/drop whose
//     lineup delta happens to be at K or DEF).
//   - Starters whose game has kicked off are locked; the solver works around
//     them instead of proposing swaps Yahoo will refuse.
//   - A roster-shape section counts usable bodies per position per week, so a
//     bye/injury pile-up is visible a week or two ahead instead of on Thursday.
//
// Read-only — never submits a roster move. See CLAUDE.md: "Must ask the
// manager first: anything touching the real league."
import { ensureYahooPage } from './lib/cdp.mjs';
import {
  scrapeRoster, scrapePlayers, scrapeTrends, lockedAwareLineup, optimalLineup, pairSwaps,
  OUT_STATUSES, WATCH_STATUSES, IR_ELIGIBLE,
} from './lib/yahoo-scrape.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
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
// Weeks of lineup projection an add/drop is judged over (this week included).
// Yahoo publishes week projections about three weeks out.
const horizon = Number(argVal('--horizon', '3'));
// Smallest lineup gain over the horizon worth a roster move.
const addMin = Number(argVal('--add-min', '3'));
const maxMoves = Number(argVal('--max-moves', '4'));
// News veto: Yahoo's projections lag injury news (A.J. Brown still projected
// 11 pts/week on 2026-11-20 after reports he would miss multiple weeks). After
// researching the suggested adds, re-run with --from-cache --exclude <ids>.
const excluded = new Set((argVal('--exclude', '') || '').split(',').filter(Boolean));
const trendPages = Number(argVal('--trend-pages', '2'));
const trendMin = Number(argVal('--trend-min', '2'));
const withTrends = !args.includes('--no-trends');
const TREND_SHOW = 10;

const teamId = 12; // matches check-lineup.mjs / optimize-lineup.mjs for this league
const today = new Date().toISOString().slice(0, 10);
const cachePath = 'data/team-check-latest.json';
const CACHE_SCHEMA = 4;
const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const TREND_POSITIONS = ['QB', 'RB', 'WR', 'TE'];
const NEED = config.roster.starters.map(s => s.replace(/_/g, '/'));
const FLEX = new Set(config.roster.flexEligible);
const LAST_WEEK = Math.max(...config.league.playoffWeeks);
const SEASON = new Date(config.league.draftTimeET).getFullYear();
const ROS_STAT = `S_PSR_${SEASON}`;

function fetchLive(week) {
  ensureYahooPage(config.league.url);
  const url = config.league.url;
  const roster = scrapeRoster(url, teamId, week);
  const w0 = week ?? roster.week;
  const weeks = Array.from({ length: horizon }, (_, i) => w0 + i).filter(w => w <= LAST_WEEK);
  const rosterByWeek = { [w0]: roster };
  for (const w of weeks.slice(1)) rosterByWeek[w] = scrapeRoster(url, teamId, w);
  const poolsByWeek = {};
  for (const w of weeks) {
    poolsByWeek[w] = {};
    for (const pos of POSITIONS) poolsByWeek[w][pos] = scrapePlayers(url, { pos, stat: `S_PW_${w}` });
  }
  // Rest-of-season projection: the free-agent pool per position, and our own
  // roster (status=<teamId> lists one team; offense, K and DEF are 3 tables).
  const ros = { fa: {}, mine: [] };
  for (const pos of POSITIONS) ros.fa[pos] = scrapePlayers(url, { pos, stat: ROS_STAT });
  for (const pos of ['O', 'K', 'DEF']) ros.mine.push(...(scrapePlayers(url, { pos, stat: ROS_STAT, status: String(teamId) }).rows || []));
  // Ownership delta only exists in the Research stat view — separate loads.
  const trends = {};
  if (withTrends) for (const pos of TREND_POSITIONS) trends[pos] = scrapeTrends(url, pos, trendPages);
  return { schema: CACHE_SCHEMA, fetchedAt: new Date().toISOString(), week: w0, weeks, roster, rosterByWeek, poolsByWeek, ros, trends };
}

function loadSnapshot() {
  if (fromCache || dryRun) {
    if (!existsSync(cachePath)) throw new Error(`--from-cache/--dry-run requested but ${cachePath} does not exist yet — run once without it first`);
    const s = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (s.schema !== CACHE_SCHEMA) throw new Error(`${cachePath} is schema ${s.schema ?? 1}, this build needs ${CACHE_SCHEMA} — re-run live once (no --from-cache) to refresh it`);
    return s;
  }
  return fetchLive(weekOverride ? +weekOverride : null);
}

const degradedFields = [];
const snapshot = loadSnapshot();
const week = snapshot.week;
const weeks = snapshot.weeks;

// ---------------------------------------------------------------- indexes ---
// Everything joins on the Yahoo player id, never a display name (CLAUDE.md,
// operating law 1).
const rosterProj = new Map(); // `${id}|${week}` -> projection (null on a bye)
for (const w of weeks) {
  const r = snapshot.rosterByWeek?.[w];
  if (!r?.rows?.length) { degradedFields.push(`week ${w} roster projections — scrape returned no rows`); continue; }
  for (const row of r.rows) rosterProj.set(`${row.id}|${w}`, row.proj);
}
const fa = new Map(); // id -> free agent, with per-week projections
for (const w of weeks) {
  for (const pos of POSITIONS) {
    const pool = snapshot.poolsByWeek?.[w]?.[pos];
    if (!pool?.rows?.length) { degradedFields.push(`${pos} free agents, week ${w} — scrape returned no rows, not evaluated`); continue; }
    if (!pool.projHeaderFound) degradedFields.push(`${pos} free agents, week ${w} — projection column not found`);
    for (const r of pool.rows) {
      if (!r.id) continue;
      const rec = fa.get(r.id) ?? { ...r, pos: r.pos ?? pos, isFa: true, slot: 'BN', locked: false, byWeek: {} };
      rec.byWeek[w] = r.proj;
      if (w === week) { rec.started = r.started; rec.status = r.status; rec.opp = r.opp; }
      fa.set(r.id, rec);
    }
  }
}
const rosFa = new Map();
const bestFaRos = new Map(); // pos -> best available rest-of-season projection
for (const pos of POSITIONS) {
  const rows = snapshot.ros?.fa?.[pos]?.rows || [];
  if (!rows.length) degradedFields.push(`${pos} rest-of-season projections for free agents — scrape returned no rows`);
  for (const r of rows) {
    if (r.id == null || r.proj == null) continue;
    rosFa.set(r.id, r.proj);
    if (!bestFaRos.has(pos) || r.proj > bestFaRos.get(pos)) bestFaRos.set(pos, r.proj);
    if (!fa.has(r.id)) fa.set(r.id, { ...r, pos: r.pos ?? pos, isFa: true, slot: 'BN', locked: false, byWeek: {}, proj: null });
  }
}
const rosMine = new Map((snapshot.ros?.mine || []).filter(r => r.id != null).map(r => [r.id, r.proj]));
if (!rosMine.size) degradedFields.push('rest-of-season projections for our roster — scrape returned no rows');
const rosOf = p => (p.isFa ? rosFa.get(p.id) : rosMine.get(p.id)) ?? null;

const trendById = new Map();
if (withTrends) {
  for (const pos of TREND_POSITIONS) {
    const t = snapshot.trends?.[pos];
    if (!t || !t.rows?.length) { degradedFields.push(`${pos} ownership trend — scrape returned no rows`); continue; }
    if (!t.rosHeaderFound) degradedFields.push(`${pos} ownership trend — the "% Ros" column was not found, deltas unavailable`);
    for (const r of t.rows) if (r.id) trendById.set(String(r.id), r);
  }
}

// --------------------------------------------------------------- the team ---
const allRows = (snapshot.roster.rows || []).filter(r => r.slot);
const team = allRows.filter(r => r.slot !== 'IR'); // IR slots cost no roster spot
const irRows = allRows.filter(r => r.slot === 'IR');
const starters = team.filter(r => r.slot !== 'BN');
const bench = team.filter(r => r.slot === 'BN');
const isOutNow = p => p.bye === week || OUT_STATUSES.has(p.status || '');
// A waiver claim is not assumed to clear before this week's kickoff, and a
// player whose game has started cannot score for us this week.
const isWaiver = p => /^W\b/.test(p.rosterStatus || '');

// Projection for one player in one week. A free agent missing from a week's
// top-25 list is scored 0 for that week — a lower bound, never an estimate.
function projAt(p, w) {
  if (p.isFa) {
    if (w === week && (p.started || isWaiver(p))) return 0;
    return p.byWeek?.[w] ?? 0;
  }
  return rosterProj.get(`${p.id}|${w}`) ?? 0;
}

// Best legal lineup total for a roster in a given week. The current week
// honours locks and injury statuses; future weeks trust Yahoo's projection
// (an injured player already projects ~0 there).
function lineupFor(members, w) {
  const rows = members.map(p => ({ ...p, proj: projAt(p, w), out: w === week ? isOutNow(p) : p.bye === w }));
  if (w === week) return lockedAwareLineup(rows, NEED, FLEX);
  const { picked, degraded } = optimalLineup(rows.filter(p => !p.out && p.pos), NEED, FLEX);
  return { picked, degraded, total: picked.reduce((s, b) => s + (b.player.proj ?? 0), 0) };
}
const horizonTotal = members => weeks.reduce((s, w) => s + lineupFor(members, w).total, 0);

// ------------------------------------------------------------ lineup health ---
const eligibleReplacements = slot => bench.filter(b => {
  if (isOutNow(b) || b.locked) return false;
  return slot === 'W/R/T' ? (b.pos && FLEX.has(b.pos)) : b.pos === slot;
}).sort((a, b) => (b.proj ?? -Infinity) - (a.proj ?? -Infinity));

const swapNeeded = [];
const watch = [];
const lockedOut = [];
for (const s of starters) {
  if (isOutNow(s)) {
    const reason = s.bye === week ? `bye week ${week}` : s.status;
    if (s.locked) { lockedOut.push({ s, reason }); continue; }
    swapNeeded.push({ slot: s.slot, out: s, reason, replacement: eligibleReplacements(s.slot)[0] ?? null });
  } else if (WATCH_STATUSES.has(s.status || '')) watch.push(s);
}

// ---------------------------------------------------------------- start/sit ---
const now = lineupFor(team, week);
degradedFields.push(...now.degraded);
const { swaps } = pairSwaps(now.picked, starters);
const startSit = swaps.filter(s => s.out && s.gain != null && s.gain >= startSitMin);
const currentProj = starters.reduce((s, r) => s + (r.proj ?? 0), 0);
const lockedStarters = starters.filter(s => s.locked);
const lockedBench = bench.filter(b => b.locked);

// ------------------------------------------------------------- roster shape ---
// Usable = projected to score that week. Thin = no cover beyond the dedicated
// slots; short = cannot fill the dedicated slots at all.
const DEDICATED = pos => NEED.filter(s => s === pos).length;
const shape = weeks.map(w => {
  const usable = { QB: [], RB: [], WR: [], TE: [], K: [], DEF: [] };
  const missing = [];
  for (const p of team) {
    if (!usable[p.pos]) continue;
    const pr = projAt(p, w);
    const out = w === week ? isOutNow(p) : p.bye === w;
    if (!out && pr > 0) usable[p.pos].push(p);
    else missing.push(`${p.name} (${p.bye === w ? 'bye' : (p.status || 'proj 0')})`);
  }
  const flags = [];
  for (const pos of POSITIONS) {
    const n = usable[pos].length, need = DEDICATED(pos);
    if (n < need) flags.push(`**${pos} SHORT** (${n} usable for ${need} slot${need > 1 ? 's' : ''})`);
    else if (FLEX.has(pos) && pos !== 'TE' && n === need) flags.push(`${pos} thin (${n}, no cover)`);
  }
  const flexBodies = [...FLEX].reduce((s, pos) => s + usable[pos].length, 0);
  const flexNeed = NEED.filter(s => FLEX.has(s) || s === 'W/R/T').length;
  if (flexBodies < flexNeed) flags.push(`**flex SHORT** (${flexBodies} RB/WR/TE for ${flexNeed} slots)`);
  return { w, usable, missing, flags };
});
// Most bodies worth carrying at a position with a single dedicated slot.
const POS_CAP = { QB: 2, TE: 2, K: 1, DEF: 1 };
const surplus = [];
for (const pos of Object.keys(POS_CAP)) {
  const have = team.filter(p => p.pos === pos);
  const cap = POS_CAP[pos];
  if (have.length > cap) surplus.push(`${have.length} ${pos}s for ${DEDICATED(pos)} ${pos} slot — ${have.map(p => p.name).join(', ')}`);
}
const irOpen = config.roster.ir - irRows.length;
const irStash = irOpen > 0 ? bench.filter(b => IR_ELIGIBLE.has(b.status || '')) : [];

// ------------------------------------------------------------------ add/drop ---
// Value of a move = change in projected optimal-lineup points over the
// horizon. It prices the things the old VORP gate could not: a hole this
// week, a bye next week, a bench player who never starts.
const keepValue = p => {
  const r = rosOf(p), b = bestFaRos.get(p.pos);
  return r == null || b == null ? null : +(r - b).toFixed(1);
};
function candidates() {
  const out = [];
  for (const pos of POSITIONS) {
    const rows = [...fa.values()].filter(p => p.pos === pos && !OUT_STATUSES.has(p.status || '') && !excluded.has(String(p.id)));
    const byHorizon = rows.slice().sort((a, b) => weeks.reduce((s, w) => s + projAt(b, w), 0) - weeks.reduce((s, w) => s + projAt(a, w), 0)).slice(0, 8);
    const byRos = rows.filter(p => rosFa.has(p.id)).sort((a, b) => rosFa.get(b.id) - rosFa.get(a.id)).slice(0, 4);
    out.push(...new Set([...byHorizon, ...byRos]));
  }
  return out;
}
const moves = [];
{
  let members = team.slice();
  const cands = candidates();
  const used = new Set();
  for (let n = 0; n < maxMoves; n++) {
    const base = horizonTotal(members);
    const baseWeek = lineupFor(members, week).total;
    let best = null;
    for (const c of cands) {
      if (used.has(c.id)) continue;
      // Locked players cannot be dropped this week; a just-added player is not
      // offered straight back as the next drop.
      for (const d of members.filter(m => !m.locked && !m.isFa)) {
        // Never grow a pile at a one-slot position: adding a DEF means
        // dropping the DEF, not carrying two (same for a 3rd QB or TE).
        if (POS_CAP[c.pos] && d.pos !== c.pos && members.filter(m => m.pos === c.pos).length >= POS_CAP[c.pos]) continue;
        const next = members.filter(m => m !== d).concat([c]);
        const gain = horizonTotal(next) - base;
        if (gain < addMin) continue;
        const kv = keepValue(d) ?? 0;
        // Among near-equal gains, drop the player least valuable over the
        // rest of the season relative to what is free at his position.
        if (!best || gain > best.gain + 1 || (gain > best.gain - 1 && kv < best.kv)) {
          best = { add: c, drop: d, gain, kv, weekGain: lineupFor(next, week).total - baseWeek };
        }
      }
    }
    if (!best) break;
    moves.push(best);
    used.add(best.add.id);
    members = members.filter(m => m !== best.drop).concat([best.add]);
  }
}

// ----------------------------------------------------------- ownership trend ---
const risers = [...trendById.values()]
  .filter(r => r.rosDelta != null && r.rosDelta >= trendMin)
  .filter(r => !OUT_STATUSES.has(r.status || ''))
  .sort((a, b) => b.rosDelta - a.rosDelta || (b.rosPct ?? 0) - (a.rosPct ?? 0));

// -------------------------------------------------------------------- report ---
const f = n => (n == null ? 'n/a' : n.toFixed(2));
const f1 = n => (n == null ? 'n/a' : (n >= 0 ? '+' : '') + n.toFixed(1));
const addUrl = p => (p ? new URL(p, config.league.url).href : null);
const delta = d => (d == null ? 'trend n/a' : d === 0 ? 'flat' : d > 0 ? `+${d}` : `${d}`);
// "FA" is a first-come free add; "W (Sep 30)" is a waiver claim that runs on
// rolling priority at its own deadline. Always say which; never infer it from
// today's date.
const claimNote = st => {
  if (!st) return 'roster status n/a';
  if (/^W\b/.test(st)) {
    const until = st.replace(/^W\s*/, '').replace(/[()]/g, '').trim();
    return `waiver claim${until ? `, clears ${until}` : ''} — not counted for week ${week}`;
  }
  if (/^FA\b/i.test(st)) return 'free agent — first come';
  return st;
};
const L = [];
L.push(`# Team check — ${today} (Week ${week})`, '');
L.push(`Live Yahoo projections, fetched ${snapshot.fetchedAt}. Moves are judged over weeks ${weeks[0]}–${weeks.at(-1)}.`, '');

L.push('## Lineup health');
if (!swapNeeded.length && !lockedOut.length) L.push('No starters flagged OUT/bye this week.');
for (const s of swapNeeded) {
  L.push(`- **${s.slot}: ${s.out.name}** — ${s.reason}. ${s.replacement ? `Start **${s.replacement.name}** (${s.replacement.pos}, proj ${f(s.replacement.proj)}) from the bench.` : '**No eligible bench replacement — this slot scores zero unless you add someone (see Add/drop).**'}`);
}
for (const { s, reason } of lockedOut) L.push(`- **${s.slot}: ${s.name}** — ${reason}, and the slot is already locked.`);
if (watch.length) L.push('', '**Monitor before kickoff (Questionable):** ' + watch.map(w => w.name).join(', '));
if (lockedStarters.length || lockedBench.length) {
  L.push('', `_Already locked this week: ${[...lockedStarters.map(p => `${p.name} (${p.slot}, ${p.fanPts ?? '–'} pts)`), ...lockedBench.map(p => `${p.name} (bench, ${p.fanPts ?? '–'} pts)`)].join(', ')}._`);
}
L.push('');

L.push('## Start/sit');
L.push(`Current starters project **${f(currentProj)}**; best lineup still reachable projects **${f(now.total)}** (${f1(now.total - currentProj)}).`, '');
if (!startSit.length) L.push(`No movable bench player outprojects a movable starter by ≥${startSitMin} pts.`);
for (const s of startSit) {
  const q = WATCH_STATUSES.has(s.in.status || '') ? ` _(${s.in.status} — confirm before kickoff)_` : '';
  L.push(`- **${s.slot}:** start **${s.in.name}** (${s.in.team ?? '?'} ${s.in.pos ?? '?'}, proj ${f(s.in.proj)}${s.in.opp ? `, ${s.in.opp}` : ''}) over **${s.out.name}** (proj ${f(s.out.proj)}${s.out.opp ? `, ${s.out.opp}` : ''}) — **+${f(s.gain)}**${q}`);
}
L.push('');

L.push('## Roster shape — usable players per week');
L.push('', '| Week | QB | RB | WR | TE | K | DEF | Flags | Unavailable |', '|--:|--:|--:|--:|--:|--:|--:|---|---|');
for (const s of shape) {
  L.push(`| ${s.w} | ${POSITIONS.map(p => s.usable[p].length).join(' | ')} | ${s.flags.join('; ') || '—'} | ${s.missing.join(', ') || '—'} |`);
}
L.push('');
for (const s of surplus) L.push(`- **Surplus:** ${s}. A non-starting QB/TE/K/DEF is a trade chip or a wasted bench spot.`);
for (const p of irStash) L.push(`- **Open IR slot:** move **${p.name}** (${p.status}) to IR — that frees a bench spot for an add with no drop.`);
if (surplus.length || irStash.length) L.push('');

L.push('## Add/drop — by projected lineup points gained');
L.push('', `_Gate: the move must add ≥${addMin} projected lineup points over weeks ${weeks[0]}–${weeks.at(-1)}. Moves are sequential — each assumes the ones above it were made. "Keep value" is the dropped player's rest-of-season projection minus the best free agent at his position; a large positive number means shop him in a trade before dropping._`, '');
if (excluded.size) L.push(`_Vetoed after news research (excluded from the search): ${[...excluded].map(id => fa.get(id)?.name ?? id).join(', ')}._`, '');
if (!moves.length) {
  const n = POSITIONS.map(p => `${p} ${[...fa.values()].filter(x => x.pos === p).length}`).join(', ');
  L.push(`No add/drop clears the gate (free agents evaluated: ${n}).`);
}
moves.forEach((m, i) => {
  const kv = keepValue(m.drop);
  const chip = kv != null && kv > 15 ? ' **Trade chip — try to trade him before dropping.**' : '';
  const perWeek = weeks.map(w => `wk${w} ${f(projAt(m.add, w))}`).join(', ');
  const st = m.add.status ? ` **[${m.add.status} — check the news before adding]**` : '';
  L.push(`${i + 1}. **Add ${m.add.pos} ${m.add.name}**${st} (${m.add.team ?? '?'}; ${perWeek}; rest-of-season ${f(rosOf(m.add))}) — **drop ${m.drop.pos} ${m.drop.name}** (rest-of-season ${f(rosOf(m.drop))}, keep value ${kv == null ? 'n/a' : f1(kv)}).`);
  L.push(`   Lineup gain **${f1(m.gain)}** over the horizon, ${f1(m.weekGain)} this week. _(${claimNote(m.add.rosterStatus)})_${chip} ${addUrl(m.add.addPath) ?? ''}`);
});
L.push('');

L.push('## Ownership trend — available players being added', '');
L.push('_Discovery only: it orders attention and never gates an add. Yahoo does not document the window the delta covers._', '');
if (!withTrends) L.push('_Skipped (`--no-trends`)._');
else if (!risers.length) L.push(`No available player gained ≥${trendMin}% rostered.`);
else {
  for (const r of risers.slice(0, TREND_SHOW)) {
    const c = fa.get(r.id);
    const val = c ? `weeks ${weeks[0]}–${weeks.at(-1)} proj ${f(weeks.reduce((s, w) => s + projAt(c, w), 0))}${rosFa.has(r.id) ? `, rest-of-season ${f(rosFa.get(r.id))}` : ''}` : 'outside the top-25 projected free agents at his position in every week scanned';
    L.push(`- **${r.pos ?? '?'} ${r.name}** (${r.team ?? '?'}${r.depthChart ? `, ${r.depthChart}` : ''}) — ${r.rosPct}% rostered **${delta(r.rosDelta)}** · ${val} _(${claimNote(r.rosterStatus)})_`);
  }
  if (risers.length > TREND_SHOW) L.push(`- _…and ${risers.length - TREND_SHOW} more; full list in \`${cachePath}\`._`);
}

if (degradedFields.length) {
  L.push('', '## Degraded fields');
  [...new Set(degradedFields)].forEach(d => L.push(`- ${d}`));
}
const report = L.join('\n') + '\n';

if (!dryRun && !fromCache) {
  mkdirSync('data', { recursive: true });
  writeFileSync(cachePath, JSON.stringify(snapshot, null, 2));
}
const reportPath = `reports/${today}-team-check.md`;
if (!dryRun) { mkdirSync('reports', { recursive: true }); writeFileSync(reportPath, report); }
console.log(report);
if (!dryRun) console.log(`\n(written to ${reportPath})`);
