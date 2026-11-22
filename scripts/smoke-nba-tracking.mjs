// Smoke: NBA tracking store (parsers + derived metrics) and schedule load (arenas).
import { rowsOf, parseShotLocations, buildTrackingStore, shotProfile, playmaking, rebounding, courtImpact, historyRow, HISTORY_FIELDS } from "../api/_lib/basketball/nba-tracking.js";
import { milesBetween, tzShift, scheduleLoad } from "../api/_lib/basketball/arenas.js";
import { scheduleSummary } from "../api/_lib/basketball/player-profiles.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log(`  FAIL ${msg}`); } };

// ── arenas / schedule load ──
ok(milesBetween("NYK", "BKN") < 10 && milesBetween("NYK", "LAL") > 2400 && milesBetween("NYK", "LAL") < 2500, `miles NYK–LAL ${milesBetween("NYK", "LAL")}`);
ok(milesBetween("BOS", "BOS") === 0 && milesBetween("BOS", "XXX") === 0, "same / unknown arena → 0");
ok(tzShift("LAL", "BOS") === 3 && tzShift("BOS", "DEN") === -2, "tz shift sign (+ = moved east)");
const L = scheduleLoad("BOS", [
  { date: "2026-11-01", home: true, venue: "BOS" }, { date: "2026-11-03", home: false, venue: "LAL" },
  { date: "2026-11-04", home: false, venue: "GSW" },
], { date: "2026-11-05", home: false, venue: "SAC" });
const g1 = L.get("2026-11-01"), g3 = L.get("2026-11-04"), nx = L.get("2026-11-05");
ok(g1.rest === null && g1.miles === 0 && g1.road_game_n === 0, "first home game: no rest value, no travel");
ok(L.get("2026-11-03").tz_shift === -3 && L.get("2026-11-03").miles > 2500, "BOS → LAL travel + 3 zones west");
ok(g3.b2b && g3.three_in_four && g3.road_game_n === 2, "LAL → GSW back-to-back, 3 games in 4 nights (11-01/03/04), 2nd road game");
ok(nx.next && nx.b2b && nx.three_in_four && nx.road_game_n === 3 && nx.games_last_7 === 4, `next game: 3rd in 4 nights ${JSON.stringify(nx)}`);
const sum = scheduleSummary([{ fant: 30, min: 30, load: g3 }, { fant: 20, min: 28, load: nx }, { fant: 40, min: 34, load: g1 }], nx);
ok(sum.by_condition.b2b.n === 2 && sum.by_condition.b2b.fant === 25 && sum.season_fant === 30, "schedule summary by condition");

// ── parsers ──
const rs = (name, headers, rows) => ({ name, headers, rowSet: rows });
ok(rowsOf({ resultSets: [rs("A", ["PLAYER_ID", "GP"], [[1, 5]])] })[0].player_id === 1, "rowsOf lower-cases headers");
const shotLoc = { resultSets: { name: "ShotLocations", headers: [
  { name: "SHOT_CATEGORY", columnSpan: 3, columnNames: ["Restricted Area", "In The Paint (Non-RA)", "Mid-Range", "Left Corner 3", "Right Corner 3", "Above the Break 3"] },
  { name: "columns", columnNames: ["PLAYER_ID", "PLAYER_NAME", "TEAM_ID", "TEAM_ABBREVIATION", ...Array(6).fill(["FGM", "FGA", "FG_PCT"]).flat()] }],
  rowSet: [[1, "A", 0, "AAA", 2, 3, 0.67, 1, 2, 0.5, 1, 2, 0.5, 0, 1, 0, 0, 0, null, 2, 4, 0.5],
           [2, "B", 0, "BBB", 4, 6, 0.67, 1, 4, 0.25, 1, 4, 0.25, 1, 2, 0.5, 1, 2, 0.5, 1, 6, 0.17]] } };
const z = parseShotLocations(shotLoc);
ok(z.get("1").ra[1] === 3 && z.get("1").atb3[0] === 2 && z.get("2").lc3[0] === 1, "shot zones parsed by nested headers");

// ── store ──
const pt = (cols, rows) => ({ resultSets: [rs("LeagueDashPtStats", ["PLAYER_ID", "PLAYER_NAME", "TEAM_ABBREVIATION", "GP", "MIN", ...cols], rows)] });
const store = buildTrackingStore({
  season: "2026-27", fetched_at: "x",
  pt: {
    possessions: pt(["TOUCHES", "TIME_OF_POSS", "AVG_SEC_PER_TOUCH", "AVG_DRIB_PER_TOUCH"], [[1, "A", "AAA", 10, 30, 60, 5, 4.5, 3.2], [2, "B", "BBB", 10, 30, 30, 1, 2, 1]]),
    drives: pt(["DRIVES", "DRIVE_PTS", "DRIVE_AST"], [[1, "A", "AAA", 10, 30, 12, 6, 1.5]]),
    passing: pt(["AST", "POTENTIAL_AST", "SECONDARY_AST"], [[1, "A", "AAA", 10, 30, 6, 14, 1], [2, "B", "BBB", 10, 30, 1, 2, 0]]),
    rebounding: pt(["REB", "REB_CONTEST", "REB_CHANCES", "REB_CHANCE_DEFER"], [[1, "A", "AAA", 10, 30, 4, 1, 8, 1], [2, "B", "BBB", 10, 30, 10, 5, 16, 2]]),
    catchshoot: pt(["CATCH_SHOOT_FGA", "CATCH_SHOOT_EFG_PCT"], [[1, "A", "AAA", 10, 30, 3, 0.6]]),
    pullup: pt(["PULL_UP_FGA", "PULL_UP_EFG_PCT"], [[1, "A", "AAA", 10, 30, 5, 0.45]]),
  },
  shotLoc,
  closeDef: { wide: { resultSets: [rs("S", ["PLAYER_ID", "FGM", "FGA", "FG3M", "FG3A"], [[1, 20, 40, 15, 30], [2, 10, 30, 5, 20]])] },
    tight: { resultSets: [rs("S", ["PLAYER_ID", "FGM", "FGA", "FG3M", "FG3A"], [[1, 10, 30, 3, 10], [2, 10, 30, 2, 10]])] } },
  onOff: [{ resultSets: [
    rs("PlayersOnCourtTeamPlayerOnOffDetails", ["VS_PLAYER_ID", "VS_PLAYER_NAME", "TEAM_ABBREVIATION", "COURT_STATUS", "MIN", "NET_RATING", "OFF_RATING", "DEF_RATING"], [[1, "A", "AAA", "On", 300, 8, 118, 110]]),
    rs("PlayersOffCourtTeamPlayerOnOffDetails", ["VS_PLAYER_ID", "VS_PLAYER_NAME", "TEAM_ABBREVIATION", "COURT_STATUS", "MIN", "NET_RATING", "OFF_RATING", "DEF_RATING"], [[1, "A", "AAA", "Off", 100, -4, 108, 112]])] }],
  lineups: { resultSets: [rs("Lineups", ["GROUP_ID", "GROUP_NAME", "TEAM_ABBREVIATION", "GP", "MIN", "NET_RATING"], [["-1-3-4-5-6-", "A - C - D - E - F", "AAA", 5, 40, 12], ["-1-7-8-9-10-", "x", "AAA", 1, 5, 50]])] },
  matchups: { resultSets: [rs("SeasonMatchups", ["OFF_PLAYER_ID", "OFF_PLAYER_NAME", "DEF_PLAYER_ID", "DEF_PLAYER_NAME", "GP", "PARTIAL_POSS", "PLAYER_PTS", "MATCHUP_FGM", "MATCHUP_FGA"],
    [[1, "A", 2, "B", 2, 30, 10, 4, 9], [1, "A", 11, "K", 1, 10, 3, 1, 2], [2, "B", 1, "A", 2, 25, 6, 3, 8]])] },
});
const A = store.players["1"], B = store.players["2"];
ok(A.possessions.touches === 60 && A.passing.potential_ast === 14 && A.rebounding.chances === 8 && A.zones.ra[1] === 3, "store merges pt measures + zones");
ok(store.league.ast_per_potential === 0.438 && store.league.reb_per_chance === 0.583, `league rates ${JSON.stringify(store.league)}`);
ok(A.onoff.on.net === 8 && A.onoff.off.net === -4, "on/off parsed");
ok(A.lineups.length === 1 && A.lineups[0].ids.includes(1), "lineups <10 min dropped");
ok(A.defenders[0].id === 2 && A.defended_poss === 40 && B.guarded[0].id === 1, "matchups both directions");

// ── derived ──
const sp = shotProfile(A, store.league);
ok(sp.share.ra === 0.25 && sp.fga_pg === 12, `zone shares ${JSON.stringify(sp.share)} ${sp.fga_pg}`);
ok(sp.xfg3 != null && sp.fg3 === 0.45 && sp.fg3a_total === 40, "3P actual vs expected from defender distance");
ok(sp.catch_shoot.fga === 3 && sp.pull_up.efg === 0.45, "catch-and-shoot / pull-up attached");
const hot = shotProfile({ ...A, gp: 20, closedef: { wide: { fgm: 30, fga: 40, fg3m: 25, fg3a: 40 } } }, { ...store.league, closedef: { wide: { fg3: 0.37 } } });
ok(hot.flags.some((f) => /3s HOT/.test(f)), "3P luck flag fires on a big sample");
const pm = playmaking(A, store.league);
ok(pm.x_ast === 6.1 && pm.ast_luck === -0.1 && pm.conversion === 0.429, `expected assists ${JSON.stringify(pm)}`);
const rb = rebounding(B, store.league);
ok(rb.x_reb === 9.3 && rb.contested_share === 0.5, `expected rebounds ${JSON.stringify(rb)}`);
const ci = courtImpact(A, { oppRoster: new Set([11]) });
ok(ci.net_diff === 12 && ci.defenders[0].share === 0.75 && ci.vs_opp[0].id === 11 && ci.vs_opp[0].share_vs_team === 1, "court impact + defenders vs tonight's opponent");
ok(historyRow(A).length === HISTORY_FIELDS.length && historyRow(A)[0] === 1, "history row shape");

console.log(`smoke-nba-tracking: ${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
