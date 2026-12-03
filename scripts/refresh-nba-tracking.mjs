// NBA player tracking (season-to-date) from stats.nba.com — touches, time of
// possession, drives, potential assists, rebound chances, catch-and-shoot /
// pull-up, shot zones, closest-defender buckets, on/off, 5-man lineups and the
// full offense↔defense matchup table. Parsing lives in
// api/_lib/basketball/nba-tracking.js.
//
//   data/basketball/tracking/nba-<season>.json           latest store (overwritten)
//   data/basketball/tracking/nba-<season>-history.jsonl  one compact line per day
//                                                       (re-runs replace the day)
//
// Sanity gate before anything is written (exit 1, previous store kept):
// ≥300 players with touches, every team's on/off returned, ≥1000 matchup rows,
// ≥100 lineups, all six shot zones present. Run from home (stats.nba.com
// drops cloud IPs). Daily in grade-outcomes-task.bat before the profiles.
//
// Usage: node scripts/refresh-nba-tracking.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NBA_HEADERS } from "../api/_lib/nba-http.js";
import { currentSeason } from "../api/_lib/nba-stats.js";
import { TEAM_ID_BY_ABBR } from "../api/_lib/team-ids.js";
import { buildTrackingStore, CLOSE_DEF_RANGES, historyRow, HISTORY_FIELDS } from "../api/_lib/basketball/nba-tracking.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEASON = currentSeason(new Date(), "NBA");
const DIR = path.join(ROOT, "data", "basketball", "tracking");
const OUT = path.join(DIR, `nba-${SEASON}.json`), HIST = path.join(DIR, `nba-${SEASON}-history.jsonl`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = { Season: SEASON, SeasonType: "Regular Season", LeagueID: "00", LastNGames: "0", Month: "0", OpponentTeamID: "0", Period: "0", PaceAdjust: "N", PlusMinus: "N", Rank: "N",
  DateFrom: "", DateTo: "", GameSegment: "", Location: "", Outcome: "", SeasonSegment: "", VsConference: "", VsDivision: "" };

async function get(endpoint, params) {
  const url = `https://stats.nba.com/stats/${endpoint}?${new URLSearchParams({ ...BASE, ...params })}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: NBA_HEADERS, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      await sleep(500);
      return j;
    } catch (e) {
      if (attempt === 3) throw new Error(`${endpoint} ${JSON.stringify(params).slice(0, 80)}: ${e.message}`);
      await sleep(3000 * attempt);
    }
  }
}

async function main() {
  const pt = {};
  const PT = { possessions: "Possessions", drives: "Drives", passing: "Passing", rebounding: "Rebounding", catchshoot: "CatchShoot", pullup: "PullUpShot" };
  for (const [k, m] of Object.entries(PT)) pt[k] = await get("leaguedashptstats", { PerMode: "PerGame", PlayerOrTeam: "Player", PtMeasureType: m, TeamID: "0" });
  const shotLoc = await get("leaguedashplayershotlocations", { PerMode: "PerGame", DistanceRange: "By Zone", MeasureType: "Base", TeamID: "0", PlayerExperience: "", PlayerPosition: "", StarterBench: "", GameScope: "" });
  const closeDef = {};
  for (const [k, range] of Object.entries(CLOSE_DEF_RANGES)) closeDef[k] = await get("leaguedashplayerptshot", { PerMode: "Totals", CloseDefDistRange: range, TeamID: "0", DribbleRange: "", GeneralRange: "", ShotClockRange: "", ShotDistRange: "", TouchTimeRange: "", PORound: "0" });
  const onOff = [];
  for (const id of Object.values(TEAM_ID_BY_ABBR)) onOff.push(await get("teamplayeronoffdetails", { TeamID: String(id), MeasureType: "Advanced", PerMode: "Totals" }));
  const lineups = await get("leaguedashlineups", { GroupQuantity: "5", MeasureType: "Advanced", PerMode: "Totals", TeamID: "0", Conference: "", Division: "", GameID: "", ShotClockRange: "", PORound: "0" });
  const matchups = await get("leagueseasonmatchups", { PerMode: "Totals" });

  const store = buildTrackingStore({ season: SEASON, fetched_at: new Date().toISOString(), pt, shotLoc, closeDef, onOff, lineups, matchups });
  const ps = Object.values(store.players);
  const check = {
    touches: ps.filter((p) => p.possessions?.touches != null).length,
    onoff_teams: new Set(ps.filter((p) => p.onoff?.on).map((p) => p.team)).size,
    matchup_players: ps.filter((p) => p.defenders?.length).length,
    lineup_players: ps.filter((p) => p.lineups?.length).length,
    zones: ["ra", "paint", "mid", "lc3", "rc3", "atb3"].every((k) => store.league.zone_fg[k] != null),
  };
  const problems = [];
  if (check.touches < 300) problems.push(`only ${check.touches} players with touches`);
  if (check.onoff_teams < 30) problems.push(`on/off for ${check.onoff_teams}/30 teams`);
  if (check.matchup_players < 300) problems.push(`matchups for ${check.matchup_players} players`);
  if (check.lineup_players < 100) problems.push(`lineups for ${check.lineup_players} players`);
  if (!check.zones) problems.push("missing shot-zone league rates");
  if (problems.length) { console.error(`nba tracking ${SEASON}: NOT written — ${problems.join("; ")}`); process.exit(1); }

  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(store));
  const day = store.fetched_at.slice(0, 10);
  const prev = fs.existsSync(HIST) ? fs.readFileSync(HIST, "utf8").split("\n").filter((l) => l && !l.startsWith(`{"date":"${day}"`)) : [];
  prev.push(JSON.stringify({ date: day, fields: HISTORY_FIELDS, rows: ps.map(historyRow) }));
  fs.writeFileSync(HIST, prev.join("\n") + "\n");
  console.log(`nba tracking ${SEASON}: ${ps.length} players (${check.touches} with touches, on/off ${check.onoff_teams} teams, matchups ${check.matchup_players}, lineups ${check.lineup_players}) · league AST/potential ${store.league.ast_per_potential}, REB/chance ${store.league.reb_per_chance}`);
}

main().catch((e) => { console.error(`nba tracking: ${e.message}`); process.exit(1); });
