// NBA player profiles — every team's starters + key bench, built from the
// stored per-game box scores (scripts/refresh-nba-boxscores.mjs), the game-log
// history, the team tracker, the pregame odds/injury snapshots and the graded
// store, plus the stats.nba.com tracking store (scripts/refresh-nba-tracking.mjs)
// and the multi-season signals (scripts/build-nba-player-signals.mjs), the daily
// tracking snapshots (L5/L10 opportunity) and the sportsbook prop history
// (scripts/capture-odds-history.mjs → line movement).
// Logic lives in api/_lib/basketball/player-profiles.js.
//
//   data/nba-player-profiles.json         artifact (teams + per-player profiles)
//   logs/nba-player-profiles-latest.md    human-readable report (latest only)
//
// Read by no rule. Runs daily at the end of grade-outcomes-task.bat, after the
// team tracker. No network.
//
// Usage: node scripts/build-nba-player-profiles.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentSeason } from "../api/_lib/nba-stats.js";
import { buildProfiles, renderProfiles } from "../api/_lib/basketball/player-profiles.js";
import { readGraded } from "./_graded.mjs";
import { readHistory } from "../api/_lib/basketball/odds-history.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEASON = currentSeason(new Date(), "NBA");
const prevSeason = (s, k) => { const y = Number(s.slice(0, 4)) - k; return `${y}-${String((y + 1) % 100).padStart(2, "0")}`; };
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const exists = (p) => fs.existsSync(path.join(ROOT, p));

const box = readJson(`data/basketball/box/nba-${SEASON}.json`);
const gl = readJson(`data/basketball/nba-${SEASON}.json`);
const tracker = readJson("data/nba-team-tracker.json");
const pregamePath = `data/basketball/pregame/nba-${SEASON}.jsonl`;
const pregame = exists(pregamePath) ? fs.readFileSync(path.join(ROOT, pregamePath), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const past = {};
for (const k of [1, 2]) { const s = prevSeason(SEASON, k), p = `data/basketball/nba-${s}.json`; if (exists(p)) past[s] = readJson(p); }
const odds = exists("data/odds.json") ? readJson("data/odds.json") : null;
// Upcoming matchups from the PrizePicks board — disambiguates the odds feed's "LA" (Lakers and Clippers).
const matchups = new Map();
if (exists("data/prizepicks-lines.json")) {
  const etDate = (s) => new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  for (const ps of Object.values(readJson("data/prizepicks-lines.json").by_player ?? {})) for (const p of ps) {
    if ((p.league ?? "NBA") !== "NBA" || !p.start_time || !p.player_team || !p.opponent) continue;
    matchups.set(`${etDate(p.start_time)}|${p.player_team}`, p.opponent);
  }
}
const graded = readGraded({ league: "NBA" });
const trackPath = `data/basketball/tracking/nba-${SEASON}.json`;
const tracking = exists(trackPath) ? readJson(trackPath) : null;
const jsonl = (p) => (exists(p) ? fs.readFileSync(path.join(ROOT, p), "utf8").split("\n").filter(Boolean) : []);
// daily season-to-date tracking snapshots (L5 / L10 opportunity) + sportsbook prop history (line movement)
const trackingHistory = jsonl(`data/basketball/tracking/nba-${SEASON}-history.jsonl`);
const oddsHistory = readHistory(jsonl(`data/basketball/odds-history/nba-${SEASON}.jsonl`));

// Multi-season pregame signals (scripts/build-nba-player-signals.mjs, run just before this).
const signals = exists("data/nba-player-signals.json") ? readJson("data/nba-player-signals.json") : null;

const artifact = buildProfiles({ box: { games: Object.values(box.games) }, players: gl.players, past, tracker, pregame, graded, odds, tracking, trackingHistory, oddsHistory, matchups, signals });
fs.writeFileSync(path.join(ROOT, "data", "nba-player-profiles.json"), JSON.stringify(artifact));
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "logs", "nba-player-profiles-latest.md"), renderProfiles(artifact));
console.log(`nba player profiles ${SEASON}: ${Object.keys(artifact.players).length} players / ${Object.keys(artifact.teams).length} teams, box through ${artifact.through} (${artifact.games} games), ${graded.length} graded rows read, tracking ${tracking ? tracking.fetched_at : "MISSING"} (${trackingHistory.length} daily snapshots), odds history ${oddsHistory.length} quotes, signals ${signals ? signals.built_at : "MISSING"}`);
