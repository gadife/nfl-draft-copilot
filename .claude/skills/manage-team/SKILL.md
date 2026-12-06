---
name: manage-team
description: |
  In-season management for the fantasy team configured in config.json. Run
  before each week's games to check starting-lineup health (injuries, byes),
  and scan free agents for add/drop moves judged on projected lineup points over the next three weeks. Use when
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

## 0. Close the loop on last week first

Before looking at this week, run the review for the week that just finished if
`reports/` has none for it:

```
node week-review.mjs --week <last completed week>
```

Read three numbers: our score against the league median, points left on the
bench, and the record/standing. This step was skipped from week 5 to week 10
in 2026 and three straight losses went unexamined — the weekly check kept
answering "is the lineup legal" while nobody asked "is the team good enough".
If the score is below the league median two weeks running, the problem is the
roster, not start/sit, and the answer is in "Roster shape", "Add/drop" and the
trade market, not in another lineup swap.

## 1. Run the check

```
node weekly-check.mjs
```

Run it **before the first kickoff of the week (Thursday)**, again Sunday
morning, and Tuesday/Wednesday when waivers and next week's byes are the
question. On 2026-11-19 nobody ran it before Thursday night: a 15.4-point RB
sat on the bench and a bye-week WR sat in a starting slot until Friday.

It drives the logged-in Chrome tab (run `./connect-chrome.sh` first) and reads
everything from **live Yahoo projections** — it no longer depends on
`data/rankings-<date>.json`:

- **Lineup health** — starters on a bye or OUT/IR, with the bench replacement,
  or an explicit "this slot scores zero unless you add someone".
- **Start/sit** — the best lineup still reachable. Players whose game has
  kicked off are locked and listed with their actual points; the solver works
  around them.
- **Roster shape** — usable players per position for this week and the next
  two, with SHORT/thin flags, surplus at one-slot positions (a third QB), and
  an open IR slot that an injured bench player could move into.
- **Add/drop** — any free agent paired with any droppable player, at all six
  positions (K and DEF included), ranked by the change in projected
  optimal-lineup points over `--horizon` weeks (default 3). Gate `--add-min`
  (default 3 points). Moves are sequential. A waiver claim is never counted
  for the current week; a free agent whose game has started scores 0 this week.
- **Ownership trend** — discovery list only.

`--from-cache` re-renders without touching Yahoo. `--exclude <id,id>` removes
free agents from the add search (the news veto, below).

## 2. Turn the report into a verdict, not a dump

Lead with a one-line bottom line, then only the sections with content.

- **Research every player you are about to recommend adding, before you
  recommend him.** Yahoo's projections lag the news: on 2026-11-20 the script's
  third move was a WR Yahoo still projected at 11 points a week, three days
  after reports he would miss multiple weeks. Web-search each suggested add
  (and any starter with a status tag), then re-run
  `node weekly-check.mjs --from-cache --exclude <ids>` so the next-best move
  takes the vetoed one's place. Never tell the user to "check the news".
- **Lineup health and start/sit**: give the exact swap. Questionable players
  are a recommendation plus what to do if he is downgraded — and remember the
  deadline is the *replacement's* kickoff, not the starter's.
- **Roster shape**: read it a week ahead. A "thin" or "SHORT" flag for next
  week is this week's waiver priority. Surplus at QB/TE is a trade chip first
  and a drop second.
- **Add/drop**: the number is lineup points over the horizon, so it already
  prices byes and holes. "Keep value" above ~+15 means the player is worth
  more than anything free at his position — shop him before dropping him.
  State FA (first come) versus waiver claim (rolling priority, clears on its
  date) for every add.
- **When nothing clears the gate, say what that means.** If the team is also
  scoring below the league median, the wire cannot fix it and the honest
  recommendation is a trade. Check `${config.league.url}/settings` for the
  trade end date and say how many days are left.
- **Standings context**: give the record, the gap to the last playoff seed,
  and the weeks remaining. A team two games out needs variance and upside; a
  team holding a seed needs floor.
- **Cross-check "nothing to do".** It is only a finding if the scan had
  coverage — the report prints how many free agents were evaluated per
  position.

`node optimize-lineup.mjs --week N` still prints the full projection table;
its K/DEF streaming is now also covered by the add/drop section above.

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
3. **`check-lineup.mjs` hardcodes `?&week=1`** — it reports the *week 1*
   lineup, which is frozen history, not the current week. It is not a valid
   way to confirm a lineup change. Use `node optimize-lineup.mjs --week N
   --stream '' --dry-run` (one page load, no writes) or re-run
   `weekly-check.mjs` live instead.
4. **Add/drop cannot be automated** (verified 2026-09-23): Yahoo's add/drop
   confirm is a text-less JS trigger and a direct form POST carrying
   stage/crumb/apid is accepted but never processed. `roster-move.mjs
   --add/--drop` is a safe no-op, not a working path — hand the user the
   `addplayer?apid=<id>` URL and let them click it. Always confirm afterward
   by checking whether the added id is present AND the dropped id is gone,
   never by reading a page banner ("Waiver Priority: 4th" is permanent sidebar
   furniture, not a transaction result).
5. **Known limitation, confirmed this season**: the harness's own auto-mode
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

Three touches a week, every week: **Tuesday/Wednesday** (review last week,
waivers, next week's byes), **Thursday before kickoff** (lineup), **Sunday
morning** (inactives). This skill does not schedule itself — if the user wants
it to fire unprompted, set it up with `/loop` or a scheduled task rather than
relying on someone remembering.
