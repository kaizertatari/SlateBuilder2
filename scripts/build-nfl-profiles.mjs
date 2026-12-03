// NFL team tracker + player profiles (this season) from the nflverse stores
// written by refresh-nfl-data.mjs. Logic lives in api/_lib/nfl/profiles.js.
//
//   data/nfl-profiles.json          artifact (teams + per-player profiles)
//   logs/nfl-profiles-latest.md     human-readable report (latest only)
//
// Read by no rule. Runs daily in nfl-daily-task.bat after build-nfl-model. No network.
//
// Usage: node scripts/build-nfl-profiles.mjs [--teams KC,BUF]   (--teams limits the markdown only)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildNflProfiles, renderNflProfiles } from "../api/_lib/nfl/profiles.js";
import { readGraded } from "./_graded.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };

const pg = readJson("data/nfl-player-games.json");
const games = readJson("data/nfl-games.json").games;
const model = readJson("data/nfl-model.json");
const injuries = readJson("data/nfl-injuries.json").rows;
const season = Math.max(...games.filter((g) => g.home_score != null).map((g) => g.season));
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const graded = readGraded({ league: "NFL" });

const artifact = buildNflProfiles({ rows: pg.rows, games, players: model.players, injuries, graded, season, today });
fs.writeFileSync(path.join(ROOT, "data", "nfl-profiles.json"), JSON.stringify(artifact));
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
const teams = arg("--teams")?.split(",") ?? null;
fs.writeFileSync(path.join(ROOT, "logs", "nfl-profiles-latest.md"), renderNflProfiles(artifact, { teams }));
console.log(`nfl profiles ${season}: ${Object.keys(artifact.players).length} players / ${Object.keys(artifact.teams).length} teams, through week ${artifact.through_week}, injury wk ${artifact.injury_week}, ${graded.length} graded rows read`);
