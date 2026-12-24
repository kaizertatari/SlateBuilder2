// Repair graded NBA/WNBA rows in data/graded/ that grade-outcomes matched to
// the wrong game (before 2026-12-23 it compared game_start_time.slice(0, 10)
// with ESPN's UTC gamelog day, so a PrizePicks-style local start time on a
// back-to-back was graded with the previous night's game — see
// scripts/_grade-match.mjs). Re-matches every stored row by tip-off instant
// against a fresh ESPN gamelog and replaces the outcome ONLY when a different
// game is matched. The new outcome carries a later graded_at, so a later
// export-graded run (which keeps the newer grade) never restores the stale
// Axiom outcome. Rows with no matching game are left untouched and reported.
//
// Usage:
//   node scripts/regrade-graded.mjs --dry-run         # report what would change
//   node scripts/regrade-graded.mjs                   # NBA then WNBA
//   node scripts/regrade-graded.mjs --league NBA --since 2026-10

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getLastNGames } from "../api/_lib/espn-stats.js";
import { readGraded, mergeIntoStore } from "./_graded.mjs";
import { findGameForStart, outcomeFor, gameContext } from "./_grade-match.mjs";

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const LEAGUES = arg("--league") ? [arg("--league").toUpperCase()] : ["NBA", "WNBA"];
const SINCE = arg("--since");
const DUMP = arg("--dump"); // write the corrected rows to this JSON file (review aid)

// Same season convention as grade-outcomes.mjs: NBA Jul–Dec → next year's season.
function seasonFor(gameStart, league) {
  const d = new Date(gameStart);
  const y = d.getUTCFullYear();
  if (league === "WNBA") return String(y);
  const end = d.getUTCMonth() + 1 >= 7 ? y + 1 : y;
  return `${end - 1}-${String(end % 100).padStart(2, "0")}`;
}

// Second night of a back-to-back the player sat out: ESPN's gamelog omits a
// game the player didn't play, so the old day-match fell back onto the
// previous night. NBA only: the official box scores (data/basketball/box)
// show the team played that ET date without him → void (dnp), as PrizePicks
// settles it.
const BOX_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "basketball", "box");
const boxCache = new Map();
function boxIndex(season) {
  if (boxCache.has(season)) return boxCache.get(season);
  const file = path.join(BOX_DIR, `nba-${season}.json`);
  let idx = null;
  if (fs.existsSync(file)) {
    const games = Object.values(JSON.parse(fs.readFileSync(file, "utf8")).games ?? {});
    const byTeamDate = new Map(), teamOn = new Map(); // nba_id -> [{date, team}]
    for (const g of games) {
      for (const t of [g.home, g.away]) byTeamDate.set(`${t}|${g.date}`, { game_id: g.game_id, matchup: `${t} ${t === g.home ? "vs" : "@"} ${t === g.home ? g.away : g.home}`, players: new Set(g.players.filter((p) => p.team === t && p.min > 0).map((p) => p.id)) });
      for (const p of g.players) if (p.min > 0) (teamOn.get(p.id) ?? teamOn.set(p.id, []).get(p.id)).push({ date: g.date, team: p.team });
    }
    idx = { byTeamDate, teamOn };
  }
  boxCache.set(season, idx);
  return idx;
}
const etDate = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(iso));
function boxDnp(r, season) {
  const idx = boxIndex(season); const pid = Number(r.nba_id ?? r.outcome?.nba_id);
  if (!idx || !pid) return null;
  const day = etDate(r.game_start_time);
  const seen = (idx.teamOn.get(pid) ?? []).filter((x) => x.date < day).sort((a, b) => a.date.localeCompare(b.date));
  const team = seen.at(-1)?.team; if (!team) return null;
  const g = idx.byTeamDate.get(`${team}|${day}`);
  return g && !g.players.has(pid) ? g : null;
}

const present = (x) => x != null && x !== "";
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => present(v)));

async function regradeLeague(league) {
  const rows = readGraded({ league, sinceMonth: SINCE }).filter((r) =>
    r.outcome && r.espn_id && r.game_start_time);
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.espn_id}|${seasonFor(r.game_start_time, league)}|${r.is_playoff ? 1 : 0}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  console.log(`=== regrade-graded ${league}${DRY ? " (DRY RUN)" : ""}: ${rows.length} stored rows, ${groups.size} gamelog fetches`);

  const now = new Date().toISOString();
  const fixed = [];
  let same = 0, noGame = 0, fetchErr = 0, unknownStat = 0, flips = 0, dnpVoids = 0;
  const byMonth = {};
  const samples = [];
  let done = 0;
  for (const [k, list] of groups) {
    const [espnId, season, po] = k.split("|");
    let games = [], other = null;
    try {
      games = (await getLastNGames(espnId, 100, { season, postseason: po === "1", league }))?.games ?? [];
    } catch (e) {
      fetchErr += list.length;
      console.warn(`  gamelog fetch failed espn_id=${espnId} ${season}: ${e.message}`);
      continue;
    }
    for (const r of list) {
      let entry = findGameForStart(games, r.game_start_time);
      if (!entry) {
        if (other == null) other = (await getLastNGames(espnId, 100, { season, postseason: po !== "1", league }).catch(() => null))?.games ?? [];
        entry = findGameForStart(other, r.game_start_time);
      }
      const prev = r.outcome;
      let o, ctx;
      if (entry) {
        if (String(entry.game_id) === String(prev.game_id)) { same++; continue; }
        o = outcomeFor(r, entry);
        if (!o) { unknownStat++; continue; }
        ctx = gameContext(entry);
      } else {
        const dnp = league === "NBA" ? boxDnp(r, season) : null;
        if (!dnp) { noGame++; continue; }
        if (prev.hit_or_miss === "void" && prev.nba_game_id === dnp.game_id) { same++; continue; }
        o = { hit_or_miss: "void", reason: "dnp", actual_value: null };
        ctx = { nba_game_id: dnp.game_id, matchup: dnp.matchup, minutes: 0 };
        dnpVoids++;
      }
      const outcome = compact({
        ...o,
        espn_id: r.espn_id, nba_id: r.nba_id ?? prev.nba_id, is_playoff: !!r.is_playoff,
        ...ctx,
        source: "regrade-graded",
        regraded_from: compact({ game_id: prev.game_id, matchup: prev.matchup, actual_value: prev.actual_value, hit_or_miss: prev.hit_or_miss, graded_at: prev.graded_at }),
        graded_at: now,
      });
      if (outcome.hit_or_miss !== prev.hit_or_miss) flips++;
      const m = new Date(r.game_start_time).toISOString().slice(0, 7);
      byMonth[m] = (byMonth[m] ?? 0) + 1;
      if (samples.length < 8 || (!entry && samples.length < 12)) samples.push(`  ${r.game_start_time}  ${r.player}  ${r.prop_type} ${r.line}: ${prev.matchup} ${prev.actual_value} (${prev.hit_or_miss}) → ${ctx.matchup} ${o.actual_value ?? "DNP"} (${o.hit_or_miss})`);
      fixed.push({ ...r, outcome });
    }
    if (++done % 50 === 0) console.log(`  … ${done}/${groups.size} players`);
  }
  console.log(`  correct game already: ${same}   re-matched to a different game: ${fixed.length - dnpVoids}, voided as DNP (team played, he sat): ${dnpVoids}; ${flips} change hit/miss/push/void   no game found: ${noGame}   unknown stat: ${unknownStat}   fetch errors: ${fetchErr}`);
  console.log(`  by month: ${JSON.stringify(byMonth)}`);
  for (const s of samples) console.log(s);
  if (DUMP) fs.writeFileSync(DUMP, JSON.stringify(fixed));
  if (!fixed.length) return;
  const { files } = mergeIntoStore(fixed, { dry: DRY });
  for (const f of files) console.log(`  ${f.file.padEnd(22)} ${f.replaced} regraded, ${f.total} total${DRY ? " (dry run — nothing written)" : ""}`);
}

for (const lg of LEAGUES) await regradeLeague(lg);
