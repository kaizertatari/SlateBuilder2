// Smoke: NBA player signals — planted teammate-out effect is found, pure noise is not, features + determinism.
import { seasonContext, playerGames, searchPlayer, effect, allTests, leagueSummary, describeFinding, groupFindings, makeRng, SIGNALS }
  from "../api/_lib/basketball/player-signals.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log(`  FAIL ${msg}`); } };

// Two synthetic seasons: AAA plays a rotating opponent every other day (every 5th game a back-to-back);
// BBB/CCC/DDD also play each other so opponent-to-date ratings exist.
function season(year, seed) {
  const rng = makeRng(seed), noise = (sd) => (rng() + rng() + rng() + rng() - 2) * sd * 0.866;
  const team_games = [], rows = [], opps = ["BBB", "CCC", "DDD"];
  let day = 0;
  for (let k = 0; k < 80; k++) {
    day += k % 5 === 4 ? 1 : 2;
    const date = new Date(Date.UTC(year, 9, 20) + day * 864e5).toISOString().slice(0, 10);
    const opp = opps[k % 3], others = opps.filter((t) => t !== opp);
    const tg = (gid, team, o, home, pts, opp_pts) => team_games.push({ game_id: gid, date, team, opponent: o, home, pts, opp_pts, poss: 100 });
    const gid = `${year}-${k}`, mateOut = k % 4 === 0;
    tg(gid, "AAA", opp, k % 2 === 0, 112, 108); tg(gid, opp, "AAA", k % 2 !== 0, 108, 112);
    tg(`${gid}x`, others[0], others[1], true, 110, 110); tg(`${gid}x`, others[1], others[0], false, 110, 110);
    const row = (player_id, pts) => rows.push({ player_id, game_id: gid, team: "AAA", min: 32 + noise(2), pts: Math.max(0, Math.round(pts)), reb: 5, ast: 4, fg3m: 2 });
    if (!mateOut) row(2, 30 + noise(4));                      // M — the #1 scorer, misses every 4th game
    row(1, 20 + noise(4) + (mateOut ? 8 : 0));                 // P — +8 pts when M sits
    row(3, 15 + noise(4));                                     // Q — pure noise
  }
  return { season: `${year}-${String((year + 1) % 100).padStart(2, "0")}`, ctx: seasonContext({ players: { 1: { name: "P" }, 2: { name: "M" }, 3: { name: "Q" } }, team_games, rows }) };
}
const seasons = [season(2025, 11), season(2026, 29)];

// context: opponent ratings only after 5 games
const ctx = seasons[0].ctx;
ok(ctx.toDate[`BBB|${ctx.byTeam.BBB[0].date}`] === undefined, "no opponent rating before 5 games");
ok(Object.keys(ctx.toDate).length > 0, "opponent ratings to date exist");

// player games: features + residuals
const P = playerGames(1, seasons), Q = playerGames(3, seasons);
ok(P.length === 160 && Q.length === 160, `160 games each (${P.length}, ${Q.length})`);
ok(P[0].prevRes === null && P[0].l5 === null && P[5].l5 != null, "carry-over starts empty");
ok(P.filter((x) => x.mate1Out).length === 40 && P[0].mates[0] === "M", "#1 teammate = M, out 40 games");
ok(P.some((x) => x.rest === 0) && P.some((x) => x.rest === 1), "back-to-backs and 1-day rests both present");
const sum = P.filter((x) => x.season === "2025-26").reduce((a, x) => a + x.res.pts, 0);
ok(Math.abs(sum) < 1e-6 * 80 + 1, "residuals centered within season");

// effect(): binary difference matches a direct computation
const mate = SIGNALS.find((s) => s.key === "mate1_out"), e = effect(P, mate, "pts");
ok(e && e.eff > 6 && e.eff < 10 && e.n === 40, `teammate-out effect ≈ +8 (${e?.eff})`);

// search: planted effect is STRONG and consistent; pure noise yields no strong lead
const sp = searchPlayer(P, { perms: 80, seed: 7 }), sq = searchPlayer(Q, { perms: 80, seed: 7 });
const f = sp.findings.find((x) => x.signal === "mate1_out" && x.stat === "pts");
ok(f?.level === "strong" && f.seasons.every((s) => s.effect > 0), `planted effect found strong (${JSON.stringify(f)})`);
ok(f?.mates?.map((m) => m.name).join() === "M,M", "finding names the absent teammate per season");
ok(!sq.findings.some((x) => x.level === "strong"), `noise player has no strong lead (${sq.findings.map((x) => x.signal + "/" + x.stat).join()})`);
ok(sp.thresholds.t99 >= sp.thresholds.t95 && sp.thresholds.t95 >= sp.thresholds.t50, "thresholds ordered");
const again = searchPlayer(P, { perms: 80, seed: 7 });
ok(JSON.stringify(again) === JSON.stringify(sp), "deterministic for a fixed seed");

// describe + league summary
const txt = describeFinding(f);
ok(txt.startsWith("STRONG · #1 teammate out (M '25-26–'26-27) — 40 games without him: +") && txt.includes("PTS by season") && txt.includes("injury report"), txt);
const groups = groupFindings([...sp.findings, { ...f, stat: "pra", level: "notable", t: 3 }]);
const gm = groups.find((g) => g.signal === "mate1_out");
ok(gm.level === "strong" && gm.findings[0].stat === "pts" && describeFinding(gm).includes("PRA (notable)"), "findings grouped per signal, strongest stat first");
const lg = leagueSummary([allTests(P), allTests(Q)]);
ok(lg.find((r) => r.signal === "mate1_out" && r.stat === "pts")?.players === 2, "league summary pools players");

console.log(`smoke-player-signals: ${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
