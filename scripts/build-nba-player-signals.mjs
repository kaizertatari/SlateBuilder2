// NBA player signals — per-player search for pregame-knowable effects over
// every stored season of game logs (this season + up to 2 prior). Logic lives
// in api/_lib/basketball/player-signals.js.
//
//   data/nba-player-signals.json         { built_at, seasons, players: { id: { name, team, games, per_season, thresholds, findings } }, league }
//   logs/nba-player-signals-latest.md    human-readable report (latest only)
//
// Players: ≥8 games and ≥20 mpg this season, ≥60 games across the stored
// seasons. The player profiles (build-nba-player-profiles.mjs) attach each
// player's findings. Read by no rule. Runs daily in grade-outcomes-task.bat
// before the profiles. No network. ~3 min.
//
// Usage: node scripts/build-nba-player-signals.mjs [--perms 400]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentSeason } from "../api/_lib/nba-stats.js";
import { seasonContext, playerGames, searchPlayer, allTests, leagueSummary, seedOf, describeFinding, groupFindings } from "../api/_lib/basketball/player-signals.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEASON = currentSeason(new Date(), "NBA");
const prevSeason = (s, k) => { const y = Number(s.slice(0, 4)) - k; return `${y}-${String((y + 1) % 100).padStart(2, "0")}`; };
const argv = process.argv.slice(2);
const PERMS = Number(argv[argv.indexOf("--perms") + 1]) || 400;
const MIN_CUR_G = 8, MIN_CUR_MPG = 20, MIN_TOTAL_G = 60;

const seasons = [];
for (const k of [2, 1, 0]) {
  const s = prevSeason(SEASON, k), p = path.join(ROOT, "data", "basketball", `nba-${s}.json`);
  if (fs.existsSync(p)) seasons.push({ season: s, ctx: seasonContext(JSON.parse(fs.readFileSync(p, "utf8"))) });
}
const cur = seasons.find((s) => s.season === SEASON);
if (!cur) { console.error(`build-nba-player-signals: no game log for ${SEASON}`); process.exit(1); }

const t0 = Date.now(), players = {}, tests = [];
for (const [pid, rs] of Object.entries(cur.ctx.rowsBy)) {
  const mpg = rs.reduce((a, r) => a + r.min, 0) / rs.length;
  if (rs.length < MIN_CUR_G || mpg < MIN_CUR_MPG) continue;
  const rows = playerGames(pid, seasons);
  if (rows.length < MIN_TOTAL_G) continue;
  const res = searchPlayer(rows, { perms: PERMS, seed: seedOf(pid) });
  const cnt = {}; for (const r of rs) cnt[r.team] = (cnt[r.team] ?? 0) + 1;
  players[pid] = { name: cur.ctx.gl.players[pid]?.name ?? pid, team: Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0], ...res };
  tests.push(allTests(rows));
}
const league = leagueSummary(tests);
const artifact = { built_at: new Date().toISOString(), seasons: seasons.map((s) => s.season), perms: PERMS, players, league };
fs.writeFileSync(path.join(ROOT, "data", "nba-player-signals.json"), JSON.stringify(artifact));

const list = Object.values(players);
const nStrong = list.filter((p) => p.findings.some((f) => f.level === "strong")).length, nAny = list.filter((p) => p.findings.length).length;
const L = ["# NBA player signals", "",
  `Built ${artifact.built_at} · seasons ${artifact.seasons.join(", ")} · ${list.length} players (≥${MIN_CUR_G} g and ≥${MIN_CUR_MPG} mpg this season, ≥${MIN_TOTAL_G} g total) · ${PERMS} shuffles per player.`,
  "Each game is compared with the player's own season average. STRONG = beats his shuffled 99th-percentile max |t| and points the same way in every season with ≥10 games; notable = same at the 95th. Chance alone: ~1% / ~5% of players.",
  `Players with a strong lead: ${nStrong} (chance ≈ ${Math.round(list.length * 0.01)}); with any lead: ${nAny} (chance ≈ ${Math.round(list.length * 0.05)}).`, "",
  "## League-wide (all players pooled)", "", "| signal | stat | Z | players + | mean effect |", "|---|---|---|---|---|",
  ...league.slice(0, 20).map((r) => `| ${r.label} | ${r.stat} | ${r.z} | ${Math.round(r.share_positive * 100)}% | ${r.mean_effect} |`), "",
  "## Players", ""];
for (const p of list.filter((x) => x.findings.length).sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name))) {
  L.push(`### ${p.name} (${p.team}) — ${p.games} games (${Object.entries(p.per_season).map(([s, n]) => `${s} ${n}`).join(", ")})`, "", ...groupFindings(p.findings).map((g) => `- ${describeFinding(g)}`), "");
}
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "logs", "nba-player-signals-latest.md"), L.join("\n"));
console.log(`nba player signals ${artifact.seasons.join("+")}: ${list.length} players, ${nStrong} with a strong lead, ${nAny} with any, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
