// Shared Yahoo fantasy DOM scrapers + the projection-optimal lineup solver.
//
// Extracted from optimize-lineup.mjs so weekly-check.mjs can use the same
// proven in-page scripts instead of its own hardcoded-column variants. Both
// the team page and the players page use a two-row thead whose LAST row aligns
// index-for-index with tbody, so every column is looked up by HEADER TEXT
// rather than a fixed offset. See research/dom-contract.md.
import { runJs, cd, sleep } from './cdp.mjs';

export const OUT_STATUSES = new Set(['Out', 'Doubtful', 'Injured Reserve', 'PUP', 'Suspended', 'NA']);
export const WATCH_STATUSES = new Set(['Questionable']);

const HEADER_LOOKUP = `
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  const num = s => { const m = txt(s).replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
  const lastHead = t => Array.from((Array.from(t.querySelectorAll('thead tr')).at(-1))?.querySelectorAll('th') || []).map(th => txt(th.textContent));
`;

export const SCRAPE_ROSTER = `async () => {
  ${HEADER_LOOKUP}
  const week = document.body.textContent.match(/Week\\s*(\\d+)/);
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
  return JSON.stringify({ url: location.href, week: week ? +week[1] : null, rows });
}`;

// On the players page in a week-projection stat mode, the "Fan Pts" column IS
// that week's projection — there is no separate Proj column.
export const SCRAPE_POOL = `async () => {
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

export function scrapeRoster(leagueUrl, teamId, week) {
  const url = `${leagueUrl}/${teamId}/team${week ? `?&week=${week}` : ''}`;
  cd(['navigate_page', '--url', url, '--timeout', '45000'], { timeout: 90_000 });
  return runJs(SCRAPE_ROSTER);
}

// Best-available at a single position, sorted by that week's projection
// DESCENDING. The old `pos=O&sort=AR` single-page scan sampled 25 rows off an
// ambiguous rank sort and could return zero players at an entire position —
// per-position + sort=PTS is what makes "no upgrade available" real evidence.
export function scrapePool(leagueUrl, pos, week) {
  const url = `${leagueUrl}/players?status=A&pos=${pos}&stat1=S_PW_${week}&sort=PTS&sdir=1`;
  cd(['navigate_page', '--url', url, '--timeout', '45000'], { timeout: 90_000 });
  sleep(1500);
  return runJs(SCRAPE_POOL);
}

// Projection-optimal legal lineup. Fixed slots first, flex last, so the flex
// cannot steal a player a dedicated slot needs (config.vorp._flexNote).
export function optimalLineup(pool, need, flex) {
  const sorted = pool.slice().sort((a, b) => b.proj - a.proj);
  const used = new Set();
  const picked = [];
  const degraded = [];
  const fits = (r, slot) => slot === 'W/R/T'
    ? flex.has(r.pos)
    : (r.pos === slot || (slot === 'DEF' && /^(DEF|DST)$/.test(r.pos)));
  for (const slot of [...need.filter(s => s !== 'W/R/T'), ...need.filter(s => s === 'W/R/T')]) {
    const c = sorted.find(r => !used.has(r) && fits(r, slot));
    if (c) { used.add(c); picked.push({ slot, player: c }); }
    else degraded.push(`no eligible player for slot ${slot}`);
  }
  return { picked, degraded };
}

// Pair each promoted bench player with the starter they displace. Prefers the
// same slot, then a same-position starter, then whatever is left, so a WR
// promotion never reports itself as beating an unrelated K.
export function pairSwaps(best, currentStarters) {
  const startingIds = new Set(currentStarters.map(r => r.id));
  const bestIds = new Set(best.map(b => b.player.id));
  const benchUp = best.filter(b => !startingIds.has(b.player.id));
  const remaining = currentStarters.filter(r => !bestIds.has(r.id));
  const swaps = [];
  for (const b of benchUp) {
    let i = remaining.findIndex(s => s.slot === b.slot);
    if (i === -1) i = remaining.findIndex(s => s.pos === b.player.pos);
    if (i === -1) i = 0;
    const out = remaining.length ? remaining.splice(i, 1)[0] : null;
    swaps.push({ slot: b.slot, in: b.player, out, gain: out ? +((b.player.proj ?? 0) - (out.proj ?? 0)).toFixed(2) : null });
  }
  return { swaps, sitDown: remaining };
}
