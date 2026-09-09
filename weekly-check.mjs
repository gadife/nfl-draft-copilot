// In-season team check: current lineup health (injuries/byes) + waiver-wire
// upgrade candidates, cross-referenced against the draft rankings model.
// Read-only — never submits a roster move. See CLAUDE.md: "Must ask the
// manager first: anything touching the real league."
import { ensureYahooPage, runJs, cd } from './lib/cdp.mjs';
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

const teamId = 12; // matches check-lineup.mjs / find-team-id.mjs for this league
const today = new Date().toISOString().slice(0, 10);
const cachePath = 'data/team-check-latest.json';
const OUT_STATUSES = new Set(['Out', 'Doubtful', 'Injured Reserve', 'PUP', 'Suspended', 'NA']);
const WATCH_STATUSES = new Set(['Questionable']);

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

function fetchLive() {
  ensureYahooPage(config.league.url);
  const lineupUrl = `${config.league.url}/${teamId}/team${weekOverride ? `?&week=${weekOverride}` : ''}`;
  cd(['navigate_page', '--url', lineupUrl, '--timeout', '45000'], { timeout: 90_000 });
  const lineup = runJs(`async () => {
    const week = document.body.textContent.match(/Week\\s*(\\d+)/);
    const rows = Array.from(document.querySelectorAll('table tr[data-pos]')).map(tr => {
      const slot = tr.getAttribute('data-pos').replace(/_/g, '/');
      const nameLink = tr.querySelector('a.name[data-ys-playerid]');
      if (!nameLink) return null;
      const id = nameLink.getAttribute('data-ys-playerid');
      const name = nameLink.getAttribute('title') || nameLink.textContent.trim();
      const statusEl = tr.querySelector('.ysf-player-status span[title]');
      const status = statusEl ? statusEl.getAttribute('title') : null;
      const tds = Array.from(tr.querySelectorAll('td'));
      const bye = tds[3] ? parseInt(tds[3].textContent.trim(), 10) : null;
      const proj = tds[5] ? parseFloat(tds[5].textContent.trim()) : null;
      return { slot, id, name, status, bye, proj: Number.isFinite(proj) ? proj : null };
    }).filter(Boolean);
    return JSON.stringify({ week: week ? +week[1] : null, rows });
  }`);

  const faUrl = `${config.league.url}/players?status=A&pos=O&stat1=S_S_2026&sort=AR&sdir=1`;
  cd(['navigate_page', '--url', faUrl, '--timeout', '45000'], { timeout: 90_000 });
  const freeAgents = runJs(`async () => {
    const rows = Array.from(document.querySelectorAll('table tr')).filter(tr => tr.querySelector('a.name[data-ys-playerid]'));
    const out = rows.map(tr => {
      const nameLink = tr.querySelector('a.name[data-ys-playerid]');
      const id = nameLink.getAttribute('data-ys-playerid');
      const name = nameLink.getAttribute('title') || nameLink.textContent.trim();
      const statusEl = tr.querySelector('.ysf-player-status span[title]');
      const status = statusEl ? statusEl.getAttribute('title') : null;
      const posTeamText = tr.querySelector('.D-b .Fz-xxs')?.textContent.trim() || '';
      const posMatch = posTeamText.match(/-\\s*(QB|RB|WR|TE|K|DEF)\\b/);
      const addLink = tr.querySelector('a[href*="addplayer?apid="]');
      return { id, name, status, pos: posMatch ? posMatch[1] : null, addPath: addLink ? addLink.getAttribute('href') : null };
    });
    return JSON.stringify(out);
  }`);

  const snapshot = { fetchedAt: new Date().toISOString(), lineup, freeAgents };
  mkdirSync('data', { recursive: true });
  writeFileSync(cachePath, JSON.stringify(snapshot, null, 2));
  return snapshot;
}

function loadSnapshot() {
  if (fromCache || dryRun) {
    if (!existsSync(cachePath)) throw new Error(`--from-cache/--dry-run requested but ${cachePath} does not exist yet — run once without it first`);
    return JSON.parse(readFileSync(cachePath, 'utf8'));
  }
  return fetchLive();
}

const { byId: rankById, path: rankingsPath } = loadRankings();
const degradedFields = [];
if (!rankingsPath) degradedFields.push('rankings — no data/rankings-*.json found, VORP comparisons skipped');

const snapshot = loadSnapshot();
const week = weekOverride ? +weekOverride : snapshot.lineup.week;
const lineup = snapshot.lineup.rows.map(r => ({ ...r, vorp: rankById.get(r.id)?.vorp ?? null, pos: rankById.get(r.id)?.pos ?? null }));
const freeAgents = snapshot.freeAgents.map(r => ({ ...r, vorp: rankById.get(r.id)?.vorp ?? null }));

const starters = lineup.filter(r => r.slot !== 'BN');
const bench = lineup.filter(r => r.slot === 'BN');

// --- Lineup health: starters who need a swap this week vs. starters to monitor ---
const flexEligible = new Set(config.roster.flexEligible);
function eligibleReplacements(slot) {
  const wantPos = slot === 'W/R/T' ? null : slot;
  return bench.filter(b => {
    if (OUT_STATUS(b)) return false;
    if (wantPos) return b.pos === wantPos;
    return b.pos && flexEligible.has(b.pos);
  }).sort((a, b) => (b.proj ?? -Infinity) - (a.proj ?? -Infinity));
}
function OUT_STATUS(p) { return p.bye === week || OUT_STATUSES.has(p.status); }

const swapNeeded = [];
const watch = [];
for (const s of starters) {
  if (OUT_STATUS(s)) {
    const reason = s.bye === week ? `bye week ${week}` : s.status;
    const [best] = eligibleReplacements(s.slot);
    swapNeeded.push({ slot: s.slot, out: s, reason, replacement: best ?? null });
  } else if (WATCH_STATUSES.has(s.status)) {
    watch.push(s);
  }
}

// --- Waiver upgrades: weakest bench player per position vs. best available FA ---
const upgrades = [];
const benchByPos = new Map();
for (const b of bench) {
  if (!b.pos) continue;
  if (!benchByPos.has(b.pos) || (b.vorp ?? -Infinity) < (benchByPos.get(b.pos).vorp ?? -Infinity)) benchByPos.set(b.pos, b);
}
const faByPos = new Map();
for (const f of freeAgents) {
  if (!f.pos || f.vorp == null) continue;
  if (!faByPos.has(f.pos) || f.vorp > faByPos.get(f.pos).vorp) faByPos.set(f.pos, f);
}
for (const [pos, weakest] of benchByPos) {
  const bestFa = faByPos.get(pos);
  if (bestFa && weakest.vorp != null && bestFa.vorp - weakest.vorp > 5) {
    upgrades.push({ pos, drop: weakest, add: bestFa, delta: +(bestFa.vorp - weakest.vorp).toFixed(1) });
  }
}
if (freeAgents.some(f => f.vorp == null)) {
  degradedFields.push('some free agents not present in the rankings file (rookies/waiver-only adds) — excluded from upgrade comparison, not scored as zero');
}

// --- Report ---
const lines = [];
lines.push(`# Team check — ${today}${week ? ` (Week ${week})` : ''}`);
lines.push('');
lines.push(rankingsPath ? `Rankings source: \`${rankingsPath}\`` : '**Degraded: no rankings file found.**');
lines.push('');
lines.push('## Lineup health');
if (swapNeeded.length === 0) lines.push('No starters flagged OUT/bye this week.');
for (const s of swapNeeded) {
  lines.push(`- **${s.slot}: ${s.out.name}** — ${s.reason}. ${s.replacement ? `Suggest **${s.replacement.name}** (${s.replacement.pos}, proj ${s.replacement.proj ?? 'n/a'}) from bench.` : '_No eligible bench replacement found — check waivers._'}`);
}
if (watch.length) {
  lines.push('');
  lines.push('**Monitor before kickoff (Questionable):** ' + watch.map(w => w.name).join(', '));
}
lines.push('');
lines.push('## Waiver-wire upgrades');
if (upgrades.length === 0) lines.push('No bench position is significantly behind the best available free agent.');
for (const u of upgrades) {
  lines.push(`- **${u.pos}:** drop **${u.drop.name}** (VORP ${u.drop.vorp.toFixed(1)}) → add **${u.add.name}** (VORP ${u.add.vorp.toFixed(1)}, Δ${u.delta}). \`https://football.fantasysports.yahoo.com${u.add.addPath}\``);
}
if (degradedFields.length) {
  lines.push('');
  lines.push('## Degraded fields');
  degradedFields.forEach(d => lines.push(`- ${d}`));
}
const report = lines.join('\n') + '\n';

mkdirSync('reports', { recursive: true });
const reportPath = `reports/${today}-team-check.md`;
if (!dryRun) writeFileSync(reportPath, report);
console.log(report);
if (!dryRun) console.log(`\n(written to ${reportPath})`);
