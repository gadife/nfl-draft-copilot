// Shared Yahoo fantasy DOM scrapers + the projection-optimal lineup solver.
//
// Extracted from optimize-lineup.mjs so weekly-check.mjs can use the same
// proven in-page scripts instead of its own hardcoded-column variants. Both
// the team page and the players page use a two-row thead whose LAST row aligns
// index-for-index with tbody, so every column is looked up by HEADER TEXT
// rather than a fixed offset. See research/dom-contract.md.
import { runJs, cd, sleep } from './cdp.mjs';

// Yahoo's status badge title is the SHORT code on the team page ("IR", "O")
// and the long name elsewhere. Both spellings have to be here: with only the
// long names an IR player read as healthy, and week 9's report offered RJ
// Harvey (IR, proj 0.00) as the bench replacement for a bye.
export const OUT_STATUSES = new Set([
  'Out', 'Doubtful', 'Injured Reserve', 'PUP', 'Suspended', 'NA',
  'O', 'D', 'IR', 'IR-R', 'IR-LT', 'PUP-R', 'PUP-P', 'NFI', 'NFI-R', 'SUSP', 'COV-IR',
]);
// Statuses an IR slot accepts in this league: NFL 'Out' as well as 'IR'.
export const IR_ELIGIBLE = new Set(['Out', 'O', 'Injured Reserve', 'IR', 'IR-R', 'IR-LT', 'PUP', 'PUP-R', 'PUP-P', 'NFI', 'NFI-R', 'COV-IR']);
export const WATCH_STATUSES = new Set(['Questionable']);

const HEADER_LOOKUP = `
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  const num = s => { const m = txt(s).replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
  const lastHead = t => Array.from((Array.from(t.querySelectorAll('thead tr')).at(-1))?.querySelectorAll('th') || []).map(th => txt(th.textContent));
  // A percent-with-trend cell reads "21% (+2)", "2% (-1)", or "43% (\\u2013)"
  // where the en dash means unchanged. The week-projection view prints a bare
  // "21%" with no parenthetical, and there the delta is genuinely unmeasured —
  // null, not 0. Telling those apart is the whole point of this helper.
  const pctTrend = s => {
    const m = txt(s).match(/^(\\d+)%(?:\\s*\\(([^)]*)\\))?$/);
    if (!m) return { pct: null, delta: null };
    if (m[2] === undefined) return { pct: +m[1], delta: null };
    const d = m[2].replace(/[\\u2212\\u2013\\u2014]/g, '-').match(/-?\\d+/);
    return { pct: +m[1], delta: d ? +d[0] : 0 };
  };
`;

export const SCRAPE_ROSTER = `async () => {
  ${HEADER_LOOKUP}
  const week = document.body.textContent.match(/Week\\s*(\\d+)/);
  const rows = [];
  for (const table of Array.from(document.querySelectorAll('table'))) {
    const ths = lastHead(table);
    const iProj = ths.findIndex(h => /^Proj Pts$/i.test(h));
    const iBye = ths.findIndex(h => /^Bye$/i.test(h));
    const iFan = ths.findIndex(h => /^Fan Pts$/i.test(h));
    if (iProj === -1) continue;
    for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
      const link = tr.querySelector('a.name[data-ys-playerid], a[href*="/nfl/players/"]');
      if (!link) continue;
      // A bye-week row collapses its game columns into one colspan'd "Bye"
      // cell, so index by expanded column position, not raw td order —
      // otherwise Proj Pts reads a % column (Aaron Jones "projected" 94).
      const tds = Array.from(tr.querySelectorAll('td')).flatMap(td => Array(Math.max(1, td.colSpan || 1)).fill(td));
      const cell = txt(link.closest('td')?.textContent || '');
      const pt = cell.match(/([A-Za-z]{2,3})\\s+-\\s+([A-Za-z/]+)/) || [];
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
        fanPts: iFan === -1 ? null : num(tds[iFan]?.textContent),
        // Yahoo drops the slot <select> the moment a player's game kicks off.
        // A locked row cannot be moved, so the solver must not "swap" it.
        locked: !tr.querySelector('select'),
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
      const iRosterStatus = ths.findIndex(h => /^Roster Status$/i.test(h));
      const iRos = ths.findIndex(h => /%\\s*Ros/i.test(h));
      const out = [];
      for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
        const link = tr.querySelector('a.name[data-ys-playerid]');
        if (!link) continue;
        const tds = Array.from(tr.querySelectorAll('td'));
        const cell = txt(link.closest('td')?.textContent || '');
        const pt = cell.match(/([A-Za-z]{2,3})\\s+-\\s+([A-Za-z/]+)/) || [];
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
          // The players list keeps printing a week projection after the game
          // is over ("Final W 26-3"). A row with no kickoff time and no bye has
          // already started, so adding him buys nothing this week.
          started: !/(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\\s+\\d{1,2}:\\d{2}\\s*[ap]m/i.test(cell) && !/\\bBye\\b/.test(cell),
          opp: (cell.match(/(?:vs|@)\\s*[A-Za-z]{2,3}/) || [])[0] || null,
          // "FA" vs "W (Sep 30)": a waiver claim and a free add are different
          // moves with different deadlines, so never infer one from the date.
          rosterStatus: iRosterStatus === -1 ? null : (txt(tds[iRosterStatus]?.textContent) || null),
          rosPct: pctTrend(tds[iRos]?.textContent).pct,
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
  return scrapePlayers(leagueUrl, { pos, stat: `S_PW_${week}` });
}

// The same list in any stat view, 25 rows sorted by that view's Fan Pts desc.
//   stat   S_PW_<n> one week's projection · S_PSR_<season> remaining games
//   status A = available · <teamId> = that team's roster · ALL = everyone
// In every projection view the "Fan Pts" column is the projection itself, so
// the row's `proj` means "projected points in the view you asked for".
export function scrapePlayers(leagueUrl, { pos, stat, status = 'A', count = 0 }) {
  const url = `${leagueUrl}/players?status=${status}&pos=${pos}&stat1=${stat}&sort=PTS&sdir=1${count ? `&count=${count}` : ''}`;
  cd(['navigate_page', '--url', url, '--timeout', '45000'], { timeout: 90_000 });
  sleep(1500);
  return runJs(SCRAPE_POOL);
}

// Yahoo's Research stat view (`stat1=R_O`) is the only players view that renders
// the ownership TREND: its "% Ros" cell reads "21% (+2)" where the
// week-projection view prints a bare "21%". That delta is the crowd's actioned
// behaviour — managers who already added the guy — as opposed to a projection.
// Yahoo does not document the window the delta covers, so neither do we.
export const SCRAPE_TRENDS = `async () => {
  ${HEADER_LOOKUP}
  for (let attempt = 0; attempt < 20; attempt++) {
    const table = Array.from(document.querySelectorAll('table')).find(t => t.querySelector('a.name[data-ys-playerid]'));
    if (table) {
      const ths = lastHead(table);
      const iRos = ths.findIndex(h => /%\\s*Ros/i.test(h));
      const iStart = ths.findIndex(h => /%\\s*Start/i.test(h));
      const iRosterStatus = ths.findIndex(h => /^Roster Status$/i.test(h));
      const iPick = ths.findIndex(h => /^Avg Pick$/i.test(h));
      const iDepth = ths.findIndex(h => /^Depth Chart$/i.test(h));
      const out = [];
      for (const tr of Array.from(table.querySelectorAll('tbody tr'))) {
        const link = tr.querySelector('a.name[data-ys-playerid]');
        if (!link) continue;
        const tds = Array.from(tr.querySelectorAll('td'));
        const cell = txt(link.closest('td')?.textContent || '');
        const pt = cell.match(/([A-Za-z]{2,3})\\s+-\\s+([A-Za-z/]+)/) || [];
        const statusEl = tr.querySelector('.ysf-player-status span[title]');
        const add = tr.querySelector('a[href*="addplayer?apid="]');
        const ros = pctTrend(tds[iRos]?.textContent);
        const start = pctTrend(tds[iStart]?.textContent);
        const depth = iDepth === -1 ? '' : txt(tds[iDepth]?.textContent);
        out.push({
          id: link.getAttribute('data-ys-playerid'),
          name: link.getAttribute('title') || txt(link.textContent),
          team: pt[1] || null,
          pos: pt[2] || null,
          status: statusEl ? statusEl.getAttribute('title') : null,
          rosterStatus: iRosterStatus === -1 ? null : (txt(tds[iRosterStatus]?.textContent) || null),
          rosPct: ros.pct,
          rosDelta: ros.delta,
          startPct: start.pct,
          startDelta: start.delta,
          avgPick: iPick === -1 ? null : num(tds[iPick]?.textContent),
          depthChart: depth && depth !== '-' ? depth : null,
          addPath: add ? add.getAttribute('href') : null,
        });
      }
      // Same rule as SCRAPE_POOL: rows can render a beat ahead of the stat
      // columns, so a table without the column we came for is not a result.
      if (out.length && iRos !== -1) return JSON.stringify({ url: location.href, rosHeaderFound: true, rows: out });
      if (out.length && attempt === 19) return JSON.stringify({ url: location.href, rosHeaderFound: false, rows: out });
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return JSON.stringify({ url: location.href, rows: [], err: 'no player table' });
}`;

// Available players at one position, sorted by % rostered DESCENDING, which is
// the band where an add is actually plausible — probing page 2 at WR already
// read 4% down to 1%, i.e. noise in a 12-team league. `pages` walks Yahoo's
// `count=` offset so the window is a stated parameter rather than a silent 25.
export function scrapeTrends(leagueUrl, pos, pages = 2) {
  const PAGE_SIZE = 25; // Yahoo's fixed page length on the players list
  const seen = new Set();
  const rows = [];
  let url = null;
  let rosHeaderFound = true;
  let pagesRead = 0;
  for (let page = 0; page < pages; page++) {
    const pageUrl = `${leagueUrl}/players?status=A&pos=${pos}&stat1=R_O&sort=R_PO&sdir=1&count=${page * PAGE_SIZE}`;
    cd(['navigate_page', '--url', pageUrl, '--timeout', '45000'], { timeout: 90_000 });
    sleep(1500);
    const res = runJs(SCRAPE_TRENDS);
    url = res.url ?? pageUrl;
    rosHeaderFound = rosHeaderFound && !!res.rosHeaderFound;
    pagesRead++;
    const pageRows = res.rows || [];
    for (const r of pageRows) {
      if (!r.id || seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    if (pageRows.length < PAGE_SIZE) break; // short page means the pool ran out
  }
  return { url, rosHeaderFound, pagesRead, rows };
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

// Lock-aware lineup for a week that is already under way. A starter whose game
// has kicked off keeps his slot (Yahoo will not move him), a locked bench
// player cannot be promoted, and only the remaining slots are solved. Without
// this the Friday report "swaps" players who played on Thursday.
//   players: [{ id, pos, slot, proj, locked, out }]
export function lockedAwareLineup(players, need, flex) {
  const isStart = s => s && s !== 'BN' && s !== 'IR';
  const fixed = players.filter(p => p.locked && isStart(p.slot));
  const open = need.slice();
  for (const f of fixed) { const i = open.indexOf(f.slot); if (i !== -1) open.splice(i, 1); }
  const pool = players.filter(p => !p.locked && !p.out && p.proj != null && p.pos);
  const { picked, degraded } = optimalLineup(pool, open, flex);
  const all = [...fixed.map(p => ({ slot: p.slot, player: p, locked: true })), ...picked];
  return { picked: all, degraded, total: all.reduce((s, b) => s + (b.player.proj ?? 0), 0) };
}
