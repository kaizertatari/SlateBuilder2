// EPL team tracker + player profiles (this season) from the FotMob store written
// by refresh-epl-data.mjs. Logic lives in api/_lib/epl/profiles.js.
//
//   data/epl-team-tracker.json       teams + league averages
//   data/epl-player-profiles.json    per-player profiles
//   logs/epl-profiles-latest.md      human-readable report (latest only)
//
// Read by no rule. Runs daily in epl-daily-task.bat after refresh-epl-data. No network.
//
// Usage: node scripts/build-epl-profiles.mjs [--teams ARS,CHE]   (--teams limits the markdown only)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildEplProfiles, renderEplProfiles } from "../api/_lib/epl/profiles.js";
import { readGraded } from "./_graded.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };

const m = readJson("data/epl-matches.json");
const registry = readJson("data/epl-players.json");
const graded = readGraded({ league: "EPL" });
const art = buildEplProfiles({ matches: m.matches, fixtures: m.fixtures, playerMatches: m.player_matches, registry, graded, asOf: Date.now() });

const { players, ...tracker } = art;
fs.writeFileSync(path.join(ROOT, "data", "epl-team-tracker.json"), JSON.stringify(tracker));
fs.writeFileSync(path.join(ROOT, "data", "epl-player-profiles.json"), JSON.stringify({ built_as_of: art.built_as_of, players }));
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "logs", "epl-profiles-latest.md"), renderEplProfiles(art, { teams: arg("--teams")?.split(",") ?? null }));
console.log(`EPL profiles: ${Object.keys(art.teams).length} teams, ${Object.keys(players).length} players, ${art.matches} matches → data/epl-team-tracker.json, data/epl-player-profiles.json, logs/epl-profiles-latest.md`);
