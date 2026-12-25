// NFL leads under forward test (2026-12-25 notes backtest, weeks 6-13): logged
// with every verdict, read by NO rule — they never change P, edge or tier.
//
//   workload-under        standard UNDER, player's last-3 targets+carries per
//                         game 20%+ above his season average
//                         (backtest: table picks 57-15, all lines 512-389)
//   teammate-out-goblin   goblin OVER, same-position teammates averaging 5+
//                         targets (RBs: +carries) are Out/Doubtful
//                         (backtest: table picks 85-19, all lines 785-303)
//
// Both were found among ~60 cuts of the same games, so only games logged from
// here on count as evidence. Keep the thresholds fixed while testing.

import { statOf } from "./nflverse.js";

export const LEAD_RULES = { workloadUp: 0.2, minGames: 5, minTouches: 2, vacated: 5, minGamesVacated: 3 };

const PASSING = new Set(["pass_yds", "pass_att", "completions", "pass_td", "pass_int", "pass_rush_yds"]);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const group = (pos) => (pos === "RB" || pos === "FB" ? "RB" : pos === "WR" || pos === "TE" ? "REC" : null);

/**
 * This season's usage per player, from the player-game rows. Stored on the
 * model artifact as players[id].use.
 * @returns {Object<string,{ n:number, touch:number, touch3:number, team:string, tgt:number, car:number }>}
 *   touch/touch3 = targets+carries per game, season / last 3; tgt/car = per
 *   game with his latest team
 */
export function usageProfiles(rows, season) {
  const by = new Map();
  for (const r of rows) if (r.season === season) (by.get(r.player_id) ?? by.set(r.player_id, []).get(r.player_id)).push(r);
  const out = {};
  for (const [id, gs] of by) {
    gs.sort((a, b) => a.week - b.week);
    const touches = gs.map((r) => statOf(r, "targets") + statOf(r, "rush_att"));
    if (!touches.some(Boolean)) continue;
    const team = gs.at(-1).team, mine = gs.filter((r) => r.team === team);
    out[id] = { n: gs.length, touch: mean(touches), touch3: mean(touches.slice(-3)), team, tgt: mean(mine.map((r) => statOf(r, "targets"))), car: mean(mine.map((r) => statOf(r, "rush_att"))) };
  }
  return out;
}

/** Last-3 workload vs season average (0.25 = up 25%), or null when too thin. */
export function workloadChange(p) {
  const u = p?.use;
  if (!u || p.pos === "QB" || u.n < LEAD_RULES.minGames || u.touch < LEAD_RULES.minTouches) return null;
  return u.touch3 / u.touch - 1;
}

/** Per-game usage of same-position teammates ruled Out/Doubtful this week. */
export function vacatedUsage(players, weekReport, id, team) {
  const mine = group(players[id]?.pos);
  if (!mine || !weekReport || !(players[id].use?.n >= LEAD_RULES.minGamesVacated)) return null;
  let sum = 0;
  for (const [o, r] of Object.entries(weekReport)) {
    if (o === id || !/^(Out|Doubtful)$/.test(r.report_status ?? "")) continue;
    const p = players[o];
    if (p?.use?.team !== team || group(p.pos) !== mine) continue;
    sum += p.use.tgt + (mine === "RB" ? p.use.car : 0);
  }
  return sum;
}

/** Which lead (if any) a line matches. */
export function leadFor({ oddsType, direction, stat, workload, vacated }) {
  if (oddsType === "standard" && direction === "UNDER" && workload != null && workload >= LEAD_RULES.workloadUp) return "workload-under";
  if (oddsType === "goblin" && direction === "OVER" && !PASSING.has(stat) && vacated >= LEAD_RULES.vacated) return "teammate-out-goblin";
  return null;
}
