// One command for a full manual refresh: the PrizePicks board for every league
// (one browser link, see pp-import.mjs), then DK/FD odds, then everything the
// team and player analysis reads — NBA player pool, game logs, box scores, opponent/team models,
// team defense, player tracking, graded store, player signals + profiles
// (injuries from the pregame capture, line movement from the odds history),
// splits; NFL + EPL data, models and profiles. Each step runs even if an earlier one failed.
// The run ends with an alert naming everything that did NOT update (or only partly did),
// checked against the files themselves (_refresh-checks.mjs) — also saved to
// logs/refresh-all-status.txt. Exit 1 when anything failed.
//
// Board: if data/pp-import/ has no file saved in the last 2h, opens
//   https://api.prizepicks.com/projections?per_page=10&single_stat=true
// in the default browser and waits for the saved file (Ctrl+S into
// data/pp-import/, or the Downloads folder — it is moved over).
//
// Usage: npm run refresh:all
//        npm run refresh:all -- --leagues NBA,NFL   (default NBA,NFL,EPL; WNBA is off-season)
//        npm run refresh:all -- --no-board          (skip the board import)
//        npm run refresh:all -- --no-splits         (skip the ~10 min bbref splits pull)
//        npm run refresh:all -- --no-grade          (skip grading + the graded-store export; grading
//                                                     emits outcome events to Axiom, as the daily task does)
//        npm run refresh:all -- --board-only        (only the PrizePicks board — refresh-prizepicks.cmd)
//        npm run refresh:all -- --plan              (print the steps that would run, run nothing)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkStep, alertText, fileReader } from "./_refresh-checks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMPORT_DIR = path.join(ROOT, "data/pp-import");
const DOWNLOADS = path.join(os.homedir(), "Downloads");
const BOARD_URL = "https://api.prizepicks.com/projections?per_page=10&single_stat=true";
const FRESH_MS = 2 * 60 * 60 * 1000;
const WAIT_MS = 15 * 60 * 1000;

const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const li = argv.indexOf("--leagues");
const LEAGUES = new Set((li >= 0 ? argv[li + 1] : "NBA,NFL,EPL").toUpperCase().split(","));

const NODE = `"${process.execPath}"`;
const node = (script, ...args) => [NODE, `scripts/${script}`, ...args].join(" ");

const steps = [];
const add = (name, cmd) => steps.push([name, cmd]);

// Order: board (below) → odds → team + player stats. EPL odds stay last —
// scrape-epl-odds resolves players/teams from the freshly built EPL model.
if (LEAGUES.has("NBA") || LEAGUES.has("WNBA")) {
  add("basketball odds", node("scrape-odds.mjs"));
  if (LEAGUES.has("NBA")) {
    add("NBA pregame capture", node("capture-nba-pregame.mjs"));
    add("NBA odds history", node("capture-odds-history.mjs"));
  }
}
if (LEAGUES.has("NFL")) add("NFL odds", node("scrape-nfl-odds.mjs", "--push"));

// Basketball: player pool (trades/signings) → logs → opponent model → team
// defense → box scores → team tracker → tracking → graded store → signals →
// profiles → splits.
if (LEAGUES.has("NBA")) {
  add("NBA players", node("refresh-nba-players.mjs"));
  add("NBA bbref ids (new)", node("build-bbref-ids.mjs", "--missing", "--league", "NBA"));
}
for (const L of ["NBA", "WNBA"]) {
  if (!LEAGUES.has(L)) continue;
  add(`${L} game logs`, node("refresh-basketball-gamelogs.mjs", "--league", L));
  add(`${L} opponent model`, node("build-basketball-opponent.mjs", "--league", L, "--push"));
  add(`${L} team defense`, L === "NBA" ? "npm run refresh-team-defense:guarded" : "npm run refresh-team-defense:wnba:guarded");
}
if (LEAGUES.has("NBA")) {
  add("NBA box scores", node("refresh-nba-boxscores.mjs"));
  add("NBA team tracker", node("build-nba-team-tracker.mjs"));
  // stats.nba.com tracking (touches, potential assists, rebound chances) + its
  // daily snapshot line — the profiles' L5/L10 opportunity reads the snapshots.
  add("NBA tracking", node("refresh-nba-tracking.mjs"));
}
// Graded store (prop record + market record in the profiles): grade the newest
// verdicts, then copy every verdict↔outcome pair into data/graded/ — same
// order as grade-outcomes-task.bat.
if (!flag("--no-grade") && (LEAGUES.has("NBA") || LEAGUES.has("WNBA"))) {
  for (const L of ["NBA", "WNBA"]) if (LEAGUES.has(L)) add(`${L} grade outcomes`, node("grade-outcomes.mjs", "--league", L));
  add("graded store export", node("export-graded.mjs"));
}
if (LEAGUES.has("NBA")) {
  // Profiles take injuries from the newest pregame capture and line movement
  // from the odds history (above), tracking snapshots and the graded store, so
  // they are rebuilt after all of them; signals feed the profiles. Both offline.
  add("NBA player signals", node("build-nba-player-signals.mjs"));
  add("NBA player profiles", node("build-nba-player-profiles.mjs"));
}
if ((LEAGUES.has("NBA") || LEAGUES.has("WNBA")) && !flag("--no-splits")) {
  add("bbref splits", "npm run refresh-bbref-splits:guarded");
}
if (LEAGUES.has("NFL")) {
  add("NFL data", node("refresh-nfl-data.mjs"));
  add("NFL model", node("build-nfl-model.mjs", "--push"));
  // Team tracker + player profiles from the data above (injury report incl.). Offline.
  add("NFL profiles", node("build-nfl-profiles.mjs"));
}
if (LEAGUES.has("EPL")) {
  add("EPL data", node("refresh-epl-data.mjs", "--push"));
  add("EPL model", node("build-epl-model.mjs", "--push"));
  add("EPL odds", node("scrape-epl-odds.mjs", "--push"));
  // Team tracker + player profiles from the FotMob/FPL pull above (availability incl.). Offline.
  add("EPL profiles", node("build-epl-profiles.mjs"));
}

// Chrome writes "<name>.crdownload" and renames it when done; skip partials,
// and files that vanish between readdir and stat (that rename).
const PARTIAL = /\.(crdownload|tmp|part)$/i;
function filesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith(".") || PARTIAL.test(f)) continue;
    try {
      const st = fs.statSync(path.join(dir, f));
      if (st.isFile()) out.push({ file: path.join(dir, f), mtime: st.mtimeMs });
    } catch {
      // renamed/removed mid-scan
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Newest projections file saved after `since` in data/pp-import/ or Downloads
// (Chrome names it projections.json / projections.customization / …).
function newBoardFile(since) {
  const inImport = filesIn(IMPORT_DIR).filter((x) => x.mtime >= since);
  if (inImport.length) return inImport[0].file;
  const dl = filesIn(DOWNLOADS).filter((x) => x.mtime >= since && /^projections/i.test(path.basename(x.file)));
  return dl[0]?.file ?? null;
}

// Makes `file` the only file in data/pp-import/ (stale boards there would
// otherwise be re-imported), moving it over from Downloads if needed.
function adopt(file) {
  fs.mkdirSync(IMPORT_DIR, { recursive: true });
  for (const x of filesIn(IMPORT_DIR)) if (x.file !== file) fs.unlinkSync(x.file);
  if (path.dirname(file) === IMPORT_DIR) return;
  const dest = path.join(IMPORT_DIR, "projections.json");
  fs.copyFileSync(file, dest);
  fs.unlinkSync(file);
  console.log(`  moved ${file} → ${path.relative(ROOT, dest)}`);
}

// Chrome can still be writing a 40–60 MB file when it first appears.
async function waitStable(file) {
  let last = -1;
  for (;;) {
    const size = fs.statSync(file).size;
    if (size === last && size > 0) return;
    last = size;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function getBoard() {
  const fresh = newBoardFile(Date.now() - FRESH_MS);
  if (fresh) {
    console.log(`  using ${fresh} (saved < 2h ago)`);
    adopt(fresh);
    return true;
  }
  const since = Date.now();
  console.log(`  No board saved in the last 2h. Opening:\n    ${BOARD_URL}\n  Save the page (Ctrl+S) into data/pp-import/ or Downloads — waiting up to ${WAIT_MS / 60000} min…`);
  spawnSync(`start "" "${BOARD_URL}"`, { shell: true });
  while (Date.now() - since < WAIT_MS) {
    const f = newBoardFile(since);
    if (f) {
      await waitStable(f);
      adopt(f);
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log("  no file arrived — skipping the board import (previous boards kept)");
  return false;
}

if (flag("--board-only")) steps.length = 0;

if (flag("--plan")) {
  console.log(`refresh:all plan (leagues ${[...LEAGUES].join(",")}):`);
  if (!flag("--no-board")) console.log("   0. PP board import (browser save → refresh-pp-import.mjs)");
  steps.forEach(([name, cmd], i) => console.log(`  ${String(i + 1).padStart(2)}. ${name.padEnd(22)} ${cmd.replace(NODE + " ", "node ")}`));
  process.exit(0);
}

const results = [];
const read = fileReader(ROOT);
if (!flag("--no-board")) {
  console.log("\n##### PrizePicks board (all leagues) #####");
  const startedAt = Date.now();
  let exit = 0, problem = "no board file was saved";
  let have = false;
  try {
    have = await getBoard();
  } catch (e) {
    problem = `board file error: ${e.message}`;
    console.error(`  ${problem}`);
  }
  if (have) exit = spawnSync(node("refresh-pp-import.mjs"), { stdio: "inherit", shell: true, cwd: ROOT }).status;
  for (const L of LEAGUES) {
    const r = checkStep(`${L} board`, { exit, startedAt, read });
    results.push(have ? r : { ...r, state: "failed", detail: [problem, r.detail].filter(Boolean).join("; ") });
  }
}

for (const [name, cmd] of steps) {
  console.log(`\n##### ${name} #####`);
  const t = Date.now();
  const r = spawnSync(cmd, { stdio: "inherit", shell: true, cwd: ROOT });
  results.push({ ...checkStep(name, { exit: r.status, startedAt: t, read }), secs: Math.round((Date.now() - t) / 1000) });
}

const LABEL = { ok: "ok", partial: "PARTLY UPDATED", failed: "NOT UPDATED" };
const summary = results.map((r) => `  ${r.name.padEnd(22)} ${LABEL[r.state]}${r.secs != null ? `  ${r.secs}s` : ""}`).join("\n");
const alert = alertText(results);
console.log(`\n##### summary #####\n${summary}\n\n${alert}`);
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "logs/refresh-all-status.txt"), `refresh:all finished ${new Date().toISOString()}\n${summary}\n\n${alert}\n`);
process.exit(results.some((r) => r.state === "failed") ? 1 : 0);
