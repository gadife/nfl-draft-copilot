---
name: manage-team
description: |
  In-season management for the fantasy team configured in config.json. Run
  before each week's games to check starting-lineup health (injuries, byes),
  and scan free agents for upgrades over the weakest bench players. Use when
  the user asks to check their team/roster/lineup before games, asks "is my
  team set", asks about injuries or byes for their roster, or asks to look
  for waiver-wire / free-agent pickups during the season.
allowed-tools:
  - Bash
  - Read
  - AskUserQuestion
---

# Manage team (in-season)

This project already ran its draft (see `STATUS.md`, `CLAUDE.md`). This skill
is for the 15+ weeks *after* the draft: keep the roster healthy and looking
for upgrades. It is advisory, like `advise.mjs` was on draft night — it reads
and recommends, it does not transact, unless the user has just explicitly
told you to.

## 1. Run the check

```
node weekly-check.mjs
```

This drives the logged-in Chrome tab (via `lib/cdp.mjs`, same mechanism as
`check-lineup.mjs`/`check-fa.mjs`) to:
- read the current week's starting lineup and bench, with each player's bye
  week, injury designation, and week projection
- scan the free-agent pool (offense only — K/DEF streaming isn't covered,
  say so if asked rather than guessing)
- cross-reference both against the latest `data/rankings-<date>.json` by
  Yahoo player id (never by display name — see "Player identity" in
  `CLAUDE.md`; the script reads `data-ys-playerid`/`apid` directly)
- write `reports/<date>-team-check.md` and print it

If you already ran it earlier today and just need to re-read the result
(e.g. the user is asking a follow-up), use `node weekly-check.mjs --from-cache`
to avoid re-hitting Yahoo. Re-run live (no flag) if it's a new day or the
user reports something changed (a trade, a news update).

**Data freshness:** the rankings file is from the pre-draft pipeline. If it's
more than ~2 weeks old, waiver-wire names that emerged since (a breakout
handcuff, a practice-squad call-up) won't have a VORP and will show up under
"Degraded fields" instead of being silently scored as zero. That's expected,
not a bug — mention it if it affects a recommendation. If it's gotten very
stale, suggest re-running `node scrape-board.mjs && node rank.mjs` to refresh
it (this now doubles as an in-season refresh, not just a pre-draft step).

## 2. Turn the report into a verdict, not a dump

Don't paste the raw markdown at the user. Summarize like the draft-night
deliverable did: a one-line bottom line, then only the sections that have
content —

- **Lineup health**: any starter flagged OUT/Doubtful/IR or on a bye *this*
  week, with the suggested bench replacement (already position-matched and
  proj-sorted by the script). Questionable players are a "check before
  kickoff" note, not an automatic bench.
- **Waiver upgrades**: only surface ones with a real gap (the script already
  filters to VORP delta > 5) — don't manufacture urgency over noise.

If nothing needs attention, say that plainly and briefly. A quiet week is a
valid outcome.

## 3. Never transact without an explicit go-ahead

Roster moves (add/drop, starting-lineup swaps) are real, hard-to-reverse
actions on the live league — same rule as `CLAUDE.md`'s "must ask the manager
first: anything touching the real league." Concretely:

1. Present the recommendation and the reasoning (VORP delta, injury/bye
   reason, the replacement's projection). Do not add/drop or swap a lineup
   slot on your own initiative, no matter how obvious it looks.
2. Only after the user says to proceed (e.g. "do it", "add him"), attempt it.
   For an add/drop, the target URL is `${config.league.url}/addplayer?apid=<id>`
   (the report already includes the exact URL for any suggested add, built
   from `config.json` — never hardcode the league id here or anywhere else
   that gets committed). For a lineup swap, it's the
   `<select name="<playerId>">` dropdown on the team page (same DOM the
   script reads).
3. **Known limitation, confirmed this season**: the harness's own auto-mode
   safety classifier has hard-blocked automated submission of these mutating
   actions before, even after explicit user confirmation, and retrying the
   identical call just reproduces the same block. Try once; if it's blocked,
   don't loop on it — tell the user it was blocked and hand them the direct
   URL (add/drop) or the manual steps (lineup swap) to finish it themselves,
   the same way this was resolved earlier this season. Confirm success
   afterward with a read-only re-check (`node check-lineup.mjs` or
   `node weekly-check.mjs --from-cache` won't show it — re-run live) rather
   than assuming the click worked.

## Cadence

This skill doesn't schedule itself. It's meant to be invoked once per
game-window per week — practically, Thursday morning (TNF starters),
Sunday morning (the bulk of the slate), and Monday morning (MNF) — either by
the user asking, or by the user wiring it to `/loop` or a cron job that fires
before those windows. If the user asks for it to run automatically, point
them at `/loop` rather than trying to self-schedule from inside a skill
invocation.
