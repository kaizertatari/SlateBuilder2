// Append the NBA player props in data/odds.json that are new or moved since the
// last capture to data/basketball/odds-history/nba-<season>.jsonl (format and
// helpers: api/_lib/basketball/odds-history.js). odds.json itself is overwritten
// on every scrape, so this is the only record of line movement (open → close).
//
// Runs after every odds scrape (scripts/refresh-odds-task.bat, refresh:all).
// No network. Skips when odds.json was already captured (same fetched_at).
//
// Usage: node scripts/capture-odds-history.mjs [--dry-run]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentSeason } from "../api/_lib/nba-stats.js";
import { ODDS_HISTORY_FIELDS, readHistory, latestByKey, diffSnapshot } from "../api/_lib/basketball/odds-history.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRY = process.argv.includes("--dry-run");

const odds = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "odds.json"), "utf8"));
const dir = path.join(ROOT, "data", "basketball", "odds-history");
const file = path.join(dir, `nba-${currentSeason(new Date(), "NBA")}.jsonl`);
const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
const lastT = lines.length ? JSON.parse(lines.at(-1)).t : null;

if (lastT && lastT === odds.fetched_at) {
  console.log(`capture-odds-history: odds ${odds.fetched_at} already captured — not written`);
} else {
  const rows = diffSnapshot(latestByKey(readHistory(lines)), odds, { league: "NBA" });
  const games = new Set(rows.map((r) => r[2])).size;
  if (!rows.length) console.log(`capture-odds-history: no new or moved NBA props in odds ${odds.fetched_at} — not written`);
  else if (DRY) console.log(`capture-odds-history (DRY RUN): would append ${rows.length} props across ${games} games → ${path.relative(ROOT, file)}`);
  else {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ t: odds.fetched_at, fields: ODDS_HISTORY_FIELDS, rows }) + "\n");
    console.log(`capture-odds-history: ${rows.length} new/moved NBA props across ${games} games (odds ${odds.fetched_at}) → ${path.relative(ROOT, file)}`);
  }
}
