# Operational Runbook

Operational procedures for the Slate Builder deployment: scheduled tasks,
data refreshes, the home-bridge/funnel path, and debugging recipes.
Architecture and module layout are documented separately; this file is
about *running* the system.

Background constraint that shapes most of this file: **PrizePicks 403s
Vercel/cloud egress IPs.** Every PrizePicks scrape must run from a
residential IP — either the local CLI on the operator's machine, or the
home-bridge daemon that the deployed UI forwards to.

## Scheduled tasks (Windows Task Scheduler, this machine)

| Task | Schedule | What it runs |
|---|---|---|
| `grade-outcomes-daily` | 09:00 local (re-enabled 2026-10-13; was disabled 06-21 → 10-13 and still pointed at the old `Slate Builder` checkout) | `conhost.exe --headless scripts/grade-outcomes-task.bat` → `grade-outcomes.mjs` (basketball verdicts ↔ ESPN actuals, emits outcome events), then `export-graded.mjs` (copies every graded verdict↔outcome pair, all leagues incl. EPL graded at 07:00 by `EPL Daily`, into `data/graded/<league>/<YYYY-MM>.jsonl`). Log `logs\grade.log`. Then (shadow, never affects the exit code) refreshes the NBA + WNBA game logs and rebuilds + `--push`es the basketball opponent-factor artifacts (log `logs\opp-model.log`; see "Refresh basketball game logs"), then stores last night's NBA box scores and rebuilds the team tracker, the multi-season player signals + the NBA player profiles (log `logs\nba-tracker.log`; see "NBA team tracker" and "NBA player profiles"). ⚠️ Axiom retention is 30 days and a join needs both events alive, so `data/graded/` is the durable record — commit it with snapshot refreshes. |
| `PrizePicks Refresh Lines` | 00:00 / 06:00 / 12:00 / 18:00 | PrizePicks lines scrape → `data/prizepicks-lines.json` + blob |
| `PrizePicks Refresh Odds` | 00:10 / 06:10 / 12:10 / 18:10 | `scripts/refresh-odds-task.bat` → DK+FD no-vig consensus → `data/odds.json` + blob (+10 min after lines so they stay in sync) |
| `Funnel Watchdog` | every 15 min | `scripts/funnel-watchdog-task.bat` → self-heals the Tailscale funnel zombie (see below) |
| `EPL Refresh Board` | 00:20 / 06:20 / 12:20 / 18:20 | `scripts/epl-board-task.bat` → PrizePicks EPL board (league 14) → `data/epl-pp-lines.json`; 20 min after `PrizePicks Refresh Lines` so the two browser scrapes never share the profile at once. Same PX slider exposure — refuses to write an empty board (the sweeps keep using the last good one). Runs with `--push`, so the Blob copy the deployed app reads first is updated too. Log `logs\epl-board.log` |
| `EPL Matchday Sweep` | every 30 min, 04:30–16:00 | `scripts/epl-matchday-task.bat` → `scripts/epl-matchday.mjs`: silent no-op unless an EPL fixture kicks off within 90 min; then `scrape-epl-odds --push` + `sweep-epl-board` (Axiom). No browser. Log `logs\epl-matchday.log` (only written when it acts) |
| `EPL Daily` | 07:00 | `scripts/epl-daily-task.bat` → `refresh-epl-data --push` → `build-epl-model --push` → `grade-epl-outcomes` → `export-graded --league EPL` → `epl-calibration-report` (reads `data/graded/EPL/`; each step runs regardless of the previous). Logs `logs\epl-daily.log`, latest report alone in `logs\epl-calibration-latest.txt` |
| `Refresh Bridge` | at logon (daemon) | `powershell.exe -WindowStyle Hidden -File scripts/refresh-bridge-task.ps1` → job-object-wrapped, self-restarting `scripts/refresh-bridge.mjs`. Replaced the NSSM service 2026-07-07; launcher rewritten from `.vbs` 2026-07-30 — see "Refresh-bridge daemon" |

**⛔ Automated PrizePicks scraping is OFF (2026-10-30, by the owner's decision).**
`PrizePicks Refresh Lines`, `NFL Refresh Board`, `EPL Refresh Board` and
`Refresh Bridge` are **Disabled** (`Disable-ScheduledTask`, still registered).
The board for every league now comes only from the manual import ("Manual
board import": save the projections JSON from your own browser into
`data/pp-import/`, then `npm run refresh-pp:import`). Do not re-enable these
tasks or restart the bridge without the owner's say-so. With the bridge down,
the deployed UI's REFRESH LINES button cannot refresh anything. Odds, grading,
EPL/NFL daily + sweeps keep running: none of them scrapes PrizePicks, they
read the last imported board.

**EPL tasks (registered 2026-09-19):** actions are `conhost.exe --headless
"<repo>\scripts\epl-*-task.bat"` (WorkingDirectory = repo) so the 30-minute
sweep never flashes a console window. Consequence: `LastTaskResult` is the
conhost exit (0), NOT the script's — read the logs above for real status
(the `.bat`s log `exit=` per step). Principal = current user, Interactive
(PerimeterX blocks session-0), battery conditions cleared, StartWhenAvailable,
IgnoreNew. `Register-ScheduledTask -Principal (New-ScheduledTaskPrincipal
-UserId aminu …)` failed here with "The parameter is incorrect (UserId)";
omitting `-Principal` registers the identical current-user/Interactive
principal. Remove with `Unregister-ScheduledTask -TaskName "EPL …"`.

**Migration audit (2026-07-07):** after the 06-17 move to `Slate Builder2`,
`PrizePicks Refresh Lines` and `PrizePicks Refresh Odds` still executed the
OLD `Slate Builder` checkout's `.bat`s — every scheduled run used the old
code/env and pushed to the DEAD `5smeyecbhyrcod7s` blob store while prod read
`yKBw`; masked for 3 weeks by manual refreshes and REFRESH LINES clicks. Both
re-pointed (action + WorkingDirectory) to this checkout. When migrating a
checkout, audit EVERY task's Task-To-Run (`schtasks /Query /TN <name> /V`)
AND every NSSM path (`nssm get <svc> AppDirectory/AppStdout/AppStderr`).

Common operations: inspect `schtasks /Query /TN "<name>" /V /FO LIST`,
run now `schtasks /Run /TN "<name>"`, modify `schtasks /Change`.

**Task-registration gotchas (burned 2026-06-12):** `schtasks /TR` strips
quotes around paths containing spaces — the action splits at the space in
"Slate Builder" and the task dies with 0x80070002 "file not found".
Register actions via PowerShell `New-ScheduledTaskAction -Execute <path>`
instead. Also clear the default battery conditions
(`DisallowStartIfOnBatteries = $false`, `StopIfGoingOnBatteries = $false`)
or the task silently queues on battery. All task `.bat` wrappers are
self-locating (`%~dp0..`), so a moved checkout only needs the Action path
updated.

**Audit (2026-06-13):** `PrizePicks Refresh Odds` + both grader tasks still had
the battery conditions set, so on battery the scheduled refreshes/grades silently
skipped (e.g. the odds blob sat ~20h stale; `analyze-all` then priced against no
odds → ~zero `market_fair_at_line` coverage in the verdict log). Cleared
`DisallowStartIfOnBatteries`/`StopIfGoingOnBatteries` and set
`StartWhenAvailable=$true` on `PrizePicks Refresh Odds`, `grade-outcomes-daily`,
`PrizePicks Grade Outcomes`. Also found a DUPLICATE grader: `PrizePicks Grade
Outcomes` pointed at the old `Props_Generator` checkout — **unregistered** it
(Props_Generator is retired); `grade-outcomes-daily` (this checkout) is the
sole keeper. To verify a task launches
cleanly after editing: `Start-ScheduledTask -TaskName <name>` then check
`logs\grade.log` / `Get-ScheduledTaskInfo` for `LastTaskResult 0`.

**Stale-checkout lesson (2026-06-13):** `PrizePicks Refresh Lines` once ran a
`.bat` with a HARDCODED `cd /d ...\Props_Generator`, so every scheduled run
executed the RETIRED checkout's scraper while manual REFRESH LINES (which
routes through the refresh-bridge) worked fine. The wrapper now self-locates
with `cd /d "%~dp0.."` like `refresh-odds-task.bat`. **Lesson:** a
self-locating `.bat` only helps if the task's *Task To Run* points at the
right copy — when auditing, check BOTH the bat body AND the registered
Task-To-Run path (`schtasks /Query /TN <name> /V /FO LIST`).

## Daily grader

Manual: `npm run grade-outcomes` (NBA pass, then a separate WNBA pass), or
one league: `npm run grade-outcomes:nba` / `grade-outcomes:wnba`. Options:
`--league NBA|WNBA`, `--date YYYY-MM-DD`, `--lookback N` (default 7 days),
`--dry-run`. The scheduled task runs the two leagues as separate graders.

**Game matching (fixed 2026-12-23):** a verdict is matched to the ESPN game
whose tip-off (`tip_utc`, ESPN `gameDate`) is nearest its `game_start_time`,
within 12 h (`scripts/_grade-match.mjs`). The old matcher compared
`game_start_time.slice(0, 10)` with ESPN's UTC game day, which put
PrizePicks-style local start times (`…T19:00:00.000-05:00`) a day behind:
back-to-back lines were graded with the previous night's game, and other
evening lines never graded. 588 stored NBA rows were repaired with
`node scripts/regrade-graded.mjs` (543 re-matched, 45 voided — second night
of a back-to-back the player sat; NBA uses the official box scores to confirm
the team played without him). It is idempotent: `--dry-run` reports what
would change, `--league`, `--since YYYY-MM`. A player who sits out is absent
from ESPN's gamelog, so the daily grader leaves that verdict ungraded (it
would be a void) rather than grading it.

**Axiom 50,000-row cap (2026-10-28):** Axiom returns at most 50,000 rows per
query whatever `| limit` says. The old all-league 7-day pull held 74k verdicts
(NFL sweeps log 20k+ on busy days), so NBA verdicts from 10-26 on silently
never graded and `export-graded` dropped thousands of graded rows in every
league. Every Axiom pull in the graders, `export-graded`, and the calibration
reports now goes through `queryAxiomWindowed` (`scripts/_axiom.mjs`): one
league, one day window per query, auto-split if a window still hits the cap.
Any query returning exactly 50,000 rows prints a `⚠️ … TRUNCATED` warning —
if it ever shows in `logs\grade.log`, results are incomplete.

## Refresh lines

`npm run refresh-prizepicks` (residential IP only). Writes
`data/prizepicks-lines.json` + blob. Commit the JSON snapshot with a
timestamped message. The refresh has occasionally produced an empty file
mid-slate; verify the file is non-empty before committing
(`git checkout --` to restore on failure).

**PerimeterX (since 2026-06-23):** `api.prizepicks.com` is now fronted by
PerimeterX/HUMAN bot management — plain fetch (and curl/.NET) gets HTTP 403
with a challenge body (`appId "PXZNeitfzP"`). The scrape therefore runs
through a real browser: `scripts/scrape-prizepicks-browser.mjs` drives a
Playwright persistent context (`.prizepicks-profile`, same recipe as
fetch-prizepicks-entries) that loads `app.prizepicks.com` to
earn a cleared `_px3` cookie, then in-page-`fetch`es the projections API.
`refresh-prizepicks` and the `refresh-bridge` both call it. **Headless works**
— the decisive bit is the `addInitScript` fingerprint patch (navigator.webdriver
undefined etc.); without it headless 403s. Run `node
scripts/scrape-prizepicks-browser.mjs --headed` once to (re)seed the profile if
PX ever hard-blocks the headless path. After deploying a bridge code change,
the NSSM service must be restarted (elevated) to pick it up.

**Mid-run PX recovery (2026-07-10):** the browser fetcher now self-heals when
PX re-challenges the api subdomain mid-scrape. A per-request `HTTP 0
("Failed to fetch")` / 403 no longer just sleeps and fails the league — it
reloads `app.prizepicks.com` to earn a fresh `_px3` (`ensurePxCleared`,
20s budget) and retries, so a SINGLE run recovers all leagues that clear at
all. This retired the old "just re-run the guarded refresh a few times"
recipe (that worked only because salvage merged partial runs). 429s (genuine
rate-limit, cookie fine) still take a plain cooldown, not a re-clear. If one
run now leaves a league at 0, it's a real block/outage or a poisoned profile —
not per-request flakiness — so go to the re-seed recipe below.

**Offseason league skip:** set `PP_LEAGUES=WNBA` (comma-separated, matched
case-insensitively against the league names in `scrape-prizepicks.mjs`
`LEAGUES`) to skip a dormant league without a code edit — e.g. NBA over the
summer, which otherwise burns a fetch+retry cycle for a slate with no games.
Unset = scrape all. Applies to `refresh-prizepicks`, the bridge, and the CLI.

**Warm bridge browser (2026-07-10):** `refresh-bridge.mjs` now holds ONE
`createBrowserSession()` for the daemon's lifetime instead of launching a fresh
Chrome per `/refresh`. Each click probes the warm `_px3` first and only re-clears
when it's stale, saving ~10-25s of launch+clear per click; a crashed page drops
the context so the next click relaunches clean. Bridge code changes still need a
`Stop-/Start-ScheduledTask "Refresh Bridge"` to take effect.

**Session-0 escalation (2026-07-07, later the same day):** re-seeding fixed
the interactive paths but the bridge kept 403ing — controlled test showed PX
now hard-blocks headless Chrome launched from **session 0** (the NSSM
service) even on a pristine profile, while the identical scrape from the
logged-on desktop session clears. Worse, each failed session-0 run poisons
the shared profile (see below), re-breaking the interactive paths within
minutes. Fix: the bridge moved to the interactive-session `Refresh Bridge`
scheduled task (see "Refresh-bridge daemon"). ALL PP scrapes must run in the
operator's desktop session; never host one in a service/session 0.

**Poisoned profile (2026-07-07):** PX can flag the persistent
`.prizepicks-profile` itself, after which EVERY league 403s ("PerimeterX did
not clear within budget") **even `--headed`** — the re-seed recipe above is
not enough. Diagnosis: a scrape on a FRESH profile clears in ~10s, so if
headed-on-the-existing-profile fails but the IP is fine, the profile is
flagged. Fix: delete `.prizepicks-profile` and run the `--headed` re-seed —
it recreates the profile and clears immediately; verify with a headless
`npm run refresh-prizepicks`. No bridge restart needed (the profile is
re-read at each scrape's browser launch). Symptom from the deployed button:
`Home bridge unreachable: The operation was aborted due to timeout` — the
bridge IS reachable but burns minutes on 403 retries until the Vercel-side
fetch aborts, so don't chase the funnel zombie (`?ping=1` distinguishes
them: `bridge_reachable: true` = not a funnel problem).

**Slider captcha regime (steady-state since 2026-08-02):** PX now serves a
"Let's confirm you're human" slider that needs ONE human slide per fresh
clearance, and the clearance does not survive ~12h idle — so unattended
scheduled refreshes fail gracefully (refuse-write keeps the stale snapshot)
and every operator-requested refresh may need a slide. Do NOT use `--headed`
for this: its clearance loop reloads the page every ~12s, which resets the
slider mid-drag (2026-08-01). Routine:
1. `Stop-ScheduledTask "Refresh Bridge"` (shared-profile collision).
2. Delete `.prizepicks-profile`.
3. `node scripts/px-seed-assist.mjs` — opens a headed window that NEVER
   reloads and probes the API in-page every 5s; operator slides once; the
   script exits 0 on a 200 probe (exit 1 = budget/window closed).
4. Headless `npm run refresh-prizepicks:guarded` immediately after.
5. `Start-ScheduledTask "Refresh Bridge"`; verify
   `curl 127.0.0.1:4000/health`.
NBA and WC boards may error ("Failed to fetch") even when cleared — WNBA is
the only health signal.

**Manual board import (since 2026-10-29):** when the automated browser is
hard-blocked ("Access temporarily restricted") but the operator's own browser
loads PrizePicks fine on the same IP, skip the scrape entirely:
1. Simplest (verified 2026-10-31): ONE file for every league —
   `https://api.prizepicks.com/projections?per_page=10&single_stat=true`
   (no `league_id`; ~56 MB, 33 leagues) saved into `data/pp-import/` as the
   only file there; the importer splits it by league. Or per league: open
   `https://api.prizepicks.com/projections?league_id=7&per_page=10&single_stat=true`
   (NBA; WNBA = `league_id=3`) and save the page (Ctrl+S, "JSON"/raw) into
   `data/pp-import/` (gitignored). Any filename or extension (Chrome may save it as
   `projections.customization`) — the league is read from the
   contents; if that fails, name it `pp-nba.json` / `pp-wnba.json`.
   NFL = `league_id=9`, EPL = `league_id=14` — save each into the same folder;
   every refresh script takes only its own league from it.
2. `npm run refresh-pp:import` — all boards (basketball guarded import, then
   NFL + EPL with `--push`; summary says which updated). Basketball only:
   `npm run refresh-prizepicks:import` — same parse → salvage → refuse-write
   → validator → blob push as the guarded refresh. A league with no file is
   salvaged from the previous snapshot; files >2h old get a warning.
3. Delete or overwrite the files next time so a stale board isn't re-imported.

**League thinning / salvage:** since 2026-06-12 the scraper has a salvage
guard (`salvageLeagueFromSnapshot` in `scripts/scrape-prizepicks.mjs`, smoke
`smoke:scrape-salvage`): a league whose fetch fails after retry is
backfilled from the previous snapshot (blob first), keeping only
not-yet-started games — output shows `salvaged from <ts>`. Salvage is
partial-failure only; an all-league failure still returns 0 props so the
refuse-write / forward-to-bridge guards fire. Verify per-league counts via
`node scripts/peek-lines.mjs` after a refresh; a salvaged count only
shrinks as games tip off.

## Full manual refresh (`npm run refresh:all`)

`scripts/refresh-all.mjs` runs the whole daily pipeline in one command:
1. The PrizePicks board import (one browser save).
2. Odds: DK/FD basketball odds, the NBA pregame capture, the NBA odds history,
   then NFL odds.
3. NBA players → game logs → opponent model → team defense → box scores →
   team tracker.
4. stats.nba.com tracking.
5. Grading (`grade-outcomes --league NBA`, then `export-graded`). This keeps
   the profiles' prop record and market record current.
6. NBA player signals → NBA player profiles → bbref splits.
7. NFL data, model and profiles; then EPL data, model, odds and profiles.

Each step runs even if an earlier one failed. The run ends with an alert:
`ALL UPDATED`, or `NOT UPDATED` / `PARTLY UPDATED` with each step, the reason and
how old the data still in use is (copy in `logs\refresh-all-status.txt`, exit 1 on
any failure). It checks the files, not only exit codes, so a refused board or a
blocked sportsbook shows up (`scripts/_refresh-checks.mjs`; add new steps there).

Flags:
- `--leagues NBA,NFL` (default `NBA,NFL,EPL`)
- `--no-board`
- `--no-splits`
- `--no-grade`: skip grading and the export. Grading emits outcome events to
  Axiom, as the daily `grade-outcomes-daily` task does.
- `--board-only`
- `--plan`: print the numbered steps and run nothing.

Residential IP only (board, books, stats.nba.com).

## Refresh odds

Manual: `npm run refresh-odds`. Logs: `logs/refresh-odds.log`. Runs the
DK+FD scrape and no-vig consensus the slate builder prices against.
Residential IP only (same constraint as lines).

**Same-game guard (2026-12-23):** `odds.json` is keyed by player name, so a
snapshot scraped for one slate used to price the NEXT slate's lines (e.g. 12-23
prices + spreads applied to Christmas lines). `lookupMarket` / `lookupVegas` now
take the line's game start (`startTime`; rules pass `groundTruth.game.date`,
build-slate passes the PrizePicks `start_time`) and ignore a quote whose game
starts more than 12h away. `lookupVegas` re-resolves the player's team to the
game at that time, so a posted game line is used even before its props.
Undated quotes (snapshots before this change) count only for a game starting
within 24h after `fetched_at`. FanDuel quotes now carry the event `start_time`.
Known gap: `lookupVegas` still needs a DraftKings-tagged player entry to know
the team, so game-script stays silent until DK posts that player's props.

**Pregame capture (2026-10-28):** `refresh-odds-task.bat` then runs
`scripts/capture-nba-pregame.mjs` (never affects the exit code): the ESPN NBA
injury report + Vegas spread/total per game (from `odds.json`, games with a
total ≥ 185 = NBA) appended to `data/basketball/pregame/nba-<season>.jsonl`,
skipped when unchanged since the last capture. Neither is stored historically
anywhere else — this is what future backtests of known-lineup minutes
(`dist.js` `lineupMinutes`, logged as `lineup_*`) and blowout risk read.
`--dry-run` reports without writing. Commit the file with snapshot refreshes.

## Inspect the slate snapshot

`data/prizepicks-lines.json` is ~2 MB / 70k lines; never open it whole
(it will blow an agent session's context). Use
`node scripts/peek-lines.mjs` (summary),
`node scripts/peek-lines.mjs "<player>"` (one player), or
`node scripts/peek-lines.mjs --stat "<stat>"`.

## Refresh-bridge daemon

The bridge exists because of the PrizePicks IP block: the deployed
REFRESH LINES button forwards to this daemon on the operator's
residential IP.

**Hosting changed 2026-07-07** — the NSSM Windows service was retired
because PerimeterX now hard-403s headless Chrome launched from session 0
(any Windows service), and each failed session-0 scrape poisons the shared
`.prizepicks-profile` for every other scrape. The bridge now runs as
Scheduled Task **`Refresh Bridge`**: at-logon trigger, Interactive as the
operator (same session as the other PP scrapes), `powershell.exe
-WindowStyle Hidden -File scripts/refresh-bridge-task.ps1` → wraps
`refresh-bridge-task.bat` (self-restart loop around `node
scripts/refresh-bridge.mjs`, 5s backoff, replaces NSSM `AppExit=Restart`)
in a **kill-on-close Job Object** and waits on it.

**Launcher changed 2026-07-30** — the original `wscript.exe
refresh-bridge-task.vbs` launcher fired-and-forgot, so (a) the task
instance "completed" in <1s and every logon stacked another orphaned
restart loop (three found running at once), and (b) `Stop-ScheduledTask`
had nothing to kill — Windows never terminates a task's process TREE, only
its direct process. The `.ps1` fixes both: the task instance now reads
**Running** for the daemon's lifetime (so the IgnoreNew instance policy
blocks duplicate logon launches), and stopping the task terminates the
launcher, whose closing job handle makes the kernel reap cmd + node + the
warm Chrome. The `.bat` also gained a port-4000 duplicate guard (a second
copy exits instead of crash-looping on EADDRINUSE).

- Status: `Get-ScheduledTask -TaskName "Refresh Bridge"` (State should be
  **Running** — `Ready` means the daemon is NOT up) + `curl
  http://127.0.0.1:4000/health` (`GET /health`, unauthenticated →
  `{ok:true}`).
- Restart (no elevation): `Stop-ScheduledTask -TaskName "Refresh Bridge"`
  then `Start-ScheduledTask -TaskName "Refresh Bridge"`. Since 2026-07-30
  Stop reliably kills the whole tree (verify: port 4000 free) — no manual
  orphan hunt needed.
- Logs: `logs/refresh-bridge.out.log` + `logs/refresh-bridge.err.log`
  (append-only now — NSSM's 10 MB rotation is gone; trim occasionally).
- Public route: the `HOME_REFRESH_URL` Vercel env points at the Tailscale
  Funnel hostname → `127.0.0.1:4000`.
- Caveat: the bridge only runs while the operator is logged on (Interactive
  logon type — required, because session 0 is what PX blocks).

If the deployed REFRESH LINES button returns `forwarded_to_bridge: true`
with no `total_props` field, the bridge is down or its scrape failed —
`?ping=1` first (bridge_status 200 = process up; 502 from the funnel =
process dead), then the err log.

**The bridge imports code at process start:** after pulling scraper or
bridge changes, restart the task (Stop-/Start-ScheduledTask, no elevation)
or it keeps serving the old code.

## Funnel zombie

Seen twice 2026-06-12: `tailscale funnel status` shows "Funnel on" while
the public path is dead — Vercel gets
`Home bridge unreachable: fetch failed`. Local tailnet curl of the
`.ts.net` URL still works, so it masks the failure. The zombie can be
**partial**: one external vantage got through while Vercel's egress path
stayed dead, so a passing external probe does NOT clear the funnel. The
only trustworthy check is the deployed endpoint itself:

```
POST https://slate-builder2.vercel.app/api/refresh-lines?ping=1
Authorization: Bearer $REFRESH_TOKEN
```

(`?ping=1` probes the bridge through the funnel without scraping;
`bridge_reachable: true` = healthy. Note `.env.local` is CRLF — strip
`\r` when scripting the header or auth silently breaks.)

Fix: `tailscale funnel reset` then
`tailscale funnel --bg http://127.0.0.1:4000` (no admin needed), then
allow **~3 minutes** of ingress propagation before judging — the
immediate retry after a reset still failed; the +3 min one succeeded.

## Funnel watchdog

Automates the zombie fix. Windows task **Funnel Watchdog** (every 15 min)
→ `scripts/funnel-watchdog-task.bat` → `scripts/funnel-watchdog.mjs` →
`logs/funnel-watchdog.log`. Manual: `npm run funnel-watchdog`.

Probes the deployed `?ping=1` endpoint (Vercel's own vantage — the only
one that counts, per the partial-zombie finding). On a zombie verdict it
runs the funnel reset + re-establish, waits the ~3 min propagation, and
re-probes. Auth failures, rate limits, and local-network problems log
`NO-RESET` and never churn the funnel — a reset can't fix those.

Deployment note: the `?ping=1` branch lives in `api/refresh-lines.js` and
only exists in **Production = `main`** (pushes to `Testing` create
Preview deploys only).

## Refresh NBA player pool

`npm run refresh-nba-players` (`--dry-run` to preview) rebuilds the NBA
entries in `data/players.json` from all 30 current ESPN rosters, with NBA ids
from the stats.nba.com playerindex for the current season. Existing entries
keep their key and bbref slug (matched on ESPN id); players on no roster are
dropped; WNBA entries are untouched. Then `node scripts/build-bbref-ids.mjs
--missing --league NBA` (~3.5s/player), then re-run the PrizePicks refresh so
the board's `player_key`/`nba_id` re-resolve against the new pool. Run at
season start and after the trade deadline. Until 2026-10-21 the pool was the
playoff-only set from `refresh-playoff-players.mjs`, which left ~half of a
regular-season board as `player_not_configured` SKIPs.

## Refresh bbref splits

`npm run refresh-bbref-splits` (annual; staleness triggers the
DATA-PROVENANCE GUARD and caps WNBA verdicts at A-tier). Verify the
snapshot's `season` field after refresh.

## Refresh team defense

`npm run refresh-team-defense:guarded` (NBA → `data/team-defense.json`) and
`npm run refresh-team-defense:wnba:guarded` (WNBA → `data/team-defense-wnba.json`).
Run from home (stats.nba.com / stats.wnba.com often refuse Vercel IPs). The
validator fails if any team in `api/_lib/team-ids.js` is missing or its
`team_id` disagrees, if the season label isn't the current one (so the NBA
refresh fails until opening night — expected), or if the NBA file lacks
`prior_season` (last season's table, which the refresh now also writes).

These snapshots are the fallback when the live fetch fails, and they are
bundled at build time: a refresh only reaches prod after commit + deploy.

NBA defense is a blend (`resolveDefenseTable` in `api/_lib/team-defense.js`):
this season's rating (live, else current snapshot) weighted
`gp / (gp + DEF_BLEND_K)`, the rest from last season's rating re-centred on
the current league mean; teams re-ranked on the blend. Preseason = last
season only. WNBA = this season only (no carry-over). Every basketball
verdict logs `def_source` (live | snapshot | live+prior | snapshot+prior |
prior), `def_season`, `def_as_of`, `def_games`, `def_weight` (this season's
share), `def_prior_season`.

Re-fit `DEF_BLEND_K` each preseason (suggest-only, from home):
`node scripts/fit-defense-blend.mjs --seasons 2021-22,2022-23,2023-24,2024-25,2025-26`.
It backtests rest-of-season DRtg error for every k and prints the best;
change the constant only when the gain is > ~0.03. Set to 15 on 2026-10-18
(k=15 RMSE 2.49 vs k=10 2.54, this-season-only 3.68, last-season-only 2.90).

## Refresh basketball game logs (opponent-factor model input)

`npm run refresh-basketball-gamelogs` (NBA: last two seasons + current) and
`npm run refresh-basketball-gamelogs:wnba` (WNBA: last + current). Run from
home. Writes one file per league-season to `data/basketball/` (e.g.
`nba-2025-26.json`): every player-game and team-game box score
(stats.nba.com / stats.wnba.com `leaguegamelog`), possessions per game, and
each player's listed position + group (G / W = G-F, F-G, F / B = F-C, C-F, C)
from `playerindex?Historical=1`. Finished seasons never change; seasons with
no games yet are skipped.

Nothing is written unless every season validates: player rows sum exactly to
the team box score for points, rebounds, assists, FGA, 3PA, FTA, steals and
blocks (turnovers may fall short — team turnovers aren't credited to a
player), every game has both teams, and < 1% of minutes lack a position.
An unchanged season (rows sorted, only `fetched_at` new) is not rewritten.

**Opponent-factor model (SHADOW).** `node scripts/build-basketball-opponent.mjs
--league NBA|WNBA [--push]` fits `api/_lib/basketball/opponent.js` on these
snapshots and writes `data/<league>-opp-model.json` (+ the Blob copy with
`--push`, read by `api/_lib/basketball/opp-store.js`). NBA = current season on
top of last season's fit (preseason: last season alone, weight 0); WNBA =
current season only. Both refresh + build run daily at the end of
`grade-outcomes-task.bat` (log `logs\opp-model.log`).

Every basketball verdict logs `opp_factor` (defense effect on that prop,
weighted by the player's stat mix), `opp_pace_factor`, `opp_adj_mean` (the
projection mean × both), `opp_games`, `opp_weight`, `opp_fitted_at`. **No
rule reads them** — they're there to be tested against graded lines (does
the factor predict actual − line?) after ~2 weeks of NBA games, before any
tier uses them. **Gate:** `node scripts/eval-opp-factor.mjs --league NBA`
(read-only; add `--backfill` for history logged before shadow mode) — over
rate by factor third + log loss of each graded line re-priced at
mean × factor vs as run, with a game-day bootstrap interval; ADOPT when ≥ 150
priced standard lines and the change is < 0 with its interval below 0.
**Calibrated distribution (probability pipeline step 1, SHADOW).** The same
artifact carries `dist` — per-prop NB dispersion `r` and mean correction `c`
fitted walk-forward on the last completed season (`api/_lib/basketball/dist.js`
`fitDistParams`). Every verdict with an engine mean also logs `dist_p_over` /
`dist_dir_prob` / `dist_mean`: the same mean and line priced as
NB(mean × matchup × c, r) instead of the engine's Normal(mean, one fixed σ per
stat). `eval-opp-factor.mjs` section 3 compares them on graded lines.
Pre-filtered SKIPs (≈70% of lines, never reach the engine) get the engine's
baseline mean via `projectProb` (`dist_mean_src: "baseline"` vs `"engine"`),
so the pipeline prices every line.

**Pipeline verdict (step 2, SHADOW).** `api/_lib/basketball/policy.js`
blends `dist_p_over` 50/50 in log-odds with the de-vigged market at the line
(`result.market.no_vig_prob`) and tiers it on the shared pick-policy contract
(edge over line-type break-even: A ≥ 5 pts, B ≥ 1.5; no S; goblin/demon
capped at B; no market = model-only, never tiered). Logged as `pipe_prob`
(P of the bet side), `pipe_tier`, `pipe_edge`, `pipe_break_even`,
`pipe_model_only`, `pipe_market_over`, `pipe_market_src` (`engine` = from
rule-market-edge; `lookup` = same lookup for pre-filtered lines the engine
never saw). A second variant, `market_over_nb` / `pipe_nb_prob` /
`pipe_nb_tier` / `pipe_nb_edge`, moves each book's price to the PrizePicks
line with the fitted NB (`dist.js` `nbShiftOver`) instead of odds.js's
fixed-σ normal — goblins/demons sit 2–7 points from the book line.
`node scripts/backtest-market-shift.mjs` (graded lines with a gap): NB beat
normal in every slice (all 0.7449 → 0.7191) but the market-covered graded
sample is mostly ONE night (2026-09-24), so both stay logged until graded
NBA lines decide. `eval-opp-factor.mjs` section 4: pipeline
vs engine log loss, market-weight refit, and would-be picks vs break-even.
Section 5 (NBA): early-season shrink (`shrink_*`, logged since 2026-10-28;
older lines recomputed walk-forward) — model alone, pipeline vs market
alone, shrunk would-be picks. Section 6: calibration of the bet-side
pipeline probability (reliability bands + walk-forward Platt by game day,
recalibrated would-be picks). All walk-forward history is cut at the **ET**
game date — slicing the UTC `game_start_time` leaks late games into their
own history. First read (2026-10-28, 6 NBA days): shrink fixes the model
(0.98 → 0.69) and its calibration (Platt slope 1.09 vs 0.28 as logged), but
the pipeline still only ties the market alone; picks 52.9% vs 57.7% BE.
Backtest: `node scripts/backtest-basketball-dist.mjs --league NBA [--graded]`
(NBA main-line log loss 0.6902 → 0.6852; real graded WNBA lines with the
engine's own mean 0.8236 → 0.7510).

Backtest: `node scripts/backtest-basketball-opponent.mjs
--league NBA [--grid]` (team layer: NBA mean log loss 0.66821 → 0.66579;
position layer adds nothing, off).

## NBA team tracker (this season only)

Daily at the end of `grade-outcomes-task.bat`, right after the game-log
refresh (log `logs\nba-tracker.log`); manual: `npm run refresh-nba-boxscores`
then `npm run build-nba-team-tracker`. Run from home (stats.nba.com).

1. `scripts/refresh-nba-boxscores.mjs` → `data/basketball/box/nba-<season>.json`:
   per-game `boxscoretraditionalv3` (starter = non-empty `position`; the
   starters/bench split), `boxscoremiscv3` (paint / fast-break / 2nd-chance /
   off-TO points), `boxscoreadvancedv3` (possessions, player on-court
   ORtg/DRtg, usage), `boxscorehustlev2` (contests, deflections, charges),
   `boxscoredefensivev2` (matchup FG allowed). Incremental — only finished
   game-log games not yet stored (plus games whose hustle/matchup feed was
   absent for a whole team). The store resets when the season label changes.
   Team TOV comes from the game log as `totals.tov_total` (the v3 box only
   counts player turnovers; never below the box).
2. Before a game is stored (`api/_lib/basketball/boxscores.js` `validateGame`
   + source compare): starters + bench = team, player rows = team, starter
   rows = starters block, exactly 5 starters, pts = 2·FGM + 3PM + FTM,
   OREB + DREB = REB, plus-minus = margin, paint pts = opponent's "allowed",
   240 (+25/OT) team-minutes; final score = ESPN exactly; every counted team
   stat must agree with at least ONE of ESPN's team box / the league game log
   (stat corrections lag one of them — 2026-10-25 SAC/MEM game log stale,
   ESPN ±1 attempt on 10-23 SAC 3PA / 10-24 DAL FGA). A failing game is not
   stored (retried next run) and the script exits 1.
   `--check` re-validates every stored game, writes nothing.
3. `scripts/build-nba-team-tracker.mjs` (`api/_lib/basketball/team-tracker.js`)
   → `data/nba-team-tracker.json` + `logs/nba-team-tracker-latest.txt`:
   team offense/defense (ORtg per own poss, DRtg per OPPONENT poss — the
   official definitions; four factors, shot profile, paint/FB/2nd-chance,
   deflections, contests), starters vs bench, opponent starters vs this
   defense, league-tercile playstyle tags (offense: pace, 3PA rate, paint
   share, fast-break share, AST%, OREB%, FT rate; defense: opp 3PA rate, opp
   paint share, forced TOV%, opp FT rate, DREB%, block rate), opponent-
   adjusted results vs each playstyle (game rating − (team + opp − league),
   leave-one-out), and player offense/defense leaderboards (z-score composites,
   formulas printed in the report). Then the official check: GP/W/L and every
   counting stat vs `leaguedashteamstats` Totals (±1–2 = note), OFF/DEF
   RATING + PACE within 1.0, every player's GP/PTS/REB/AST/STL/BLK/3PM/FGA vs
   `leaguedashplayerstats` (per stat ±2 = note). FAIL → exit 1, artifact still
   written with `validation`.

## NBA player profiles (this season)

Daily at the end of `grade-outcomes-task.bat`, right after the team tracker
(log `logs\nba-tracker.log`); manual: `npm run build-nba-player-profiles`.
No network — reads the stored box scores, `data/basketball/nba-<season>.json`
(+ the two prior seasons for history), `data/nba-team-tracker.json`, the
pregame snapshots (`data/basketball/pregame/`: spreads + the latest injury
report), `data/odds.json` (next-game spread) and the graded store.
`scripts/build-nba-player-profiles.mjs` (`api/_lib/basketball/player-profiles.js`)
→ `data/nba-player-profiles.json` + `logs/nba-player-profiles-latest.md`.
Read by no rule — scouting only.

Per team: starters (most starts in the last 5 team games) + key bench (top-3
bench mpg, ≥5 games, ≥12 mpg), and "usage when someone sits" (FGA / points
gained by teammates in games a rotation player missed). Per player: role +
archetype, stat line, strengths / weaknesses (percentile vs guard / wing / big
peers ≥15 mpg), consistency (avg ± SD, floor/ceiling = 10th/90th percentile
game) for pts/reb/ast/3PM/PRA/fantasy/min, blowout risk (league P(final
margin ≥ 15) by |spread| bucket × the player's close-vs-blowout minutes
ratio, shrunk to his role's league ratio with 4 games → expected minutes at
spread 0 / 6 / 12 and at the next game's spread), with/without every
rotation teammate (≥2 games each side, only games inside the teammate's
stint), foul trouble (5+ PF rate, fouled out, minutes in those games), prop
record (graded standard PrizePicks lines over/under + avg actual − line per
stat; engine picks W-L by tier), trend (L5 vs season), splits (|t| ≥ 2 —
per-minute splits on ~15 games are often chance; minutes-driven ones are
reliable), anomaly games (±1.8 SD fantasy, with likely cause) and history.

**Prop context (2026-12-24, `api/_lib/basketball/profile-context.js`):**
- Consistency now covers every stat PrizePicks posts (adds Pts+Reb, Pts+Ast,
  Reb+Ast, steals, blocks, Blk+Stl, turnovers, 3PA, FGA, FTM).
- `ladder`: share of games OVER each .5 line from his ~3rd to ~97th
  percentile game (the goblin tail; the report shows the highest line cleared
  in ≥85% / ≥75% / ≥58% of games).
- `last10`, and `role_window`: games since his latest role break. A break is
  joining the team, his starting status flipping, his own return after 3+
  missed, or one of the team's top-4 teammates by usage × minutes missing the
  last 2+ games or coming back after 3+. Fewer than 3 games → no stats (use
  season / with-without).
- `opportunity`: L5 / L10 / season minutes, FGA, 3PA, FTA and usage from the
  box scores. Touches, potential assists, rebound chances and drives come from
  differencing the daily tracking snapshots (`…/tracking/nba-<season>-history.jsonl`,
  rounded to 0.1, so ±0.1–0.2 on a 5-game window). Role-change flags (minutes,
  FGA, 3PA, usage, potential assists, rebound chances, touches, drives) need
  both a 12–25% move vs season AND z ≥ 2.5 (`OPP_Z`) vs his own earlier games,
  using his game-to-game SD. Tracking stats have no per-game values, so their
  SD is his CV on the closest box stat (AST / REB / FGA) × level, floored at
  Poisson √level. Backtest 2026-12-24 (box stats, last 5 games vs next 3): any
  5-game move persists 64% of the time; the old share-only rule 74–76% on
  22–31% of checks; z ≥ 2.5 86–88% on 2–4% of checks. On 12/23 the flags fell
  from 90+ to 19 of 150 starters. `flag_detail` holds the numbers.
- `market.record`: graded PP lines with a book price at the line
  (`market_fair_at_line` = P(bet side), converted to P(over)) by line type:
  book P(over) vs actual over rate, book's side hit rate, PP line minus book
  line, and goblins priced ≥80%.
- `market.movement`: from the odds history below.
- `availability`: currently out (games missed) or returned within 10 games
  (missed, games back, minutes since vs before, minutes-cap flag when the
  first 3 games back average 4+ fewer minutes). The reason is joined from the
  pregame injury captures, and flagged as a capture gap when none exist for
  that stretch (e.g. 12-12 → 12-16).

**Odds history (2026-12-24):** `scripts/capture-odds-history.mjs` runs after
every odds scrape (`refresh-odds-task.bat`, `refresh:all`; manual `npm run
capture-odds-history`). It appends the dated NBA player props in
`data/odds.json` that are new or moved since the last capture to
`data/basketball/odds-history/nba-<season>.jsonl`, one line per capture,
`{ t, fields: [p, s, g, l, o, b], rows }` (`api/_lib/basketball/odds-history.js`).
`odds.json` is overwritten on every scrape, so this file is the only record of
open → close line movement. Seeded 2026-12-23 with the 12-23 slate; earlier
snapshots exist only in the five git commits of `data/odds.json`. Commit it
with snapshot refreshes.

Signals (multi-season) — `scripts/build-nba-player-signals.mjs`
(`api/_lib/basketball/player-signals.js`) runs just before the profiles in
`grade-outcomes-task.bat` (~5 min, no network; manual: `npm run
build-nba-player-signals`) → `data/nba-player-signals.json` +
`logs/nba-player-signals-latest.md` (every player with a lead + a league-wide
table). Players: ≥8 g and ≥20 mpg this season, ≥60 g across this + the two
prior seasons of game logs. Each game vs his own leave-one-out season mean;
15 pregame signals (home, back-to-back, 2+ days rest, 3-in-4, opponent on a
back-to-back, 3rd+ road game, team lost last game, #1 / #2 scorer-teammate
out, 40+ min last game, 2nd half of season, carry-over from last game / last
5, opponent DRtg / pace to date) × pts/reb/ast/3PM/PRA/min. Bar = his own
shuffled max |t| (400 within-season permutations, seeded by player id):
STRONG > 99th percentile, notable > 95th, both must point the same way in
every season with ≥10 games. Chance ≈ 1% / 5% of players. The profiles show
them grouped one line per signal; teammate-out lines name that season's
top-2 scorers — check the current injury report before using them.

Schedule load (`api/_lib/basketball/arenas.js`, no new data): per team game —
rest days, back-to-back, 3rd game in 4 nights, 4th in 6, games in the last 7,
miles travelled from the previous game's arena (great-circle between home
arenas; neutral-site games count as the home team's arena), time-zone shift,
n-th straight road game. Shown for the next game (from `data/odds.json`) plus
the player's fantasy/minutes in each condition, and fed into the splits.

Tracking (`scripts/refresh-nba-tracking.mjs` →
`data/basketball/tracking/nba-<season>.json` + one compact line per day in
`nba-<season>-history.jsonl`; `npm run refresh-nba-tracking`; runs in the
daily task right before the profiles, needs stats.nba.com = home IP, ~1 min,
~40 requests). Feeds: `leaguedashptstats` (Possessions, Drives, Passing,
Rebounding, CatchShoot, PullUpShot), `leaguedashplayershotlocations` (By
Zone), `leaguedashplayerptshot` × 4 closest-defender ranges,
`teamplayeronoffdetails` × 30 teams, `leaguedashlineups` (5-man, ≥10 min
kept), `leagueseasonmatchups` (whole league, one call). Season-to-date
aggregates, not per game. Sanity gate (exit 1, previous store kept): ≥300
players with touches, on/off for 30 teams, matchups ≥300 players, lineups
≥100 players, all six zone rates. Derived in the profile: shot profile (zone
mix + FG%, catch-and-shoot vs pull-up, open-shot share) and shooting luck
(eFG vs league zone FG% × his zone mix; 3P% vs league 3P% by defender
distance × his 3PA mix; flagged at ≥5 pts with ≥80 FGA / ≥40 3PA), playmaking
volume (touches, time of possession, drives, potential assists → expected
assists at the league conversion), rebound chances (conversion, contested
share, deferrals → expected rebounds), on/off net + top lineups, primary
defenders (season and vs the next opponent's roster) and whom he guards.

## Refresh EPL data (Premier League model, this season)

`npm run refresh-epl-data` — after each matchweek (and before any EPL
analysis). Writes `data/epl-matches.json` (all fixtures + every finished
match: team stats + one row per matchday-squad player) and
`data/epl-players.json` (FotMob ↔ FPL registry joined on Opta ID, FPL
availability/news). Both sources are free plain HTTP — FotMob pages embed
their data as `__NEXT_DATA__`, FPL is its public API — so no browser or
residential-IP constraint.

- Incremental: stored matches are kept; only new ones plus anything kicked
  off in the last 2 days (`--refetch-days N`) are fetched. `--full` rebuilds.
  `--dry-run` fetches and reports without writing.
- Guards: refuses to write 0 matches or fewer than the existing snapshot; a
  page whose match id or league differs from the fixture is skipped (FotMob's
  `/matches/<pair>/…` URLs serve the pair's LATEST meeting — a cup tie for
  Forest v Leeds — so the script fetches `/match/<id>`).
- Sanity checks that held on 2026-09-18 (41 matches): player sums equal team
  totals for shots/SOT/passes/tackles/clearances/interceptions/saves/fouls,
  and season tackles/saves equal FPL's exactly (FotMob = Opta definitions).
- `npm run epl-team-report [-- --sort xga]` prints per-team style/"allowed"
  profiles (possession, xG/xGA, shots/SOT against, passes for/against,
  territory, pressing, crosses against, fouls) from the snapshot.

## Build / backtest the EPL model

After `refresh-epl-data`, run `npm run build-epl-model` → `data/epl-model.json`
(the fitted artifact pricing reads; it previews the next round's expected
team totals). `npm run backtest-epl-model` re-fits walk-forward (each round
predicted from earlier rounds only) and prints CRPS / log loss per stat vs
baselines (player raw per-90, role per-90, model without opponent or team
factors), calibration buckets, and the minutes model's P(start) Brier. Re-run
it whenever model code or `TEAM_SHRINK_FLOOR` changes; `--k-floor N` sweeps
the team-factor shrinkage floor without editing code.

Reference read (2026-09-18, rounds 2–5, 10,249 predictions): model log loss
0.5563 vs 0.5589 no-opponent, 0.5611 no-team, 0.608 role-p90, 1.084 raw
player-p90; calibration 31.3%→31.3%, 48.5%→46.5%; P(start) Brier 0.120 vs
0.131 (started last match). The model's own team xG is heavily shrunk early
in the season (Man City–Sunderland 1.70/1.36) — the market's match lines
(step 3, `teamContext`) supply the game script.

## EPL markets + PrizePicks board

Order before an EPL slate: `refresh-epl-data` → `build-epl-model` →
`scrape-epl-odds` → `refresh-epl-prizepicks` → `epl-board-report`.

- `npm run scrape-epl-odds [-- --days 8]` → `data/epl-odds.json` (~30s,
  residential IP, plain fetch). DraftKings league 40253 (every event in one
  call per subcategory: player ladders for shots 16868, SOT 16861, assists
  16863, score-or-assist 19814, tackles 18345, GK saves 18346, fouls 18348,
  fouls won 19540, anytime goalscorer 16604; moneyline 4514; total goals
  13171) + FanDuel competition 10932509 (per event × tab, next `--days`
  only: `PLAYER_TO_HAVE_N_OR_MORE_SHOTS[_ON_TARGET]`,
  `PLAYER_TO_CREATE_N_OR_MORE_SHOTS`, `GOALKEEPER_TO_MAKE_N_OR_MORE_SAVES`
  ("<Team> Goalkeeper" → that team's starting keeper), `TO_SCORE`,
  `ANYTIME_ASSIST`, `TO_SCORE_OR_ASSIST`, `WIN-DRAW-WIN`, `OVER_UNDER_xx`,
  `HOME/AWAY_TEAM_OVER/UNDER_x.5`, `TEAM_TO_HAVE_N_OR_MORE_SHOTS[_ON_TARGET]`).
  Match markets are two-sided → de-vigged → fitted to market team goal
  expectations λ (rmse ≈ 0.01 on ~29 prices/match). Player ladders are
  ONE-SIDED → raw λ̂ only (shaded; see the report's per-stat ratios).
- `npm run refresh-epl-prizepicks` → `data/epl-pp-lines.json`. PrizePicks
  league ids (from the app's own `/leagues`): **EPL = 14**, EPL1H 529, EPL2H
  530, La Liga 531, SOCCER 82. Uses the production browser scraper but its
  own snapshot (the basketball snapshot/Blob/bridge are untouched until the
  EPL engine ships). **Stop the Refresh Bridge first** (shared profile);
  same PX slider regime as the lines refresh — if PX won't clear, run the
  seed-assist routine. Refuses to write an empty board.
- `npm run epl-board-report [-- --top 25]`: every PrizePicks line vs model
  P(over | plays) (market team λ as game script), level-matched book P, and
  the per-leg break-even (2-pick power reference; goblin/demon approximate,
  over-only). Analysis only — no tiers.

## EPL in the app (verdicts, slate builder, lineups)

The UI's **EPL** tab reads its own board (`GET /api/lines?league=EPL` →
`epl-pp-lines.json`); Analyze posts `league: "EPL"` to `/api/analyze-all`,
which routes to the EPL verdict engine (`api/_lib/epl/verdict.js`, policy in
`EPL_POLICY`) instead of the basketball ground truth. Same response shape.

- **Data at runtime** (`api/_lib/epl/store.js`): model, registry, odds and
  board are Blob-first with the committed `data/epl-*.json` as floor. Run
  the refreshes with `--push` to update the deployed app without a deploy
  (`refresh-epl-data --push` → registry, `build-epl-model --push`,
  `scrape-epl-odds --push`, `refresh-epl-prizepicks --push`). The scheduled tasks pass `--push` as of 2026-09-20 — before that they refreshed only the local snapshots, so the deployed app kept serving the `data/epl-*.json` bundled at the last deploy (the model/odds/registry blobs did not exist at all until they were seeded by hand on 2026-09-20).
- **Lineups**: fetched live from FotMob per fixture (next 36h, 5-min
  cache). Before the team sheet: FotMob's predicted XI nudges P(start) and
  its injury list SKIPs the absentees. ~1h before kickoff the confirmed
  sheet lands: starters → 100% to start, bench → sub-or-DNP, not in squad →
  SKIP. **Re-run after lineups = click Analyze again** (EPL bypasses the
  browser result cache; the server caches EPL for 5 minutes).
- **Policy (priors until graded)**: book-priced stats pool model + level-
  matched ladder 50/50 in log-odds; model-only stats (passes, clearances,
  crosses, dribbles, fantasy, goals allowed) halve their log-odds toward the
  line and cap at B; goblin/demon cap at B (approximate payouts, over-only);
  unconfirmed lineup with P(start) < 70% caps at B; < 2 appearances caps at
  B; P(play) < 50% SKIPs; no S-tier. Tiers: blended P − break-even ≥ 5 pts →
  A, ≥ 1.5 pts → B (standard break-even 57.7%, 2-pick power).
- **Slate builder**: LIVE since 2026-11-07 (`SLATE_CALIBRATED_LEAGUES`,
  owner's call at 137 graded standard picks hitting 68.6% vs 57.7%
  break-even, predicted-vs-realized 0.3 pts). Every priced leg is logged
  (`logEplVerdicts`, `engine_mode: "epl-v1"`, FotMob player/match ids, no
  espn_id so the basketball grader skips them) and the slate is published
  with EV. Putting EPL back in `SLATE_PENDING_LEAGUES` restores the shadow
  shape (slate withheld, would-be `preview` without EV).

## EPL grading + calibration (shadow mode → unlock)

The loop that earns the EPL slate its way out of shadow mode:

1. **Sweep** — `npm run sweep-epl-board [-- --within-hours 3]` prices every
   upcoming line on the EPL board (both sides where allowed) and logs it to
   Axiom (`source: epl-sweep`, ~2k line-sides per matchweek). Best run within
   ~1h of kickoff so the verdicts carry the confirmed lineups; repeat runs are
   fine (the report keeps each line's LAST pre-kickoff verdict). Lines past
   kickoff are never priced (`game_started` gate). Needs a current EPL board
   (`refresh-epl-prizepicks`) and odds (`scrape-epl-odds`).
2. **Grade** — `npm run grade-epl-outcomes [-- --lookback 10] [-- --dry-run]`
   settles every logged, non-pre-filtered EPL verdict whose kickoff was ≥ 2.5h
   ago against FotMob's final player row (`/match/<id>`): DNP / not in squad →
   void, integer-line tie → push. One outcome per join key (same keys as the
   basketball grader; `league: "EPL"`). Idempotent — already-graded lines are
   skipped. Daily is enough.
3. **Report** — `npm run epl-calibration-report [-- --lookback <days>]` (reads the durable
   graded store `data/graded/EPL/`, all history by default — run
   `node scripts/export-graded.mjs --league EPL` first; it read Axiom until
   2026-11-03, whose 30-day retention dropped older matchweeks): pick hit
   rates (tier / odds type / stat / lineup state / model-only vs blend, Wilson
   intervals, vs break-even); reliability of the blended P; log loss + Brier
   of model vs market vs blend on the same lines; a ridge-regularised refit of
   `EPL_POLICY.blend` (≥ 50 book-priced lines) and `modelOnlyShrink` (≥ 50
   model-only lines) — **suggest-only**, edit `api/_lib/epl/verdict.js` after
   review and bump `EPL_POLICY.version`; and the unlock checklist: ≥ 150
   graded standard picks, hitting ≥ 57.7%, predicted-vs-realized within 3
   pts → move EPL from `SLATE_PENDING_LEAGUES` to `SLATE_CALIBRATED_LEAGUES`.

First graded read (2026-09-19): Tottenham 2–3 Aston Villa, 7 lines, 3–4 —
machinery verified, sample meaningless.

First read (2026-09-19, 2,371 lines, 2,152 priced): book ladders sit above
the model by ×1.06 (goals) … ×1.3 (shots) … ×1.45 (SOT) … ×1.54 (tackles) …
×1.72 (assists), i.e. shaded as the World Cup found, while ranking players
the same way (Spearman ρ 0.83–0.86 shots/SOT/goals/G+A; weaker for fouls
0.34, tackles/assists 0.66). The largest model "edges" sit on stats with no
book market (passes, dribbles, fantasy) — and the passes model's
multiplicative team×opponent structure over-cuts possession sides facing
another possession side (Arsenal at Brighton: ~369 team passes) — so
model-only lines must be shrunk toward the line before any tier (step 4).

## NFL model (data → model → books → PrizePicks board → app)

Order before an NFL slate: `refresh-nfl-data` → `build-nfl-model` →
`scrape-nfl-odds` → `refresh-nfl-prizepicks`. Re-run `refresh-nfl-data` +
`build-nfl-model` after Wednesday–Friday injury reports, and Analyze again
after inactives (~90 min before kickoff).

- `npm run refresh-nfl-data` → `data/nfl-{games,player-games,players,injuries}.json`
  (nflverse GitHub releases, plain HTTPS, 2025 + current season; zero stats
  dropped — read with `statOf`). Validates receptions = completions and rec
  yds = pass yds per team-game.
- `npm run build-nfl-model` → `data/nfl-model.json`: the fit plus everything
  the runtime needs — player names + roster status, each team's last
  starting QB (`qbStarters`), the upcoming schedule (closing-line fallback)
  and the two latest injury-report weeks. `backtest-nfl-model` is the judge
  for parameter changes (`--params` override).
- `npm run scrape-nfl-odds` → `data/nfl-odds.json` (DraftKings league 88808,
  Node fetch — curl is 403'd; FanDuel event tabs). Props post only a few
  days before each game. If one book is blocked the other is used alone
  (`sources` lists who answered); if both are, the old file is kept, exit 1.
- `npm run refresh-nfl-prizepicks [-- --league-id N]` → `data/nfl-pp-lines.json`
  (its own snapshot, like EPL's). NFL is **league 9** (confirmed 2026-10-14:
  4,352 props, 83% goblin/demon). The script refuses to write unless ≥80% of
  props carry NFL teams, and prints every stat type with `(UNMAPPED)` next to any
  spelling `mapNflStat` doesn't know yet — add those to `PP_TO_STAT` in
  `api/_lib/nfl/verdict.js`. Unmapped on purpose: Longest Rush/Reception/
  Completion (~550 props, need play-by-play), Sacks Taken, per-quarter/half
  and ratio props, multi-player "(Combo)". **Stop the Refresh Bridge first** (shared
  profile); same PX slider regime — seed-assist routine if PX won't clear.
- **In the app**: the **NFL** tab reads `GET /api/lines?league=NFL`;
  Analyze / build-slate route `league: "NFL"` to `api/_lib/nfl/`. Runtime
  data (`store.js`) is Blob-first with the committed `data/nfl-*.json` as
  floor (`refresh-nfl-prizepicks --push` updates the deployed board).
- **Policy (`NFL_POLICY`, priors until graded)**: the model's simulated
  draws are exponentially tilted so P(over the book line) equals the books'
  de-vigged price, then priced at the PrizePicks line (the market sets the
  level, the model the shape); that market P pools 0.7 / model 0.3 in
  log-odds. Anytime TD (one-sided) prices Rush+Rec TDs 0.5 at implied ÷
  1.12. Stats with no book price are priced and logged but never tiered.
  Gates: IR/PUP/suspended → SKIP; this week's report Out/Doubtful → SKIP;
  Questionable → cap B; Out last week with no report yet → cap B; backup QB
  passing with no book price → SKIP. Caps at B: no games this season,
  absent 2+ weeks, changed team, tilt > 1.5 sd. No S-tier.
- **Slate builder**: LIVE since 2026-11-07 (`SLATE_CALIBRATED_LEAGUES`,
  owner's call at 102 graded standard picks hitting 62.7% vs 57.7%,
  predicted-vs-realized 0.6 pts); same gate as EPL. Verdicts log as `engine_mode: "nfl-v1"` with
  `gsis_id` + `nfl_game_id` and `nfl_*` probability fields
  (`calibration-all` reads them).

### NFL grading loop (shadow mode)

- `npm run sweep-nfl-board [-- --within-hours N] [-- --dry-run]` prices
  every line on the NFL board (both sides of standard lines, OVER only on
  goblin/demon) and logs it to Axiom (`source: "nfl-sweep"`). It refuses to
  run (exit 1, nothing logged) when the odds snapshot is over 6h old, i.e. when
  the scrape before it failed; the engine also ignores quotes for another game.
  Week 15 (2026-12-19/20) was swept with Dec 2/6 odds before these guards:
  `_calib.mjs` excludes those 13 games' book-priced rows.
- Leads under forward test (`api/_lib/nfl/leads.js`, from 2026-12-25): every
  verdict logs `nfl_workload_chg` and `nfl_vacated`, and matching lines are
  tagged `nfl_lead` (`workload-under`, `teammate-out-goblin`). They change no
  pick; the running record is in the NFL calibration report. Usage comes from
  `build-nfl-model` (`players[id].use`).
- `node scripts/nfl-gameday.mjs` — quiet no-op unless a game kicks off
  within 90 min (kickoffs from the model's schedule, ET); then
  `scrape-nfl-odds --push` + a sweep of those games. The last sweep before
  kickoff is the **closing** snapshot.
- `npm run grade-nfl-outcomes [-- --lookback 10] [-- --dry-run]` settles the
  last pre-kickoff verdict per line from nflverse weekly stats (published the
  morning after). PrizePicks rules: no snap → void, integer tie → push.
  **Snap counts decide played vs DNP**, because nflverse weekly stats only list
  players who recorded a stat. On week 5, 39 priced skill players played
  without one. Without snap counts their UNDERs would void instead of hitting.
  Until a game's snap counts are out those lines wait (void
  `unverified` after 7 days). Each outcome records CLV: the book price
  of the picked side at the first vs the last pre-kickoff verdict
  (`nfl_clv`, `nfl_open/close_p_market`, `nfl_open/close_book_line`). It
  also records nflverse's closing spread/total. Fantasy Score matches
  nflverse `fantasy_points_ppr` on 6,689/6,691 rows, after accounting for
  PrizePicks scoring INT and fumbles lost at −1 instead of nflverse's −2.
  Verdicts with `source: "smoke-app"` are ignored (`smoke-app` no longer logs NFL).
- `calibration-all --league NFL` adds a closing-line-value section (mean CLV,
  share that beat the close, hit rate by CLV sign) once outcomes carry it.
- **Inactives (~90 min out) are not automated**: an inactive player is still
  priced off the Friday report, then voids at grading.

**NFL scheduled tasks (registered 2026-10-14)** via
`powershell -ExecutionPolicy Bypass -File scripts\register-nfl-tasks.ps1`
(re-run to replace, `-Remove` unregisters; same settings as the EPL tasks).
They run from this checkout, so it must stay on a branch that has the NFL
scripts (Testing since 8e4863b).

| Task | Schedule | What it runs |
|---|---|---|
| `NFL Daily` | 07:30 | `nfl-daily-task.bat` → `refresh-nfl-data` → `build-nfl-model --push` → `scrape-nfl-odds --push` → `sweep-nfl-board` (whole board = opening prices for CLV) → `grade-nfl-outcomes` → `export-graded --league NFL` → `calibration-all --league NFL` (latest in `logs\nfl-calibration-latest.txt`). Log `logs\nfl-daily.log` |
| `NFL Gameday Sweep` | every 30 min, 07:00–23:30 | `nfl-gameday-task.bat` → `nfl-gameday.mjs` (above). No browser. Log `logs\nfl-gameday.log` (only when it acts) |
| `NFL Refresh Board` | 00:40 / 06:40 / 12:40 / 18:40 | `nfl-board-task.bat` → `refresh-nfl-prizepicks --push`; 20 min after `EPL Refresh Board` (shared PrizePicks profile). Refuses to write an empty board or one without NFL teams. Log `logs\nfl-board.log` |

## Query Axiom

Telemetry lives in Axiom dataset `props_verdict` (also the
verdict-logger default), discriminated by `event_type` ∈
{`verdict`, `outcome`, `log`}. The `verdict` field stores direction; the
`tier` field stores S/A/B/SKIP — filter on `tier` for issued picks.
Helpers in `scripts/_axiom.mjs`; `AXIOM_TOKEN` from `.env.local`.

Axiom only holds 30 days. The permanent record of graded results is
`data/graded/<league>/<YYYY-MM>.jsonl` (one line per join key: the latest
verdict logged before kickoff + a nested `outcome`; rows whose only verdict
came after kickoff carry `logged_after_kickoff: true` — exclude them from
calibration). `npm run export-graded` refreshes it idempotently (only adds
rows or replaces them with a newer grade, never deletes); read it with
`readGraded()` from `scripts/_graded.mjs`.

## Cross-league calibration (all leagues, durable store)

`npm run calibration-all [-- --league NBA --since 2026-10]` — read-only,
reads `data/graded/` (so it spans past Axiom's 30 days). Same sections for
every league: coverage + exclusions (push/void/logged after kickoff), picks
vs break-even by tier / line type / direction / stat, SKIP
counterfactuals, probability sources scored against coin-flip and base-rate
baselines on identical lines (engine P, model vs market, and basketball
`confidence/100`), reliability, σ sizing (sd and mean of
(actual − mean)/σ), and the shadow-mode unlock checklist (≥150 standard
picks, hit ≥ break-even, predicted within 3 pts). Runs daily after grading;
latest copy in `logs\calibration-latest.txt`. League-specific refits stay in
their own reports (`epl-calibration-report`).

## Fit PrizePicks payouts from real entries

The projections feed carries no per-pick multiplier (`adjusted_odds` is only
a true/false flag), so goblin/demon prices are only visible on placed
entries. `npm run fetch-entries` (headed login, home machine) refreshes
`tmp/prizepicks-entries-raw.json`; `npm run fit-payouts` then fits, on Power
entries only (promos, free and Flex entries excluded), the all-standard
payout per size and the per-leg goblin/demon factors, next to the app's
`POWER_MULTIPLIER` / `LINE_TYPE_FACTOR`. Suggest-only — edit
`api/_lib/prizepicks-payouts.js` after review. 2026-05 history: 3-pick
standard 6× (app 5×), goblin 0.68/leg (app 0.76), demon 1.13/leg (app 1.6,
only 8 entries).

## Measure signal calibration

`node scripts/calibration-report.mjs --lookback 120` (read-only,
suggest-only). Joins verdicts ↔ outcomes; reports hit-rate by
tier/confidence + a SIGNAL CALIBRATION block (Stage 1–5: market & model
reliability curves, plus market_edge / model×market-agree /
vegas-blowout / rest / usage-teammate-out slices, standard-line focused).
This is the forward-measurement gate — prove or kill a slice before
trusting it or enabling the slate-builder EV blend.
`scripts/backtest-slates.mjs` reads every signal field (schema-proof
full-row pull in `scripts/_axiom.mjs`).

`node scripts/calibrate-market.mjs` (`npm run calibrate-market`) is the
slate-builder–specific rig: it tests the de-vig prob the builder actually
BETS ON (`market_fair_at_line`) against graded outcomes. Two reads: a
reliability curve + Brier (*is the prob right?* — a persistent negative gap
⇒ discount EV in `buildSlate`), and an **EDGE BY LINE Δ** block (*where is
the exploitable slice?*) — realized hit vs predicted, bucketed by
`market_line_delta` (PP line − sharp book line): by |Δ| magnitude (a gap
that grows with |Δ| ⇒ the linear line-shift slope is biased far from the
book line) and by direction-adjusted **favorable** Δ (a positive gap in the
favorable bucket ⇒ the market under-credits PP lines that lag sharp = real
edge). Leads with a COVERAGE line and is data-gated: build-slate telemetry
must accrue and settle first (today only ~2 settled rows carry the market
prob), and the favorable bucket prints "too thin to call" under n=30.

## Debug 0-analyzed players

Check in order: (1) PrizePicks scrape produced a `player_team` hint,
(2) ESPN scoreboard reachable, (3) `RETRIABLE_SKIP_REASONS` gate in
`gatherGroundTruthWithRetry`, (4) `teamAbbrHint` fallback path in
`gatherGroundTruth`. Most recurring 0-analyzed cases are transient ESPN
timeouts.

## Rate limits

`/api/analyze-all` allows 20 requests / 60s per IP. `/api/refresh-lines`
allows 6 / 60s per IP.
