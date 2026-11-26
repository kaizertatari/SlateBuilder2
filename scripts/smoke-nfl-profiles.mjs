// Smoke: NFL team tracker + player profiles — consistency, team-game perspective, PP line record, end-to-end build.
import { quantile, consistency, teamGame, ppLineRecord, buildNflProfiles, renderNflProfiles, STAT } from "../api/_lib/nfl/profiles.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log(`  FAIL ${msg}`); } };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// quantile / consistency
ok(near(quantile([0, 10], 0.1), 1), "p10 interpolates");
const c = consistency([10, 20, 30, 40, 50]);
ok(c.mean === 30 && c.floor === 14 && c.ceiling === 46 && c.worst === 10 && c.best === 50, `consistency ${JSON.stringify(c)}`);

// team perspective: nflverse spread_line > 0 = home favored
const g = { game_id: "g1", week: 1, home: "AAA", away: "BBB", home_score: 24, away_score: 20, spread_line: 3 };
const h = teamGame(g, "AAA"), a = teamGame(g, "BBB");
ok(h.spread === -3 && a.spread === 3, "home favored → home spread -3, away +3");
ok(h.margin === 4 && h.covered === 1 && a.covered === 0, "home won by 4 as 3-pt favorite → covered");
ok(teamGame({ ...g, home_score: 23 }, "AAA").covered === 0.5, "push on the number");

// fantasy: PPR 1 + 0.1/yd + 6/TD
ok(near(STAT.fantasy({ rec: 5, rec_yds: 60, rec_td: 1 }), 17), "fantasy 5 rec / 60 yds / 1 TD = 17");
ok(STAT.kicking_pts({ fg_made: 2, pat_made: 3 }) === 9, "kicking pts = 3·FG + PAT");

// PP line record: standard only, one line per (stat, game) = last logged before kickoff
const gr = [
  { odds_type: "standard", nfl_stat: "rec_yds", nfl_game_id: "g1", game_start_time: "2026-09-10T20:00:00Z", logged_at: "2026-09-09T12:00:00Z", line: 50.5, outcome: { actual_value: 60 } },
  { odds_type: "standard", nfl_stat: "rec_yds", nfl_game_id: "g1", game_start_time: "2026-09-10T20:00:00Z", logged_at: "2026-09-10T18:00:00Z", line: 55.5, outcome: { actual_value: 60 } },
  { odds_type: "standard", nfl_stat: "rec_yds", nfl_game_id: "g1", game_start_time: "2026-09-10T20:00:00Z", logged_at: "2026-09-10T22:00:00Z", line: 70.5, outcome: { actual_value: 60 } },
  { odds_type: "goblin", nfl_stat: "rec_yds", nfl_game_id: "g1", game_start_time: "2026-09-10T20:00:00Z", logged_at: "2026-09-10T18:00:00Z", line: 30.5, outcome: { actual_value: 60 } },
  { odds_type: "standard", nfl_stat: "rec_yds", nfl_game_id: "g2", game_start_time: "2026-09-17T20:00:00Z", logged_at: "2026-09-17T18:00:00Z", line: 40, outcome: { actual_value: 40 } },
  { odds_type: "standard", nfl_stat: "rec", nfl_game_id: "g2", game_start_time: "2026-09-17T20:00:00Z", logged_at: "2026-09-17T18:00:00Z", line: 4.5, outcome: { actual_value: 3 } },
];
const pr = ppLineRecord(gr);
ok(pr.rec_yds.n === 1 && pr.rec_yds.overs === 1 && pr.rec_yds.pushes === 1 && pr.rec_yds.last_line === 40, `rec_yds record ${JSON.stringify(pr.rec_yds)}`);
ok(pr.rec.n === 1 && pr.rec.overs === 0, "rec under");
ok(ppLineRecord([]) === null, "no rows → null");

// end-to-end: 2 teams, 4 weeks; WR2 misses weeks 3–4 → WR1 with/without
const players = { q1: { name: "QB One", pos: "QB" }, w1: { name: "WR One", pos: "WR" }, w2: { name: "WR Two", pos: "WR" }, r1: { name: "RB One", pos: "HB" }, q2: { name: "QB Two", pos: "QB" }, w3: { name: "WR Three", pos: "WR" } };
const games = [1, 2, 3, 4].map((w) => ({ game_id: `2026_0${w}`, season: 2026, game_type: "REG", week: w, gameday: `2026-09-0${w}`, gametime: "13:00", home: "AAA", away: "BBB",
  home_score: w === 4 ? 40 : 20, away_score: 17, spread_line: w % 2 ? 3 : -2, total_line: 44 }))
  .concat([{ game_id: "2026_05", season: 2026, game_type: "REG", week: 5, gameday: "2099-01-01", gametime: "13:00", home: "BBB", away: "AAA", home_score: null, away_score: null, spread_line: 1, total_line: 41 }]);
const rows = [];
for (const w of [1, 2, 3, 4]) {
  const base = { season: 2026, season_type: "REG", week: w, game_id: `2026_0${w}` };
  rows.push({ ...base, player_id: "q1", team: "AAA", opponent: "BBB", pass_att: 30, completions: 20, pass_yds: 250, off_snaps: 60, off_pct: 1 });
  rows.push({ ...base, player_id: "w1", team: "AAA", opponent: "BBB", targets: w <= 2 ? 6 : 10, rec: w <= 2 ? 4 : 7, rec_yds: w <= 2 ? 50 : 90, target_share: w <= 2 ? 0.2 : 0.6, off_snaps: 50, off_pct: 0.85 });
  if (w <= 2) rows.push({ ...base, player_id: "w2", team: "AAA", opponent: "BBB", targets: 7, rec: 5, rec_yds: 60, target_share: 0.23, off_snaps: 48, off_pct: 0.8 });
  rows.push({ ...base, player_id: "r1", team: "AAA", opponent: "BBB", rush_att: 18, rush_yds: 80, targets: 2, rec: 2, rec_yds: 10, off_snaps: 40, off_pct: 0.65 });
  rows.push({ ...base, player_id: "q2", team: "BBB", opponent: "AAA", pass_att: 35, completions: 22, pass_yds: 220, rush_att: 5, rush_yds: 30, off_snaps: 60, off_pct: 1 });
  rows.push({ ...base, player_id: "w3", team: "BBB", opponent: "AAA", targets: 8, rec: 6, rec_yds: 70, target_share: 0.25, off_snaps: 55, off_pct: 0.9 });
}
const injuries = [{ player_id: "w2", name: "WR Two", position: "WR", team: "AAA", season: 2026, week: 5, report_status: "Out" }];
const art = buildNflProfiles({ rows, games, players, injuries, season: 2026, today: "2026-09-20" });
ok(Object.keys(art.teams).length === 2 && art.through_week === 4, "2 teams through week 4");
ok(art.teams.AAA.record === "4-0" && art.teams.BBB.record === "0-4", `records ${art.teams.AAA.record}/${art.teams.BBB.record}`);
ok(art.players.r1.pos === "RB", "HB → RB");
const wr1 = art.players.w1;
const ww = wr1.with_without.find((x) => x.teammate === "WR Two");
ok(ww && ww.n_with === 2 && ww.n_without === 2 && ww.status === "Out", "WR1 with/without WR2 (Out this week)");
ok(ww.stats.targets.with === 6 && ww.stats.targets.without === 10, "targets 6 → 10 without WR2");
ok(wr1.anomalies.some((s) => s.startsWith("target share")), "target-share jump flagged");
ok(wr1.next?.opp === "BBB" && wr1.next.home === false && wr1.next.spread === 1, `next game ${JSON.stringify(wr1.next)}`);
ok(wr1.splits.blowout_win?.n === 1 && wr1.splits.close?.n === 3, "script splits: 1 blowout win, 3 close");
// BBB defense allowed to WRs: (6+7)×2 + 10×2 = 46 targets over 4 games = 11.5/g; AAA allows 8/g → BBB rank 1
const d = art.teams.BBB.defense.WR.targets;
ok(d.per_game === 11.5 && d.rank === 1, `BBB allows WR targets ${JSON.stringify(d)}`);
ok(art.teams.AAA.starters.WR[0] === "WR One", "starters by last-2 snaps");
const md = renderNflProfiles(art);
ok(md.includes("## AAA") && md.includes("WR Two (Out) out 2g"), "markdown renders teams + with/without");

console.log(`smoke-nfl-profiles: ${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
