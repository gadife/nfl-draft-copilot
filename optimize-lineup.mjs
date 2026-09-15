// Week-N lineup optimizer: the start/sit half of in-season upkeep that
// weekly-check.mjs deliberately leaves out (it only flags OUT/bye starters,
// never "your bench is projected higher than your starter"), plus K/DEF
// streaming candidates, which weekly-check skips entirely.
//
// Read-only. Never submits a lineup change or an add/drop — see CLAUDE.md
// "must ask the manager first: anything touching the real league."
import { ensureYahooPage, runJs, cd, sleep } from './lib/cdp.mjs';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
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
const OUT = new Set(['Out', 'Doubtful', 'Injured Reserve', 'PUP', 'Suspended', 'NA']);

// Both the team page and the players page use a two-row thead whose LAST row
// aligns index-for-index with tbody, so every column is looked up by header
// text rather than a hardcoded offset. See research/dom-contract.md.
const HEADER_LOOKUP = `
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  const num = s => { const m = txt(s).replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
  const lastHead = t => Array.from((Array.from(t.querySelectorAll('thead tr')).at(-1))?.querySelectorAll('th') || []).map(th => txt(th.textContent));
`;

const SCRAPE_ROSTER = `async () => {
  ${HEADER_LOOKUP}
  const rows = [];
  for (const table of Array.from(document.querySelectorAll('table'))) {
    const ths = lastHead(table);
    const iProj = ths.findIndex(h => /^Proj Pts$/i.test(h));
    const iBye = ths.findIndex(h => /^Bye$/i.test(h));
    if (iProj === -1) continue;
    for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
      const link = tr.querySelector('a.name[data-ys-playerid], a[href*="/nfl/players/"]');
      if (!link) continue;
      const tds = Array.from(tr.querySelectorAll('td'));
      const cell = txt(link.closest('td')?.textContent || '');
      const pt = cell.match(/([A-Za-z]{2,3})\\s*-\\s*([A-Za-z/]+)/) || [];
      const statusEl = tr.querySelector('.ysf-player-status span[title]');
      rows.push({
        id: link.getAttribute('data-ys-playerid') || (link.href.match(/players\\/(\\d+)/) || [])[1] || null,
        name: link.getAttribute('title') || txt(link.textContent),
        slot: (tr.getAttribute('data-pos') || txt(tds[0]?.textContent)).replace(/_/g, '/'),
        team: pt[1] || null,
        pos: pt[2] || null,
        status: statusEl ? statusEl.getAttribute('title') : null,
        bye: iBye === -1 ? null : num(tds[iBye]?.textContent),
        proj: num(tds[iProj]?.textContent),
        opp: (cell.match(/(?:vs|@)\\s*[A-Za-z]{2,3}/) || [])[0] || null,
      });
    }
  }
  return JSON.stringify({ url: location.href, rows });
}`;

// On the players page in a week-projection stat mode, the "Fan Pts" column IS
// that week's projection — there is no separate Proj column.
const SCRAPE_POOL = `async () => {
  ${HEADER_LOOKUP}
  for (let attempt = 0; attempt < 20; attempt++) {
    const table = Array.from(document.querySelectorAll('table')).find(t => t.querySelector('a.name[data-ys-playerid]'));
    if (table) {
      const ths = lastHead(table);
      const iProj = ths.findIndex(h => /Fan Pts/i.test(h));
      const iBye = ths.findIndex(h => /^Bye$/i.test(h));
      const out = [];
      for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
        const link = tr.querySelector('a.name[data-ys-playerid]');
        if (!link) continue;
        const tds = Array.from(tr.querySelectorAll('td'));
        const cell = txt(link.closest('td')?.textContent || '');
        const pt = cell.match(/([A-Za-z]{2,3})\\s*-\\s*([A-Za-z/]+)/) || [];
        const statusEl = tr.querySelector('.ysf-player-status span[title]');
        const add = tr.querySelector('a[href*="addplayer?apid="]');
        out.push({
          id: link.getAttribute('data-ys-playerid'),
          name: link.getAttribute('title') || txt(link.textContent),
          team: pt[1] || null,
          pos: pt[2] || null,
          status: statusEl ? statusEl.getAttribute('title') : null,
          bye: iBye === -1 ? null : num(tds[iBye]?.textContent),
          proj: iProj === -1 ? null : num(tds[iProj]?.textContent),
          opp: (cell.match(/(?:vs|@)\\s*[A-Za-z]{2,3}/) || [])[0] || null,
          addPath: add ? add.getAttribute('href') : null,
        });
      }
      // Rows can appear a render ahead of the stat columns, so don't settle
      // for a partial table — keep polling until the projection column exists.
      if (out.length && iProj !== -1) return JSON.stringify({ url: location.href, projHeaderFound: true, rows: out });
      if (out.length && attempt === 19) return JSON.stringify({ url: location.href, projHeaderFound: false, rows: out });
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return JSON.stringify({ url: location.href, rows: [], err: 'no player table' });
}`;

function fetchLive() {
  ensureYahooPage(config.league.url);
  cd(['navigate_page', '--url', `${config.league.url}/${teamId}/team?&week=${week}`, '--timeout', '45000'], { timeout: 90_000 });
  const roster = runJs(SCRAPE_ROSTER);
  const pools = {};
  for (const pos of streamPos) {
    const url = `${config.league.url}/players?status=A&pos=${pos}&stat1=S_PW_${week}&sort=PTS&sdir=1`;
    cd(['navigate_page', '--url', url, '--timeout', '45000'], { timeout: 90_000 });
    sleep(1500);
    pools[pos] = runJs(SCRAPE_POOL);
  }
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
const startable = all.filter(r => r.proj != null && r.pos && !OUT.has(r.status || '') && r.bye !== week);
if (all.some(r => r.proj == null)) degradedFields.push('proj (missing for some roster rows)');

// Projection-optimal legal lineup. Fixed slots first, flex last, so the flex
// cannot steal a player a dedicated slot needs (config.vorp._flexNote).
function optimal(pool) {
  const sorted = pool.slice().sort((a, b) => b.proj - a.proj);
  const used = new Set();
  const picked = [];
  const fits = (r, slot) => slot === 'W/R/T' ? FLEX.has(r.pos) : (r.pos === slot || (slot === 'DEF' && /^(DEF|DST)$/.test(r.pos)));
  for (const slot of [...NEED.filter(s => s !== 'W/R/T'), ...NEED.filter(s => s === 'W/R/T')]) {
    const c = sorted.find(r => !used.has(r) && fits(r, slot));
    if (c) { used.add(c); picked.push({ slot, player: c }); }
    else degradedFields.push(`no eligible player for slot ${slot}`);
  }
  return picked;
}

const best = optimal(startable);
const sum = a => a.reduce((s, x) => s + (x.player?.proj ?? x.proj ?? 0), 0);
const currentStarters = all.filter(r => r.slot !== 'BN');
const currentProj = currentStarters.reduce((s, r) => s + (r.proj ?? 0), 0);
const bestProj = sum(best);

// A swap is only worth naming if the incoming player is not already starting.
const startingIds = new Set(currentStarters.map(r => r.id));
const bestIds = new Set(best.map(b => b.player.id));
const benchUp = best.filter(b => !startingIds.has(b.player.id));
const sitDown = currentStarters.filter(r => !bestIds.has(r.id));

// K/DEF streaming: compare the best free agent to the incumbent starter.
const streams = [];
for (const pos of streamPos) {
  const pool = (snap.pools?.[pos]?.rows || []).filter(r => r.proj != null && !OUT.has(r.status || '') && r.bye !== week);
  if (!snap.pools?.[pos]?.projHeaderFound) degradedFields.push(`${pos} pool — week-${week} projection column not found`);
  const incumbent = currentStarters.find(r => r.slot === pos) || all.find(r => r.pos === pos);
  const top = pool.sort((a, b) => b.proj - a.proj).slice(0, 4);
  if (incumbent && top.length) streams.push({ pos, incumbent, top, delta: +(top[0].proj - (incumbent.proj ?? 0)).toFixed(2) });
}

const f = n => (n == null ? '—' : n.toFixed(2));
const L = [];
L.push(`# Week ${week} lineup optimization — ${today}`, '');
L.push(`**Current starters project ${f(currentProj)}. Best legal lineup projects ${f(bestProj)} (+${f(bestProj - currentProj)}).**`, '');

if (!benchUp.length && !sitDown.length) {
  L.push('The lineup is already projection-optimal — no swap improves it.', '');
} else {
  L.push('## Suggested swaps', '');
  for (const b of benchUp) {
    const outp = sitDown.find(s => s.slot === b.slot) || sitDown[0];
    L.push(`- **${b.slot}:** start **${b.player.name}** (${b.player.team} ${b.player.pos}, proj ${f(b.player.proj)}${b.player.opp ? `, ${b.player.opp}` : ''})` +
      (outp ? ` over **${outp.name}** (proj ${f(outp.proj)}${outp.opp ? `, ${outp.opp}` : ''}) — +${f((b.player.proj ?? 0) - (outp.proj ?? 0))}` : ''));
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
