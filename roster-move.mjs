// Roster transactions (add/drop, starting-lineup changes) against the live league.
//
// ADVISORY-FIRST PROJECT, DELIBERATE EXCEPTION: every other season-management
// script is read-only. This one mutates, so it is opt-in per invocation and
// defaults to --inspect. Never call it without an explicit human go-ahead --
// see "Never transact without an explicit go-ahead" in
// .claude/skills/manage-team/SKILL.md.
//
// STATUS, verified 2026-09-23 (week 3):
//   --lineup  : the POST works, but the harness safety classifier blocks the
//               submit step. Run it yourself with a `!` prefix.
//               Fixed 2026-09-25: the legality check counted only players with
//               a <select>, so once a starter's game kicked off (Yahoo drops
//               his <select>) it saw a short lineup and refused with a bogus
//               "not legal". It now also counts locked starters read from
//               tr[data-pos]. Symptom was "needs [.. WR, WR], would be [.. WR]"
//               on the Friday after Thursday night football.
//   --add/--drop : DOES NOT WORK. Two mechanisms were tried and both failed
//               for technical reasons, NOT a classifier block:
//                 1. clicking a label-matched submit button -- Yahoo's confirm
//                    control is a text-less `type=button`, so no label matches
//                    and it fails with "no submit button found";
//                 2. submitting the form directly with its own
//                    stage=2/crumb/apid hidden fields -- the POST is accepted
//                    but Yahoo does not process it: the target stayed a free
//                    agent, the drop stayed on the roster, and no pending
//                    claim appeared. Yahoo evidently requires its own
//                    `add-drop-trigger-btn` JS flow (probably a confirm modal
//                    posting extra state) that was not reverse-engineered.
//               Neither attempt changed the roster -- they are safe no-ops --
//               but do not trust this path. Use the addplayer URL by hand.
//
// League identity comes from config.json only (gitignored) -- never hardcode it.
//
//   node roster-move.mjs --inspect --add <apid>
//   node roster-move.mjs --add <apid> --drop <playerId> --dry-run
//   node roster-move.mjs --add <apid> --drop <playerId> --submit
//   node roster-move.mjs --lineup <playerId>=<SLOT>,<playerId>=<SLOT>,... --dry-run
//   node roster-move.mjs --lineup <playerId>=<SLOT>,... --submit
//
// The lineup form is POST <league>/<teamId>/editroster with one <select>
// per player NAMED BY YAHOO PLAYER ID (identity by id only, never display
// text) plus hidden week/crumb/jsubmit fields. Yahoo's own Save button is
// JS-driven and absent from form.elements, so we set the selects and submit
// the form directly -- which means the POST carries exactly the assignment we
// validated, and nothing else.

import { ensureYahooPage, runJs, cd, sleep } from './lib/cdp.mjs';
import config from './config.json' with { type: 'json' };

const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const addId = val('--add');
const dropId = val('--drop');
const lineupArg = val('--lineup');
const submit = args.includes('--submit');
const dryRun = args.includes('--dry-run');
const inspect = args.includes('--inspect') || (!submit && !dryRun);

const teamId = 12; // matches weekly-check.mjs / check-lineup.mjs for this league
const league = config.league.url;
const week = val('--week');

ensureYahooPage(league);

// ---------------------------------------------------------------- lineup mode
if (lineupArg) {
  const want = new Map();
  for (const pair of lineupArg.split(',').filter(Boolean)) {
    const [id, slot] = pair.split('=');
    if (!id || !slot) throw new Error(`bad --lineup entry "${pair}" — expected <playerId>=<SLOT>`);
    want.set(id.trim(), slot.trim());
  }

  const url = `${league}/${teamId}/team${week ? `?&week=${week}` : ''}`;
  cd(['navigate_page', '--url', url, '--timeout', '45000'], { timeout: 90_000 });
  sleep(2500);

  const current = runJs(`async () => {
    const f = [...document.forms].find(x => /editroster/.test(x.getAttribute('action') || ''));
    if (!f) return JSON.stringify({ err: 'no editroster form on page' });
    const selects = [...f.querySelectorAll('select')].map(s => ({
      id: s.name, value: s.value,
      options: [...s.options].map(o => o.value),
      name: (s.closest('tr')?.querySelector('a.name')?.textContent || '').trim(),
    }));
    // Players whose game has kicked off are locked: Yahoo renders their row
    // WITHOUT a <select>, so they are invisible in form.elements. They still
    // occupy their starting slot, so the legality check has to count them or
    // it reports a bogus "not legal" every week after Thursday night.
    const locked = [...document.querySelectorAll('table tr[data-pos]')]
      .filter(tr => !tr.querySelector('select'))
      .map(tr => {
        const a = tr.querySelector('a.name[data-ys-playerid]');
        return a ? { id: a.getAttribute('data-ys-playerid'), slot: (tr.getAttribute('data-pos') || '').replace(/_/g, '/'), name: a.textContent.trim() } : null;
      }).filter(Boolean);
    const wk = f.querySelector('input[name=week]')?.value ?? null;
    return JSON.stringify({ url: location.href, week: wk, selects, locked });
  }`);
  if (current.err) throw new Error(current.err);

  const byId = new Map(current.selects.map(s => [s.id, s]));
  const problems = [];
  for (const [id, slot] of want) {
    const s = byId.get(id);
    if (!s) {
      const lk = (current.locked ?? []).find(r => r.id === id);
      problems.push(lk
        ? `${lk.name} (${id}) is locked — his game has already kicked off, so his slot cannot change`
        : `player ${id} has no lineup select on this page (not on the roster, or IR)`);
      continue;
    }
    if (!s.options.includes(slot)) problems.push(`${s.name} (${id}) cannot play ${slot} — allowed: ${s.options.join('/')}`);
  }

  // Validate the FULL resulting assignment, not just the changed rows: Yahoo
  // rejects an illegal lineup, and a half-applied swap is worse than none.
  const final = new Map([
    ...(current.locked ?? []).map(r => [r.id, r.slot]),
    ...current.selects.map(s => [s.id, s.value]),
  ]);
  for (const [id, slot] of want) if (byId.has(id)) final.set(id, slot);
  const need = config.roster.starters.map(s => s.replace(/_/g, '/')).sort();
  const got = [...final.values()].filter(v => v !== 'BN' && v !== 'IR').sort();
  if (need.join() !== got.join()) {
    const lockedNote = (current.locked ?? []).filter(r => r.slot !== 'BN' && r.slot !== 'IR');
    problems.push(`resulting lineup is not legal — needs [${need.join(', ')}], would be [${got.join(', ')}]`
      + (lockedNote.length ? ` (counting locked starters: ${lockedNote.map(r => `${r.name} ${r.slot}`).join(', ')})` : ''));
  }

  const changes = [...want].filter(([id]) => byId.has(id) && byId.get(id).value !== want.get(id))
    .map(([id, slot]) => `${byId.get(id).name} (${id}): ${byId.get(id).value} → ${slot}`);
  const noops = [...want].filter(([id]) => byId.has(id) && byId.get(id).value === want.get(id))
    .map(([id]) => `${byId.get(id).name} (${id}) already ${want.get(id)}`);

  console.log(`Week ${current.week ?? '?'} lineup plan:`);
  changes.forEach(c => console.log(`  CHANGE  ${c}`));
  noops.forEach(c => console.log(`  no-op   ${c}`));
  problems.forEach(p => console.log(`  BLOCKED ${p}`));

  if (problems.length) { console.error('\nRefusing to submit — fix the problems above.'); process.exit(1); }
  if (!changes.length) { console.log('\nNothing to change.'); process.exit(0); }
  if (inspect || dryRun) { console.log(`\n(${dryRun ? '--dry-run' : '--inspect'}: nothing submitted)`); process.exit(0); }

  const assignJson = JSON.stringify([...want]);
  const done = runJs(`async () => {
    const f = [...document.forms].find(x => /editroster/.test(x.getAttribute('action') || ''));
    if (!f) return JSON.stringify({ ok: false, why: 'form vanished' });
    const applied = [];
    for (const [id, slot] of ${assignJson}) {
      const s = f.querySelector('select[name="' + id + '"]');
      if (!s) return JSON.stringify({ ok: false, why: 'select gone for ' + id });
      s.value = slot;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      applied.push(id + '=' + s.value);
    }
    f.submit();
    return JSON.stringify({ ok: true, applied });
  }`);
  console.log('\n' + JSON.stringify(done));
  if (!done.ok) process.exit(1);

  sleep(5000);
  const after = runJs(`async () => {
    const rows = [...document.querySelectorAll('table tr[data-pos]')].map(tr => {
      const a = tr.querySelector('a.name[data-ys-playerid]');
      return a ? { id: a.getAttribute('data-ys-playerid'), slot: (tr.getAttribute('data-pos') || '').replace(/_/g, '/'), name: a.textContent.trim() } : null;
    }).filter(Boolean);
    const msg = (document.body.innerText.match(/(error|invalid|cannot|not allowed|too many)[^.\\n]{0,110}/i) || [])[0] || null;
    return JSON.stringify({ url: location.href, msg, rows });
  }`);

  console.log('\n--- lineup after submit ---');
  if (after.msg) console.log(`page message: ${after.msg}`);
  const post = new Map(after.rows.map(r => [r.id, r.slot]));
  let allOk = true;
  for (const [id, slot] of want) {
    const actual = post.get(id);
    const ok = actual === slot;
    if (!ok) allOk = false;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${byId.get(id)?.name ?? id}: ${actual ?? 'not found'} (wanted ${slot})`);
  }
  console.log(allOk ? '\nAll requested slots confirmed on the live page.' : '\nSome slots did NOT apply — re-check manually before kickoff.');
  process.exit(allOk ? 0 : 1);
}

// -------------------------------------------------------------- add/drop mode
if (!addId) throw new Error('need --add <apid> or --lineup <playerId>=<SLOT>,...');

const addUrl = `${league}/addplayer?apid=${addId}`;
cd(['navigate_page', '--url', addUrl, '--timeout', '45000'], { timeout: 90_000 });
sleep(3000);

// Read the form before touching it: Yahoo varies this page by league settings
// (waiver vs free agent, drop-required vs not), so we never blind-submit.
const shape = runJs(`async () => {
  const forms = [...document.forms].map(f => ({
    name: f.name, action: f.getAttribute('action'), method: f.method,
    fields: [...f.elements].slice(0, 60).map(e => ({
      tag: e.tagName, type: e.type, name: e.name, value: String(e.value ?? '').slice(0, 60) })),
  }));
  const drops = [...document.querySelectorAll('input[type=radio], input[type=checkbox]')]
    .slice(0, 80).map(i => ({
      name: i.name, value: i.value, checked: i.checked,
      row: (i.closest('tr')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 90) }));
  const buttons = [...document.querySelectorAll('button, input[type=submit]')]
    .slice(0, 30).map(b => ({
      tag: b.tagName, type: b.type, name: b.name, id: b.id,
      text: String(b.innerText || b.value || '').trim().slice(0, 40) }));
  return JSON.stringify({
    url: location.href,
    text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 1500),
    forms, drops, buttons });
}`);

console.log(JSON.stringify(shape, null, 1));

if (inspect || dryRun) {
  console.log(`\n(${dryRun ? '--dry-run' : '--inspect'}: nothing submitted)`);
  if (dropId) console.log(`would select drop playerId=${dropId}, then submit add apid=${addId}`);
  process.exit(0);
}

if (!dropId) throw new Error('--submit needs --drop <playerId> (roster is full)');

// Drive Yahoo's OWN add/drop flow. Identity by player id only.
//
// Yahoo arms the transaction in two stages: each droppable row holds a
// `.add-drop-trigger-btn[data-check-box-value="<playerId>"]` (title "Click to
// drop this player"), and clicking it reveals an
// `input.add-drop-player-submit-btn` whose VALUE spells out the exact
// transaction, e.g. "Add Chase McLaughlin, Drop Harrison Mevis". That label is
// the confirmation: we read it back before clicking, so the click can only
// commit a transaction we have already verified in words as well as by id.
//
// Do not try to shortcut this by POSTing the form directly -- Yahoo accepts
// that POST and silently ignores it (see STATUS note at the top of this file).
const armed = runJs(`async () => {
  const txt = s => (s || '').replace(/\\s+/g, ' ').trim();
  const f = [...document.forms].find(x => /addplayer/.test(x.getAttribute('action') || ''));
  if (!f) return JSON.stringify({ ok: false, why: 'no addplayer form' });
  const apid = f.querySelector('input[name=apid]')?.value ?? null;
  if (apid !== '${addId}') return JSON.stringify({ ok: false, why: 'form apid is ' + apid + ', expected ${addId}' });

  const trig = [...document.querySelectorAll('.add-drop-trigger-btn')]
    .find(x => (x.getAttribute('data-check-box-value') || '').trim() === '${dropId}');
  if (!trig) return JSON.stringify({ ok: false, why: 'no drop trigger for ${dropId} -- not on this roster?' });
  // Belt and braces: the row we are about to act on must itself carry the id.
  const rowId = trig.closest('tr')?.querySelector('a.name[data-ys-playerid]')?.getAttribute('data-ys-playerid');
  if (rowId !== '${dropId}') return JSON.stringify({ ok: false, why: 'trigger row resolves to ' + rowId + ', expected ${dropId}' });

  trig.click();
  for (let i = 0; i < 25; i++) {
    const btn = document.querySelector('input.add-drop-player-submit-btn, .add-drop-player-submit-btn');
    if (btn) return JSON.stringify({ ok: true, apid, label: txt(btn.value || btn.innerText) });
    await new Promise(r => setTimeout(r, 200));
  }
  return JSON.stringify({ ok: false, why: 'confirm button never appeared after clicking the trigger' });
}`);

console.log(JSON.stringify(armed, null, 1));
if (!armed.ok) { console.error('\nNothing submitted.'); process.exit(1); }
if (!/add/i.test(armed.label) || !/drop/i.test(armed.label)) {
  console.error(`\nConfirm button reads "${armed.label}" -- does not look like an add/drop. Refusing to click.`);
  process.exit(1);
}
console.log(`\nYahoo confirms: "${armed.label}"`);

const done = runJs(`async () => {
  const btn = document.querySelector('input.add-drop-player-submit-btn, .add-drop-player-submit-btn');
  if (!btn) return JSON.stringify({ ok: false, why: 'confirm button vanished' });
  btn.click();
  return JSON.stringify({ ok: true });
}`);
console.log(JSON.stringify(done));
if (!done.ok) process.exit(1);
sleep(6000);

// Confirm against the roster itself, never a page banner: the transaction is
// only real if the added id is present AND the dropped id is gone.
// ("Waiver Priority: Nth" is permanent sidebar furniture, not a result.)
cd(['navigate_page', '--url', `${league}/${teamId}/team`, '--timeout', '45000'], { timeout: 90_000 });
sleep(2500);
const after = runJs(`async () => {
  const ids = [...document.querySelectorAll('a.name[data-ys-playerid]')].map(a => ({
    id: a.getAttribute('data-ys-playerid'), name: a.textContent.trim() }));
  return JSON.stringify({ url: location.href, ids });
}`);

const has = (id) => after.ids.find(r => r.id === String(id));
const added = has(addId), dropped = has(dropId);
console.log('\n--- roster after transaction ---');
console.log(`  ${added ? 'OK  ' : 'FAIL'} added apid=${addId}${added ? ` -> ${added.name}` : ' NOT on roster'}`);
console.log(`  ${!dropped ? 'OK  ' : 'FAIL'} dropped playerId=${dropId}${dropped ? ` -> STILL on roster (${dropped.name})` : ' gone'}`);
const ok = added && !dropped;
console.log(ok ? '\nTransaction confirmed on the live roster.' : '\nTransaction did NOT fully apply -- check manually.');
process.exit(ok ? 0 : 1);
