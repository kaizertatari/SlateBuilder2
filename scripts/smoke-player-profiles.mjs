// Smoke: NBA player profiles — consistency, blowout model, foul trouble, with/without, prop record, end-to-end build.
import { resolveTeam, quantile, consistency, fitBlowoutCurve, pBlowout, blowoutRisk, foulTrouble, withWithout, roleChange, propRecord, buildProfiles, renderProfiles, BLOWOUT_MARGIN }
  from "../api/_lib/basketball/player-profiles.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log(`  FAIL ${msg}`); } };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// odds-feed team codes ("LA" = both LA teams)
const gLA = [{ date: "2026-11-01", teams: { LAC: {}, HOU: {} } }];
ok(resolveTeam("PHO", "LA", "2026-11-01") === "PHX" && resolveTeam("NY", "GS", "x") === "NYK", "short codes mapped");
ok(resolveTeam("LA", "HOU", "2026-11-01", { games: gLA }) === "LAC", "LA resolved from the box score");
ok(resolveTeam("LA", "HOU", "2026-11-23", { matchups: new Map([["2026-11-23|HOU", "LAC"]]) }) === "LAC", "LA resolved from upcoming matchups");
ok(resolveTeam("LA", "HOU", "2026-11-24") === null, "unresolvable LA → null");

// quantile / consistency
ok(near(quantile([1, 2, 3, 4, 5], 0.5), 3), "median of 1..5 = 3");
ok(near(quantile([0, 10], 0.1), 1), "p10 interpolates");
const c = consistency([10, 20, 30, 40, 50]);
ok(c.mean === 30 && c.floor === 14 && c.ceiling === 46 && c.sd === 15.8, `consistency ${JSON.stringify(c)}`);

// blowout curve: monotone, shrunk, bucketed by |spread|
const games = [...Array(20)].map((_, i) => ({ spread: 1, margin: i < 4 ? 20 : 3 })).concat([...Array(20)].map((_, i) => ({ spread: -13, margin: i < 14 ? -18 : 2 })));
const curve = fitBlowoutCurve(games);
ok(curve.buckets.every((b, i) => i === 0 || b.p_blowout >= curve.buckets[i - 1].p_blowout), "curve non-decreasing");
ok(pBlowout(curve, -13) > pBlowout(curve, 1), "big spread → higher blowout chance");
ok(pBlowout(curve, 1) > 0.2 && pBlowout(curve, 1) < 0.3, `small-spread bucket shrunk toward overall (${pBlowout(curve, 1)})`);

// blowout risk: shrinkage toward the league ratio with few blowout games
const rows = [...Array(10)].map((_, i) => ({ min: 36, margin: 4 })).concat([{ min: 24, margin: 25 }]);
const br = blowoutRisk(rows, curve, 0.9, -13);
ok(br.min_close === 36 && br.min_blowout_raw === 24, "close / blowout minutes");
ok(br.ratio > 24 / 36 && br.ratio < 0.9, `ratio shrunk between raw and league (${br.ratio})`);
ok(br.tonight.exp_min < br.exp_min["0"], "bigger spread → fewer expected minutes for a starter");

// foul trouble
const ft = foulTrouble([{ pf: 5, min: 20 }, { pf: 6, min: 18 }, { pf: 2, min: 34 }, { pf: 1, min: 32 }]);
ok(ft.trouble_games === 2 && ft.fouled_out === 1 && ft.rate === 0.5 && ft.min_in_trouble === 19 && ft.min_otherwise === 33, `foul trouble ${JSON.stringify(ft)}`);

// with / without — teammate window respected, needs ≥2 games each side
const pr = (d, gid, pts, min = 30) => ({ date: d, game_id: gid, min, pts, reb: 5, ast: 3, fg3m: 1, fga: 10, fant: pts + 9, usg: 0.2 });
const prow = [pr("2026-10-01", "g1", 10), pr("2026-10-02", "g2", 12), pr("2026-10-03", "g3", 20), pr("2026-10-04", "g4", 22), pr("2026-10-05", "g5", 30)];
const mateGames = new Set(["g1", "g2"]); // mate played g1, g2; missed g3, g4 (in window); g5 outside window
const ww = withWithout(prow, [{ id: 7, name: "Mate", window: ["2026-10-01", "2026-10-04"] }], (gid) => mateGames.has(gid));
ok(ww.length === 1 && ww[0].n_without === 2 && ww[0].n_with === 2 && ww[0].stats.pts.without === 21 && ww[0].stats.pts.with === 11, `with/without ${JSON.stringify(ww[0])}`);
ok(withWithout(prow, [{ id: 7, name: "Mate", window: ["2026-10-01", "2026-10-03"] }], (gid) => mateGames.has(gid)).length === 0, "1 game without → no entry");

// prop record — dedupe both directions of one line, engine record per pick
const g = (prop, dir, line, actual, verdict, tier, res, odds = "standard") => ({ league: "NBA", nba_id: 1, prop_type: `${prop} ${dir}`, direction: dir, line, odds_type: odds, game_start_time: "2026-11-01T19:00:00-04:00", verdict, tier, outcome: { actual_value: actual, hit_or_miss: res } });
const rec = propRecord([g("Points", "OVER", 20.5, 25, "OVER", "A", "hit"), g("Points", "UNDER", 20.5, 25, "SKIP", "SKIP", "miss"), g("Rebounds", "UNDER", 8.5, 6, "UNDER", "B", "hit"), g("Assists", "OVER", 3.5, 2, "OVER", "S", "miss", "goblin")]);
ok(rec.std_lines === 2 && rec.games === 1 && rec.over === 1 && rec.under === 1, `std lines deduped ${JSON.stringify(rec)}`);
ok(rec.engine.hit === 2 && rec.engine.miss === 1 && rec.engine.standard.hit === 2 && rec.engine.tiers.S.miss === 1, "engine record by tier / standard");
ok(rec.by_stat.Points.diff === 4.5, "avg actual − line");

// end-to-end on a synthetic two-team season
const mk = (team, opp, home, date, gid, starters, pts) => starters.map((id, i) => ({ id, name: `${team}${i}`, team, opp, starter: i < 5, pos: i < 5 ? "G" : "", min: i < 5 ? 32 : 16,
  pts: pts + i, reb: 5, oreb: 1, dreb: 4, ast: 3, stl: 1, blk: 0, tov: 2, pf: i === 0 && gid === "g3" ? 5 : 2, fgm: 5, fga: 10, fg3m: 1, fg3a: 3, ftm: 2, fta: 2, pm: 0,
  adv: { usg: 0.2, ast_pct: 0.15, oreb_pct: 0.03, dreb_pct: 0.12, tov_ratio: 12 }, misc: { pts_paint: 6 }, hustle: { deflections: 2, contests: 4 }, matchup: { m_fgm: 3, m_fga: 8 } }));
const ids = (t) => [...Array(8)].map((_, i) => t * 100 + i);
const box = { games: [] };
for (let k = 0; k < 8; k++) {
  const gid = `g${k}`, date = `2026-10-${String(10 + k).padStart(2, "0")}`, margin = k % 3 === 0 ? 20 : 4;
  const aIds = ids(1).filter((id) => !(id === 101 && (k === 2 || k === 5))); // AAA's #1 misses two games
  const tot = (pts) => ({ pts });
  box.games.push({ game_id: gid, date, teams: { AAA: { home: true, opp: "BBB", totals: tot(110 + margin) }, BBB: { home: false, opp: "AAA", totals: tot(110) } },
    players: [...mk("AAA", "BBB", true, date, gid, aIds, 10), ...mk("BBB", "AAA", false, date, gid, ids(2), 8)] });
}
const team = (pace, drtg) => ({ record: { w: 4, l: 4 }, offense: { ortg: 112, pace }, defense: { drtg }, offense_tags: [], defense_tags: [] });
const art = buildProfiles({ box, players: {}, tracker: { teams: { AAA: team(100, 110), BBB: team(98, 114) } },
  pregame: [{ captured_at: "x", games: [], injuries: [{ injuries: [{ player: "AAA0", status: "Out", detail: "Ankle. More." }] }] }], graded: [] });
ok(Object.keys(art.teams).length === 2 && art.teams.AAA.starters.length === 5 && art.teams.AAA.bench.length === 3, "starters / bench picked");
ok(art.players[100].injury?.status === "Out" && art.players[100].foul_trouble.trouble_games === 1, "injury + foul trouble attached");
const ww0 = art.players[100].with_without.find((w) => w.id === 101);
ok(ww0 && ww0.n_without === 2, "with/without built from box participation");
ok(art.teams.AAA.usage_absorption.some((x) => x.out === "AAA1"), "usage absorption lists the absent player");
ok(art.players[100].blowout.blowout_n === 3, `blowout games counted (|margin| ≥ ${BLOWOUT_MARGIN})`);
ok(art.players[100].schedule?.by_condition && art.players[100].tracking === null, "schedule summary present; no tracking store → tracking null");
const tracking = { fetched_at: "t", league: { zone_fg: {}, closedef: {}, ast_per_potential: 0.5, reb_per_chance: 0.5 },
  players: { "100": { id: 100, team: "AAA", gp: 8, passing: { ast: 3, potential_ast: 6 }, rebounding: { reb: 5, chances: 9, contest: 2, defer: 1 } }, "200": { id: 200, team: "BBB", gp: 8 } } };
const art2 = buildProfiles({ box, players: {}, tracker: { teams: { AAA: team(100, 110), BBB: team(98, 114) } }, pregame: [], graded: [], tracking,
  odds: { games: { x: { home: "AAA", away: "BBB", home_spread: -4, start_time: "2099-01-01T00:00:00Z" } } } });
const t100 = art2.players[100].tracking;
ok(t100?.playmaking.x_ast === 3 && t100.rebounding.x_reb === 4.5 && t100.opp === "BBB", "tracking attached with next opponent");
ok(art2.teams.AAA.next_game?.load?.next === true && art2.players[100].schedule.next?.next === true, "next-game schedule load attached");
ok(renderProfiles(art2).includes("Playmaking volume") && renderProfiles(art2).includes("Schedule load"), "tracking + schedule render");
// role change: fresh absence, returning teammate, minutes surge, bench beneficiary
{
  const tg = [...Array(10)].map((_, i) => `g${i}`);
  const mk = (ids, min) => ids.map((gid, i) => ({ game_id: gid, date: `2026-11-${String(10 + tg.indexOf(gid)).padStart(2, "0")}`, min: typeof min === "function" ? min(i) : min, pts: 10, reb: 4, ast: 2, fga: 8, fant: 20 }));
  const self = mk(tg, (i) => (i >= 7 ? 24 : 15)); // surge: last 3 at 24 vs ~17.7 avg
  const starter = { id: 2, name: "Ann Starter", group: "guard", rows: mk(tg.slice(0, 9), 32) }; // played g0..g8 → out tonight
  const back = { id: 3, name: "Bo Returner", group: "guard", rows: mk(tg.slice(0, 4), 30) }; // missed g4..g9 → returning
  const played = new Map([[2, new Set(tg.slice(0, 9))], [3, new Set(tg.slice(0, 4))]]);
  const rc = roleChange({ rows: self, teamGames: tg, group: "guard", mates: [starter, back], playedIn: (gid, id) => played.get(id)?.has(gid) ?? false,
    statusOf: (n) => (n === "Ann Starter" ? "Out" : null) });
  ok(rc.vacated.length === 1 && rc.vacated[0].name === "Ann Starter" && rc.vacated[0].same_group, `fresh same-group absence (${JSON.stringify(rc.vacated)})`);
  ok(rc.returning.length === 1 && rc.returning[0].missed === 6 && rc.returning[0].status === "not on report" && rc.returning[0].n_with === 4, `returning teammate (${JSON.stringify(rc.returning)})`);
  ok(rc.minutes.trend === "up" && rc.minutes.delta > 5, `minutes surge flagged (${JSON.stringify(rc.minutes)})`);
  ok(rc.bench_beneficiary === true && rc.summary.length === 4, "bench beneficiary + summary lines");
  const rc2 = roleChange({ rows: mk(tg, 30), teamGames: tg, group: "big", mates: [starter], playedIn: (gid, id) => played.get(id)?.has(gid) ?? false, statusOf: () => "Questionable" });
  ok(!rc2.vacated.length && !rc2.returning.length && !rc2.minutes.trend && !rc2.bench_beneficiary, "questionable teammate + steady minutes → no role change");
}
const md = renderProfiles(art);
ok(md.includes("### AAA0 — Starter") && md.includes("Blowout risk") && md.includes("Prop record"), "report renders");

// multi-season signals attached by player id; absent → "not computed"
const finding = { level: "strong", signal: "mate1_out", label: "#1 teammate out", kind: "bin", stat: "pts", effect: 6.5, t: 5.1, n: 20,
  seasons: [{ season: "2025-26", effect: 6.1, n: 12 }, { season: "2026-27", effect: 7, n: 8 }], mates: [{ season: "2025-26", name: "Star A" }, { season: "2026-27", name: "Star B" }] };
const art3 = buildProfiles({ box, players: {}, tracker: { teams: { AAA: team(100, 110), BBB: team(98, 114) } }, pregame: [], graded: [],
  signals: { seasons: ["2025-26", "2026-27"], players: { "100": { games: 90, per_season: { "2025-26": 70, "2026-27": 20 }, findings: [finding] }, "101": { games: 80, per_season: {}, findings: [] } } } });
ok(art3.players[100].signals?.findings.length === 1 && art3.players[102].signals === null, "signals attached by id");
const md3 = renderProfiles(art3);
ok(md3.includes("Signals (multi-season, 90 g)") && md3.includes("STRONG · #1 teammate out (Star B '26-27; Star A '25-26) — 20 games without him: +6.5 PTS"), "signal finding renders");
ok(md3.includes("no lead beats his shuffled bar") && md3.includes("Signals (multi-season):** not computed"), "empty + missing signals render");

// ── prop context (2026-12-24): ladder, every-PP-stat block, role window, opportunity, market, availability, odds history
{
  const ctx = await import("../api/_lib/basketball/profile-context.js");
  const oh = await import("../api/_lib/basketball/odds-history.js");
  const vals = [8, 9, 10, 10, 11, 12, 12, 13, 14, 15];
  const l = ctx.ladder(vals);
  ok(l.from === 7.5 && ctx.ladderAt(l, 9.5) === 0.8 && ctx.ladderAt(l, 12.5) === 0.3 && ctx.ladderAt(l, 30.5) === null, `ladder over-rates (${JSON.stringify(l)})`);
  ok(ctx.ladder([1, 2, 3]) === null, "ladder needs 8+ games");
  const brow = (i) => ({ date: `2026-11-${String(10 + i).padStart(2, "0")}`, game_id: `g${i}`, starter: i >= 5, min: 30, pts: 10 + i, reb: 5, ast: 3, fg3m: 1, stl: 1, blk: 1, tov: 2, fg3a: 4, fga: 10 + i, ftm: 2, fta: 3, usg: 0.2,
    fant: 20, pra: 18 + i, pr: 15 + i, pa: 13 + i, ra: 8, bs: 2 });
  const sb = ctx.statBlock([...Array(10)].map((_, i) => brow(i)));
  ok(ctx.PROP_STATS.every(([k]) => sb.consistency[k]?.n === 10) && sb.consistency.bs.mean === 2 && sb.ladder.pts && !sb.ladder.min, "stat block covers every PP stat (no minutes ladder)");
  // role window: started g5+, key mate missed the last 2 → latest break wins
  const tg8 = [...Array(8)].map((_, i) => ({ game_id: `g${i}`, date: brow(i).date })), rows8 = [...Array(8)].map((_, i) => brow(i));
  const mateIn = new Set(["g0", "g1", "g2", "g3", "g4", "g5"]);
  const rw = ctx.roleWindow({ rows: rows8, team: "AAA", teamGames: tg8, mates: [{ id: 9, name: "Key Mate" }], playedIn: (gid, id) => id === 9 && mateIn.has(gid) });
  ok(rw.since === brow(6).date && rw.n === 2 && rw.reasons[0] === "Key Mate out (missed last 2)" && rw.earlier[0] === "starting (last 3)" && rw.stats === null, `role window (${JSON.stringify({ ...rw, stats: undefined })})`);
  // his own return after 3 missed games
  const tg10 = [...Array(10)].map((_, i) => ({ game_id: `g${i}`, date: brow(i).date })), rowsRet = [0, 1, 2, 6, 7, 8, 9].map((i) => ({ ...brow(i), starter: true }));
  const rw2 = ctx.roleWindow({ rows: rowsRet, team: "AAA", teamGames: tg10, mates: [], playedIn: () => false });
  ok(rw2.since === brow(6).date && rw2.reasons[0] === "back from missing 3 straight" && rw2.n === 4 && rw2.stats?.consistency.pts.n === 4, "own return → role break");
  ok(ctx.roleWindow({ rows: rows8.map((r) => ({ ...r, starter: true })), team: "AAA", teamGames: tg8, mates: [], playedIn: () => true }).since === rows8[0].date, "no break → whole season");
  // opportunity: snapshot differencing + flags
  const op = ctx.opportunity([...Array(10)].map((_, i) => ({ ...brow(i), ast: i % 2 ? 2 : 4 })), [{ date: "2026-11-15", gp: 10, potential_ast: 4, touches: 50 }, { date: "2026-11-20", gp: 15, potential_ast: 6, touches: 50 }]);
  ok(op.tracking.l5.n === 5 && op.tracking.l5.potential_ast === 10 && op.tracking.l5.touches === 50 && op.box.fga.l5 === 17 && op.box.fga.season === 14.5, `opportunity windows (${JSON.stringify(op.tracking.l5)})`);
  ok(op.flags.some((f) => f.startsWith("potential assists up 67%") && f.includes("SD from AST")) && !op.flags.some((f) => f.startsWith("touches")), `tracking flag: SD from the box proxy (${op.flags.join("; ")})`);
  ok(!op.flags.some((f) => f.startsWith("FGA")), "steady FGA climb under the z bar → no flag");
  const small = ctx.opportunity([...Array(10)].map((_, i) => ({ ...brow(i), fga: i % 2 ? 9 : 11 })), [{ date: "2026-11-15", gp: 10, drives: 3.8 }, { date: "2026-11-20", gp: 15, drives: 3.4 }]);
  ok(!small.flags.some((f) => f.startsWith("drives")), `small-count drop (3.8 → 2.6) stays under the Poisson floor (${small.flags.join("; ")})`);
  // box: steady role then a real jump flags; a big but noisy swing does not
  const jump = [...Array(15)].map((_, i) => ({ ...brow(i), date: `2026-11-${String(i + 1).padStart(2, "0")}`, fga: i < 10 ? 10 + (i % 3) - 1 : 16 }));
  const oj = ctx.opportunity(jump, []);
  ok(oj.flag_detail.some((x) => x.stat === "fga" && x.dir === "up" && x.recent === 16 && x.earlier === 9.9 && x.z >= ctx.OPP_Z), `real FGA jump flags (${oj.flags.join("; ")})`);
  const noisy = jump.map((r, i) => ({ ...r, fga: i < 10 ? (i % 2 ? 4 : 18) : [20, 6, 19, 5, 22][i - 10] }));
  ok(!ctx.opportunity(noisy, []).flags.some((f) => f.startsWith("FGA")), "noisy FGA swing (+19% on SD 7) → no flag");
  // market record: P(bet side) → P(over), both directions of a line count once, pushes dropped
  const gr = (dir, line, mfl, actual, type = "goblin", d = "2026-11-01T19:00:00-04:00") => ({ prop_type: `Points ${dir}`, direction: dir, line, odds_type: type, market_fair_at_line: mfl, market_line_delta: -4, game_start_time: d, outcome: { actual_value: actual } });
  const mr = ctx.marketRecord([gr("OVER", 15.5, 0.82, 20), gr("UNDER", 15.5, 0.18, 20), gr("UNDER", 22.5, 0.7, 20, "standard"), gr("OVER", 20, 0.5, 20, "standard", "2026-11-02T19:00:00-04:00")]);
  ok(mr.goblin.n === 1 && mr.goblin.book_over === 0.82 && mr.goblin.over_rate === 1 && mr.goblin.book80.hit === 1 && mr.goblin.pp_minus_book_line === -4, `market goblin (${JSON.stringify(mr.goblin)})`);
  ok(mr.standard.n === 1 && mr.standard.book_over === 0.3 && mr.standard.over_rate === 0 && mr.standard.book_side_hit === 1, `market standard: UNDER price converted, push dropped (${JSON.stringify(mr.standard)})`);
  // availability: out / returned with a minutes cap / capture gap
  const cap = (at, detail) => ({ captured_at: at, injuries: [{ injuries: [{ player: "Pat Player", status: "Out", detail }] }] });
  const caps = [cap("2026-11-16T15:00:00Z", "Player (knee) is out Monday. Extra.")];
  const retRows = [0, 1, 2, 3, 4, 8, 9].map((i) => ({ ...brow(i), min: i >= 8 ? 22 : 32 }));
  const av = ctx.injuryReturn({ id: 1, name: "Pat Player", rows: retRows, teamGames: tg10, playedIn: (gid) => retRows.some((r) => r.game_id === gid), captures: caps });
  ok(av.state === "returned" && av.missed === 3 && av.games_since === 2 && av.min_cap && av.reason.injury === "knee" && av.reason.detail === "Player (knee) is out Monday.", `returned with minutes cap (${JSON.stringify(av)})`);
  const avOut = ctx.injuryReturn({ id: 1, name: "Pat Player", rows: [0, 1, 2, 3, 4, 5, 6].map(brow), teamGames: tg10, playedIn: (gid) => ["g0", "g1", "g2", "g3", "g4", "g5", "g6"].includes(gid), captures: [] });
  ok(avOut.state === "out" && avOut.missed === 3 && /capture gap/.test(avOut.reason.detail), `currently out, no capture → capture gap (${JSON.stringify(avOut)})`);
  ok(ctx.injuryReturn({ id: 1, name: "x", rows: [0, 1, 2].map(brow), teamGames: tg10.slice(0, 3), playedIn: () => true }).state === "healthy", "never missed → healthy");
  // odds history: new / unchanged / moved; started games and undated quotes skipped; movement + result side
  const snap = (t, line, over, extra = []) => ({ fetched_at: t, by_player: { "Pat Player": [{ stat: "Points", league: "NBA", line, fair_over: over, books: 2, start_time: "2026-12-01T00:00:00Z" }, ...extra] } });
  const rows1 = oh.diffSnapshot(new Map(), snap("2026-11-30T12:00:00Z", 20.5, 0.5, [{ stat: "Assists", league: "NBA", line: 5.5, fair_over: 0.5 }, { stat: "Rebounds", league: "NBA", line: 7.5, fair_over: 0.5, start_time: "2026-11-29T00:00:00Z" }]));
  ok(rows1.length === 1 && rows1[0][1] === "Points", "diff: dated future props only");
  const hist = [{ t: "2026-11-30T12:00:00Z", fields: oh.ODDS_HISTORY_FIELDS, rows: rows1 }];
  ok(oh.diffSnapshot(oh.latestByKey(oh.readHistory(hist)), snap("2026-11-30T18:00:00Z", 20.5, 0.502)).length === 0, "diff: unchanged → nothing");
  const rows2 = oh.diffSnapshot(oh.latestByKey(oh.readHistory(hist)), snap("2026-11-30T18:00:00Z", 21.5, 0.5));
  ok(rows2.length === 1 && rows2[0][3] === 21.5, "diff: moved line → appended");
  hist.push({ t: "2026-11-30T18:00:00Z", fields: oh.ODDS_HISTORY_FIELDS, rows: rows2 });
  const mvNext = oh.lineMovement(oh.readHistory(hist), "Pat Player", [], new Date("2026-11-30T20:00:00Z"));
  ok(mvNext.next.length === 1 && mvNext.next[0].open.line === 20.5 && mvNext.next[0].now.line === 21.5 && mvNext.next[0].captures === 2, "movement: next game open → now");
  const mvPast = oh.lineMovement(oh.readHistory(hist), "Pat Player", [{ date: "2026-11-30", pts: 25 }], new Date("2026-12-02T00:00:00Z"));
  ok(mvPast.past.moved === 1 && mvPast.past.avg_abs_line_move === 1 && mvPast.past.move_side.hit === 1, `movement: result on the moved side (${JSON.stringify(mvPast.past)})`);
  // end-to-end: new profile fields + report lines
  const pp = art.players[100];
  ok(pp.ladder.pts && pp.last10.bs && pp.role_window && pp.opportunity.box.fga && pp.market.record && pp.market.movement.next && pp.availability, "profile carries the new prop-context fields");
  ok(md.includes("Line ladder") && md.includes("Opportunity (L5 / L10 / season)") && md.includes("Current role") && md.includes("other PP stats"), "report renders the new sections");
}

console.log(`smoke-player-profiles: ${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
