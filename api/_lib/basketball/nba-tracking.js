// NBA player tracking store (season-to-date, this season only) — pure parsers
// + derived metrics. Fetched daily by scripts/refresh-nba-tracking.mjs from
// stats.nba.com:
//   leaguedashptstats       Possessions (touches, time of possession), Drives,
//                           Passing (potential / secondary assists), Rebounding
//                           (chances, contested), CatchShoot, PullUpShot — PerGame
//   leaguedashplayershotlocations  By Zone FGM/FGA — PerGame
//   leaguedashplayerptshot  closest-defender buckets (very tight … wide open) — Totals
//   teamplayeronoffdetails  on/off court ratings (one call per team) — Totals
//   leaguedashlineups       5-man lineups (Advanced) — Totals
//   leagueseasonmatchups    every offense ↔ defense pairing — Totals
// Tracking feeds are season aggregates, not per game: they describe role and
// shot quality, they don't feed per-game splits.

const lc = (s) => String(s).toLowerCase();
const num = (x) => (x == null || x === "" ? null : Number(x));
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);

/** resultSets[] (or a single resultSet) → array of row objects with lower-case keys. */
export function rowsOf(payload, name = null) {
  const sets = Array.isArray(payload?.resultSets) ? payload.resultSets : payload?.resultSets ? [payload.resultSets] : payload?.resultSet ? [payload.resultSet] : [];
  const rs = name ? sets.find((s) => s.name === name) : sets[0];
  if (!rs?.rowSet) return [];
  const heads = rs.headers.map((h) => (typeof h === "string" ? h : null));
  if (heads.some((h) => h == null)) throw new Error(`rowsOf: nested headers in ${rs.name} — use parseShotLocations`);
  return rs.rowSet.map((r) => Object.fromEntries(heads.map((h, i) => [lc(h), r[i]])));
}

const ZONE_KEY = { "Restricted Area": "ra", "In The Paint (Non-RA)": "paint", "Mid-Range": "mid", "Left Corner 3": "lc3", "Right Corner 3": "rc3", "Above the Break 3": "atb3", Backcourt: "back", "Corner 3": "c3" };
export const THREE_ZONES = new Set(["lc3", "rc3", "atb3", "back", "c3"]);
/** leaguedashplayershotlocations (By Zone, nested headers) → Map(id → { zone: [fgm, fga] per game }). */
export function parseShotLocations(payload) {
  const rs = Array.isArray(payload?.resultSets) ? payload.resultSets[0] : payload?.resultSets;
  const zones = rs.headers[0].columnNames.map((z) => ZONE_KEY[z] ?? lc(z));
  const cols = rs.headers[1].columnNames, idCols = cols.length - zones.length * 3;
  const pid = cols.indexOf("PLAYER_ID");
  const out = new Map();
  for (const r of rs.rowSet) {
    const z = {};
    zones.forEach((k, i) => { const fgm = num(r[idCols + 3 * i]), fga = num(r[idCols + 3 * i + 1]); if (fga != null) z[k] = [fgm ?? 0, fga]; });
    out.set(String(r[pid]), z);
  }
  return out;
}

export const CLOSE_DEF_RANGES = { vtight: "0-2 Feet - Very Tight", tight: "2-4 Feet - Tight", open: "4-6 Feet - Open", wide: "6+ Feet - Wide Open" };

/** Assemble the store from raw payloads (see refresh-nba-tracking.mjs for the request list). */
export function buildTrackingStore({ season, fetched_at, pt, shotLoc, closeDef, onOff, lineups, matchups }) {
  const players = {};
  const P = (id, row) => (players[id] ??= { id: Number(id), name: row?.player_name ?? null, team: row?.team_abbreviation ?? null, gp: num(row?.gp), min: num(row?.min) });
  const add = (measure, map) => { for (const r of rowsOf(pt[measure])) { const p = P(String(r.player_id), r); p[measure] = map(r); } };
  add("possessions", (r) => ({ touches: num(r.touches), front_ct_touches: num(r.front_ct_touches), time_of_poss: num(r.time_of_poss), sec_per_touch: num(r.avg_sec_per_touch),
    drib_per_touch: num(r.avg_drib_per_touch), pts_per_touch: num(r.pts_per_touch), elbow: num(r.elbow_touches), post: num(r.post_touches), paint: num(r.paint_touches) }));
  add("drives", (r) => ({ drives: num(r.drives), fga: num(r.drive_fga), fg_pct: num(r.drive_fg_pct), pts: num(r.drive_pts), passes: num(r.drive_passes), ast: num(r.drive_ast), tov: num(r.drive_tov) }));
  add("passing", (r) => ({ passes_made: num(r.passes_made), passes_received: num(r.passes_received), ast: num(r.ast), secondary_ast: num(r.secondary_ast), ft_ast: num(r.ft_ast),
    potential_ast: num(r.potential_ast), ast_pts_created: num(r.ast_points_created) }));
  add("rebounding", (r) => ({ reb: num(r.reb), contest: num(r.reb_contest), uncontest: num(r.reb_uncontest), chances: num(r.reb_chances), chance_pct: num(r.reb_chance_pct),
    defer: num(r.reb_chance_defer), oreb: num(r.oreb), oreb_chances: num(r.oreb_chances), dreb: num(r.dreb), dreb_chances: num(r.dreb_chances), avg_dist: num(r.avg_reb_dist) }));
  add("catchshoot", (r) => ({ fgm: num(r.catch_shoot_fgm), fga: num(r.catch_shoot_fga), fg3m: num(r.catch_shoot_fg3m), fg3a: num(r.catch_shoot_fg3a), efg: num(r.catch_shoot_efg_pct) }));
  add("pullup", (r) => ({ fgm: num(r.pull_up_fgm), fga: num(r.pull_up_fga), fg3m: num(r.pull_up_fg3m), fg3a: num(r.pull_up_fg3a), efg: num(r.pull_up_efg_pct) }));
  for (const [id, z] of parseShotLocations(shotLoc)) if (players[id]) players[id].zones = z;
  for (const [k, payload] of Object.entries(closeDef)) for (const r of rowsOf(payload)) {
    const p = players[String(r.player_id)]; if (!p) continue;
    (p.closedef ??= {})[k] = { fgm: num(r.fgm), fga: num(r.fga), fg3m: num(r.fg3m), fg3a: num(r.fg3a) };
  }
  for (const payload of onOff) for (const set of ["PlayersOnCourtTeamPlayerOnOffDetails", "PlayersOffCourtTeamPlayerOnOffDetails"]) for (const r of rowsOf(payload, set)) {
    const p = players[String(r.vs_player_id)] ?? P(String(r.vs_player_id), { player_name: r.vs_player_name, team_abbreviation: r.team_abbreviation });
    (p.onoff ??= {})[lc(r.court_status)] = { min: r1(num(r.min)), net: r1(num(r.net_rating)), ortg: r1(num(r.off_rating)), drtg: r1(num(r.def_rating)), poss: num(r.poss) };
  }
  const lu = rowsOf(lineups).map((r) => ({ ids: String(r.group_id).split("-").filter(Boolean).map(Number), names: r.group_name, team: r.team_abbreviation, gp: num(r.gp), min: r1(num(r.min)), net: r1(num(r.net_rating)), poss: num(r.poss) }))
    .filter((l) => l.min >= 10).sort((a, b) => b.min - a.min);
  for (const l of lu) for (const id of l.ids) { const p = players[String(id)]; if (p && (p.lineups ??= []).length < 3) p.lineups.push(l); }
  const mu = rowsOf(matchups).map((r) => ({ off: String(r.off_player_id), off_name: r.off_player_name, def: String(r.def_player_id), def_name: r.def_player_name, gp: num(r.gp), poss: num(r.partial_poss),
    pts: num(r.player_pts), fgm: num(r.matchup_fgm), fga: num(r.matchup_fga), fg3m: num(r.matchup_fg3m), fg3a: num(r.matchup_fg3a) }));
  const byOff = new Map(), byDef = new Map();
  for (const m of mu) { (byOff.get(m.off) ?? byOff.set(m.off, []).get(m.off)).push(m); (byDef.get(m.def) ?? byDef.set(m.def, []).get(m.def)).push(m); }
  for (const [id, ms] of byOff) if (players[id]) {
    const tot = ms.reduce((s, m) => s + (m.poss ?? 0), 0);
    players[id].defended_poss = r1(tot);
    players[id].defenders = ms.sort((a, b) => b.poss - a.poss).slice(0, 30).map((m) => ({ id: Number(m.def), name: m.def_name, gp: m.gp, poss: r1(m.poss), pts: m.pts, fgm: m.fgm, fga: m.fga, fg3m: m.fg3m, fg3a: m.fg3a }));
  }
  for (const [id, ms] of byDef) if (players[id]) {
    players[id].guarded = ms.sort((a, b) => b.poss - a.poss).slice(0, 10).map((m) => ({ id: Number(m.off), name: m.off_name, gp: m.gp, poss: r1(m.poss), pts: m.pts, fgm: m.fgm, fga: m.fga }));
  }
  return { season, fetched_at, league: leagueRates(players), players };
}

/** League conversion rates the derived metrics compare against (season totals = per-game × GP). */
export function leagueRates(players) {
  const zone = {}, cd = {};
  let pot = 0, ast = 0, ch = 0, reb = 0;
  for (const p of Object.values(players)) {
    const gp = p.gp ?? 0;
    for (const [k, [m, a]] of Object.entries(p.zones ?? {})) { zone[k] ??= [0, 0]; zone[k][0] += m * gp; zone[k][1] += a * gp; }
    for (const [k, v] of Object.entries(p.closedef ?? {})) { cd[k] ??= { fgm: 0, fga: 0, fg3m: 0, fg3a: 0 }; for (const f of ["fgm", "fga", "fg3m", "fg3a"]) cd[k][f] += v[f] ?? 0; }
    if (p.passing?.potential_ast != null) { pot += p.passing.potential_ast * gp; ast += (p.passing.ast ?? 0) * gp; }
    if (p.rebounding?.chances != null) { ch += p.rebounding.chances * gp; reb += (p.rebounding.reb ?? 0) * gp; }
  }
  return {
    zone_fg: Object.fromEntries(Object.entries(zone).map(([k, [m, a]]) => [k, r3(a ? m / a : null)])),
    closedef: Object.fromEntries(Object.entries(cd).map(([k, v]) => [k, { fg: r3(v.fga ? v.fgm / v.fga : null), fg3: r3(v.fg3a ? v.fg3m / v.fg3a : null), fg2: r3(v.fga - v.fg3a ? (v.fgm - v.fg3m) / (v.fga - v.fg3a) : null) }])),
    ast_per_potential: r3(pot ? ast / pot : null), reb_per_chance: r3(ch ? reb / ch : null),
  };
}

// ── derived per-player metrics ─────────────────────────────────────────────
export const LUCK_MIN_FGA = 80, LUCK_MIN_FG3A = 40, LUCK_FLAG = 0.05;
/**
 * Shot profile + shooting luck. Expected eFG = each zone's FGA × league FG% there (3s × 1.5);
 * expected 3P% = each closest-defender bucket's 3PA × league 3P% in that bucket. luck = actual − expected.
 */
export function shotProfile(p, league) {
  const z = p.zones; if (!z) return null;
  const gp = p.gp ?? 0, keys = ["ra", "paint", "mid", "lc3", "rc3", "atb3"];
  const fga = keys.reduce((s, k) => s + (z[k]?.[1] ?? 0), 0); if (!fga) return null;
  const share = Object.fromEntries(keys.map((k) => [k, r3((z[k]?.[1] ?? 0) / fga)]));
  const fg = Object.fromEntries(keys.map((k) => [k, z[k]?.[1] ? r3(z[k][0] / z[k][1]) : null]));
  const w3 = (k) => (THREE_ZONES.has(k) ? 1.5 : 1);
  const efg = keys.reduce((s, k) => s + (z[k]?.[0] ?? 0) * w3(k), 0) / fga;
  const xefg = keys.reduce((s, k) => s + (z[k]?.[1] ?? 0) * (league.zone_fg[k] ?? 0) * w3(k), 0) / fga;
  let fg3 = null, xfg3 = null, fg3a = 0, open3 = null;
  if (p.closedef) {
    const b = Object.values(p.closedef);
    fg3a = b.reduce((s, v) => s + (v.fg3a ?? 0), 0);
    const all = b.reduce((s, v) => s + (v.fga ?? 0), 0);
    if (fg3a) {
      fg3 = b.reduce((s, v) => s + (v.fg3m ?? 0), 0) / fg3a;
      xfg3 = Object.entries(p.closedef).reduce((s, [k, v]) => s + (v.fg3a ?? 0) * (league.closedef[k]?.fg3 ?? 0), 0) / fg3a;
    }
    if (all) open3 = ((p.closedef.open?.fga ?? 0) + (p.closedef.wide?.fga ?? 0)) / all;
  }
  const totFga = fga * gp, luck = efg - xefg, luck3 = fg3 != null ? fg3 - xfg3 : null;
  const flags = [];
  if (totFga >= LUCK_MIN_FGA && Math.abs(luck) >= LUCK_FLAG) flags.push(`running ${luck > 0 ? "HOT" : "COLD"} (${luck > 0 ? "+" : ""}${Math.round(luck * 100)} pts eFG vs shot quality) → expect ${luck > 0 ? "regression down" : "a bounce back"}`);
  if (fg3a >= LUCK_MIN_FG3A && Math.abs(luck3) >= LUCK_FLAG) flags.push(`3s ${luck3 > 0 ? "HOT" : "COLD"} (${luck3 > 0 ? "+" : ""}${Math.round(luck3 * 100)} pts vs openness, ${fg3a} 3PA) → ${luck3 > 0 ? "likely to cool off" : "likely to heat up"}`);
  return { fga_pg: r1(fga), share, fg, rim_share: r3(share.ra), three_share: r3(share.lc3 + share.rc3 + share.atb3), corner3_share: r3(share.lc3 + share.rc3),
    efg: r3(efg), xefg: r3(xefg), luck: r3(luck), fg3: r3(fg3), xfg3: r3(xfg3), luck3: r3(luck3), fg3a_total: fg3a, open_share: r3(open3),
    catch_shoot: p.catchshoot ? { fga: p.catchshoot.fga, fg3a: p.catchshoot.fg3a, efg: p.catchshoot.efg } : null,
    pull_up: p.pullup ? { fga: p.pullup.fga, fg3a: p.pullup.fg3a, efg: p.pullup.efg } : null, flags };
}
/** Touches, time of possession, drives, potential assists → expected assists. */
export function playmaking(p, league) {
  const ps = p.possessions, d = p.drives, pa = p.passing; if (!ps && !pa) return null;
  const xast = pa?.potential_ast != null && league.ast_per_potential ? pa.potential_ast * league.ast_per_potential : null;
  return { touches: ps?.touches ?? null, time_of_poss: ps?.time_of_poss ?? null, sec_per_touch: ps?.sec_per_touch ?? null, drib_per_touch: ps?.drib_per_touch ?? null,
    paint_touches: ps?.paint ?? null, post_touches: ps?.post ?? null, elbow_touches: ps?.elbow ?? null,
    drives: d?.drives ?? null, drive_pts: d?.pts ?? null, drive_ast: d?.ast ?? null, passes: pa?.passes_made ?? null, potential_ast: pa?.potential_ast ?? null,
    secondary_ast: pa?.secondary_ast ?? null, ast: pa?.ast ?? null, conversion: r3(pa?.potential_ast ? pa.ast / pa.potential_ast : null), x_ast: r1(xast), ast_luck: r1(xast != null ? pa.ast - xast : null) };
}
/** Rebound chances, contested share, deferrals → expected rebounds. */
export function rebounding(p, league) {
  const r = p.rebounding; if (!r) return null;
  const xreb = r.chances != null && league.reb_per_chance ? r.chances * league.reb_per_chance : null;
  return { reb: r.reb, chances: r.chances, conversion: r3(r.chances ? r.reb / r.chances : null), contested_share: r3(r.reb ? r.contest / r.reb : null), deferred: r.defer,
    oreb_chances: r.oreb_chances, dreb_chances: r.dreb_chances, avg_dist: r.avg_dist, x_reb: r1(xreb), reb_luck: r1(xreb != null ? r.reb - xreb : null) };
}
/** On/off, best lineups, who guards him (overall + vs a given opponent roster), whom he guards. */
export function courtImpact(p, { oppRoster = null } = {}) {
  const on = p.onoff?.on, off = p.onoff?.off;
  const tot = p.defended_poss ?? 0;
  const share = (d) => r3(tot ? d.poss / tot : null);
  const defenders = (p.defenders ?? []).slice(0, 3).map((d) => ({ ...d, share: share(d) }));
  const vsOpp = oppRoster ? (p.defenders ?? []).filter((d) => oppRoster.has(d.id)) : [];
  const oppTot = vsOpp.reduce((s, d) => s + d.poss, 0);
  return { on, off, net_diff: on && off && on.net != null && off.net != null ? r1(on.net - off.net) : null, lineups: p.lineups ?? [], defenders,
    vs_opp: vsOpp.slice(0, 3).map((d) => ({ ...d, share_vs_team: r3(oppTot ? d.poss / oppTot : null) })), guarded: (p.guarded ?? []).slice(0, 3) };
}

/** Compact per-player daily row for the history log (so season-to-date tracking accrues a time series). */
export function historyRow(p) {
  return [p.id, p.gp, p.min, p.possessions?.touches ?? null, p.possessions?.time_of_poss ?? null, p.drives?.drives ?? null, p.passing?.potential_ast ?? null, p.passing?.ast ?? null,
    p.rebounding?.chances ?? null, p.rebounding?.reb ?? null, p.catchshoot?.fga ?? null, p.pullup?.fga ?? null];
}
export const HISTORY_FIELDS = ["id", "gp", "min", "touches", "time_of_poss", "drives", "potential_ast", "ast", "reb_chances", "reb", "cs_fga", "pu_fga"];
