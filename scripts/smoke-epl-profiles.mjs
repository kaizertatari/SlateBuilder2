// Smoke: EPL team tracker + player profiles (api/_lib/epl/profiles.js).
//   A. synthetic league — allowed-to-position, ranks, point-in-time, with/without, eplNote signs
//   B. real data (data/epl-matches.json) — shape + sanity
import fs from "node:fs";
import { buildEplProfiles, eplNote } from "../api/_lib/epl/profiles.js";

let pass = 0, fail = 0;
const assert = (name, ok, detail = "") => { if (ok) { pass++; console.log(`  PASS — ${name}`); } else { fail++; console.log(`  FAIL — ${name}${detail ? ` (${detail})` : ""}`); } };

// ── A. synthetic: 3 teams round-robin, 6 matches. Team C's defence lets FWDs shoot a lot.
const teams = { 1: { abbr: "AAA", name: "A" }, 2: { abbr: "BBB", name: "B" }, 3: { abbr: "CCC", name: "C" } };
const pairs = [[1, 2], [2, 3], [3, 1], [2, 1], [3, 2], [1, 3]];
const fixtures = [], matches = [], playerMatches = [];
pairs.forEach(([h, a], i) => {
  const id = String(100 + i), ko = new Date(Date.UTC(2026, 8, 1 + 7 * i, 15)).toISOString();
  fixtures.push({ match_id: id, kickoff_utc: ko, home: { team_id: String(h) }, away: { team_id: String(a) }, finished: true });
  const ts = (t) => ({ possession: 50, npxg: t === 1 ? 2 : 1, shots: 10, sot: 4, passes_att: 400, crosses_att: 10, tackles: 15, clearances: 20, fouls: 10, opp_half_passes: 200, own_half_passes: 150, interceptions: 8 });
  matches.push({ match_id: id, kickoff_utc: ko, home: { team_id: String(h), score: 1 }, away: { team_id: String(a), score: 0 }, team_stats: { home: ts(h), away: ts(a) } });
  for (const t of [h, a]) {
    const vsC = (t === h ? a : h) === 3;
    // striker (FWD) — shoots 5 vs C, 1 otherwise; misses match 101 for team 2
    if (!(t === 2 && id === "101")) playerMatches.push({ match_id: id, player_id: `${t}9`, name: `Striker${t}`, team_id: String(t), side: t === h ? "home" : "away", usual_position_id: 3, started: true, minutes: 90, shots: vsC ? 5 : 1, sot: vsC ? 2 : 0, tackles: 1 });
    // midfielder — 2 key passes, 4 without the striker
    const noStriker = t === 2 && id === "101";
    playerMatches.push({ match_id: id, player_id: `${t}8`, name: `Mid${t}`, team_id: String(t), side: t === h ? "home" : "away", usual_position_id: 2, started: true, minutes: 90, shots: 1, key_passes: noStriker ? 4 : 2, tackles: 2 });
    playerMatches.push({ match_id: id, player_id: `${t}1`, name: `Keeper${t}`, team_id: String(t), side: t === h ? "home" : "away", usual_position_id: 0, gk: true, started: true, minutes: 90, saves: 3 });
  }
});
fixtures.push({ match_id: "999", kickoff_utc: new Date(Date.UTC(2026, 9, 30, 15)).toISOString(), home: { team_id: "2" }, away: { team_id: "3" }, finished: false });
const registry = { teams, players: {} };
const graded = [{ odds_type: "standard", fotmob_player_id: "19", fotmob_match_id: "100", epl_stat: "shots", line: 0.5, game_start_time: fixtures[0].kickoff_utc, outcome: { actual_value: 1 } }];
const asOf = Date.UTC(2026, 9, 29);
const art = buildEplProfiles({ matches, fixtures, playerMatches, registry, graded, asOf });

console.log("[A] synthetic league");
assert("3 teams, 6 matches", Object.keys(art.teams).length === 3 && art.matches === 6);
assert("CCC allows the most FWD shots (rank 1, > league)", art.teams.CCC.allowed.FWD.shots.rank === 1 && art.teams.CCC.allowed.FWD.shots.vs_league > 0, JSON.stringify(art.teams.CCC.allowed.FWD.shots));
const compRank = (ts, get) => ts.every((t) => get(t).rank === 1 + ts.filter((u) => get(u).avg > get(t).avg).length);
assert("allowed ranks = competition ranking (ties share a rank)", compRank(Object.values(art.teams), (t) => t.allowed.FWD.shots));
assert("xGA rank: AAA's opponents' xG… AAA has highest xG", art.teams.AAA.stats.xg.rank === 1);
assert("next fixture BBB vs CCC", art.teams.BBB.next?.opp === "CCC" && art.teams.BBB.next.venue === "home");
const s1 = art.players["19"];
assert("striker profile: FWD, nailed, basis starts", s1?.pos === "FWD" && s1.role === "Nailed starter" && s1.basis === "starts ≥60 min");
assert("striker shots mean = (5+5+1+1)/4", Math.abs(s1.stats.shots.mean - 3) < 1e-9, s1.stats.shots.mean);
assert("keeper only gets GK stats", art.players["11"].stats.saves && !art.players["11"].stats.shots);
const mid2 = art.players["28"];
assert("with/without: Mid2 key passes 4 without Striker2 vs 2 with", mid2.with_without["29"]?.stats.key_passes.without === 4 && mid2.with_without["29"].stats.key_passes.with === 2, JSON.stringify(mid2.with_without["29"]));
assert("PP record counts one over", s1.pp_record.shots?.over === 1);
const early = buildEplProfiles({ matches, fixtures, playerMatches, registry, graded, asOf: Date.UTC(2026, 8, 10) });
assert("point-in-time: only matches before asOf", early.matches === 2 && !early.players["19"], `${early.matches}`);
assert("point-in-time: PP record excludes later lines", Object.keys(buildEplProfiles({ matches, fixtures, playerMatches, registry, graded, asOf: Date.UTC(2026, 8, 1) }).players).length === 0);
const nOver = eplNote(art, { playerId: "29", stat: "shots", side: "OVER", line: 1.5, opp: "CCC", venue: "home" });
const nUnder = eplNote(art, { playerId: "29", stat: "shots", side: "UNDER", line: 1.5, opp: "CCC", venue: "home" });
assert("matchup signal helps the OVER vs CCC", nOver.signals.some((s) => s.k === "matchup" && s.w > 0), nOver.text);
assert("same matchup hurts the UNDER", nUnder.signals.some((s) => s.k === "matchup" && s.w < 0), nUnder.text);
const nMid = eplNote(art, { playerId: "28", stat: "key_passes", side: "OVER", line: 2.5, opp: "CCC", out: ["29"] });
assert("teammate out: listed even with < 2 games without", nMid.signals.some((s) => s.k === "tm-out"), nMid.text);
assert("unknown player → no profile", eplNote(art, { playerId: "nope", stat: "shots", side: "OVER", line: 1 }).lean === "no profile");

// ── B. real data
console.log("\n[B] real data");
if (fs.existsSync("data/epl-matches.json")) {
  const m = JSON.parse(fs.readFileSync("data/epl-matches.json", "utf8"));
  const reg = JSON.parse(fs.readFileSync("data/epl-players.json", "utf8"));
  const real = buildEplProfiles({ matches: m.matches, fixtures: m.fixtures, playerMatches: m.player_matches, registry: reg, asOf: Date.now() });
  const tl = Object.values(real.teams);
  assert("20 teams", tl.length === 20, tl.length);
  assert("every team played ≥ 1 match and has tags array", tl.every((t) => t.mp >= 1 && Array.isArray(t.tags)));
  assert("xG ranks = competition ranking over all 20 (ties share a rank)", compRank(tl, (t) => t.stats.xg) && tl.some((t) => t.stats.xg.rank === 1));
  assert("allowed FWD shots ranks = competition ranking over all 20", compRank(tl, (t) => t.allowed.FWD.shots) && tl.some((t) => t.allowed.FWD.shots.rank === 1));
  const ps = Object.values(real.players);
  assert("≥ 250 player profiles", ps.length >= 250, ps.length);
  assert("each team has ≥ 8 core players", tl.every((t) => (t.core?.length ?? 0) >= 8), tl.filter((t) => (t.core?.length ?? 0) < 8).map((t) => t.abbr).join());
  assert("worst ≤ floor ≤ median ≤ ceiling ≤ best", ps.every((p) => Object.values(p.stats).every((s) => s.worst <= s.floor && s.floor <= s.median && s.median <= s.ceiling && s.ceiling <= s.best)));
} else console.log("  (skipped — no data/epl-matches.json)");

console.log(`\nsmoke-epl-profiles: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
