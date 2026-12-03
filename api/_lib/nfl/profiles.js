// NFL team tracker + player profiles (this season) — the NFL counterpart of the
// NBA team tracker / player profiles. Built from the nflverse stores that
// scripts/refresh-nfl-data.mjs already writes; no network.
//
// Pure: buildNflProfiles(inputs) → artifact; renderNflProfiles(artifact) → markdown.
// Inputs (already loaded):
//   rows      data/nfl-player-games.json .rows   (weekly stats + snaps; zero stats dropped)
//   games     data/nfl-games.json .games         (schedule, scores, closing spread/total)
//   players   data/nfl-model.json .players       (id → { name, pos, team })
//   injuries  data/nfl-injuries.json .rows       (weekly report; latest week = this week)
//   graded    readGraded({ league: "NFL" })      (PP lines + verdicts with outcomes, optional)
//   season    e.g. 2026
//   today     "YYYY-MM-DD" (ET) — first unplayed game on/after it = next game
//
// Team: record + ATS, offense volume/tendency, what the defense allows to each
// position (per game, % vs league, rank), starters by snaps, playstyle tags.
// Player (QB/RB/WR/TE/K): role, usage trend, consistency per stat (floor/ceiling
// /worst), with/without every core teammate, game-script splits (favored/dog,
// close/blowout), home/away, prop record, next-game matchup, anomalies.
// Read by no rule — a scouting artifact.

import { FANTASY_WEIGHTS as W } from "./model.js";

const z = (r, k) => r?.[k] ?? 0;
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

// ── stats ──────────────────────────────────────────────────────────────────
export const STAT = {
  pass_att: (r) => z(r, "pass_att"), completions: (r) => z(r, "completions"), pass_yds: (r) => z(r, "pass_yds"),
  pass_td: (r) => z(r, "pass_td"), pass_int: (r) => z(r, "pass_int"),
  rush_att: (r) => z(r, "rush_att"), rush_yds: (r) => z(r, "rush_yds"),
  targets: (r) => z(r, "targets"), rec: (r) => z(r, "rec"), rec_yds: (r) => z(r, "rec_yds"),
  rush_rec_yds: (r) => z(r, "rush_yds") + z(r, "rec_yds"), pass_rush_yds: (r) => z(r, "pass_yds") + z(r, "rush_yds"),
  rush_rec_td: (r) => z(r, "rush_td") + z(r, "rec_td"),
  fantasy: (r) => W.pass_yds * z(r, "pass_yds") + W.pass_td * z(r, "pass_td") + W.pass_int * z(r, "pass_int") + W.rush_yds * z(r, "rush_yds") + W.rush_td * z(r, "rush_td")
    + W.rec * z(r, "rec") + W.rec_yds * z(r, "rec_yds") + W.rec_td * z(r, "rec_td") + W.fum_lost * (z(r, "rush_fum_lost") + z(r, "rec_fum_lost") + z(r, "sack_fum_lost")),
  fg_made: (r) => z(r, "fg_made"), kicking_pts: (r) => 3 * z(r, "fg_made") + z(r, "pat_made"),
  snap_pct: (r) => z(r, "off_pct") * 100,
};
export const POS_STATS = {
  QB: ["pass_att", "completions", "pass_yds", "pass_td", "pass_int", "rush_att", "rush_yds", "pass_rush_yds", "fantasy"],
  RB: ["rush_att", "rush_yds", "targets", "rec", "rec_yds", "rush_rec_yds", "rush_rec_td", "fantasy"],
  WR: ["targets", "rec", "rec_yds", "rush_rec_td", "fantasy"],
  TE: ["targets", "rec", "rec_yds", "rush_rec_td", "fantasy"],
  K: ["fg_made", "kicking_pts"],
};
/** The 2–3 stats with/without + splits are reported on. */
export const KEY_STATS = { QB: ["pass_yds", "pass_att", "rush_yds"], RB: ["rush_att", "rush_rec_yds", "targets"], WR: ["targets", "rec", "rec_yds"], TE: ["targets", "rec", "rec_yds"], K: ["kicking_pts"] };
const DEF_STATS = { QB: ["pass_yds", "pass_td", "rush_yds", "fantasy"], RB: ["rush_att", "rush_yds", "targets", "rec_yds", "fantasy"], WR: ["targets", "rec", "rec_yds", "fantasy"], TE: ["targets", "rec", "rec_yds", "fantasy"], K: ["kicking_pts"] };
const POS_MAP = { FB: "RB", HB: "RB" };
export const posGroup = (p) => POS_MAP[p] ?? p;
const SKILL = new Set(["QB", "RB", "WR", "TE", "K"]);

// ── tunables ───────────────────────────────────────────────────────────────
export const BLOWOUT_MARGIN = 14;   // final |margin| that counts as a blowout
export const CLOSE_MARGIN = 8;      // one-score game
export const CORE_SNAP = 0.35;      // teammate's avg snap share (games played) to count as core
export const MIN_GAMES = 2;         // player games to be profiled
export const TAG_PCT = 0.15;        // defense allows ≥15% above/below league → tag
const TREND_N = 3;

const played = (r) => r.off_snaps > 0 || r.fg_att > 0 || r.pat_att > 0 || r.targets > 0 || r.rush_att > 0 || r.pass_att > 0;

/** { n, mean, sd, floor (p10), median, ceiling (p90), worst, best, last5 } */
export function consistency(values) {
  const m = mean(values), s = sd(values);
  return { n: values.length, mean: r1(m), sd: r1(s), floor: r1(quantile(values, 0.1)), median: r1(quantile(values, 0.5)), ceiling: r1(quantile(values, 0.9)),
    worst: r1(Math.min(...values)), best: r1(Math.max(...values)), last5: values.slice(-5).map(r1) };
}

/** Team-perspective result for a finished schedule row. spread = team line (negative = favored). */
export function teamGame(g, team) {
  const home = g.home === team, pf = home ? g.home_score : g.away_score, pa = home ? g.away_score : g.home_score;
  const spread = g.spread_line == null ? null : (home ? -g.spread_line : g.spread_line);
  return { game_id: g.game_id, week: g.week, home, opp: home ? g.away : g.home, pf, pa, margin: pf - pa, spread, total: g.total_line ?? null,
    covered: spread == null ? null : pf - pa + spread > 0 ? 1 : pf - pa + spread < 0 ? 0 : 0.5 };
}

function bucketSplit(games, statFns, rowsByWeek, pred) {
  const sel = games.filter(pred).map((g) => rowsByWeek.get(g.week)).filter(Boolean);
  if (!sel.length) return null;
  const out = { n: sel.length };
  for (const [k, f] of Object.entries(statFns)) out[k] = r1(mean(sel.map(f)));
  return out;
}

// ── build ──────────────────────────────────────────────────────────────────
export function buildNflProfiles({ rows, games, players, injuries = [], graded = [], season, today }) {
  const sched = games.filter((g) => g.season === season && g.game_type === "REG");
  const finished = sched.filter((g) => g.home_score != null && g.away_score != null);
  const finishedIds = new Set(finished.map((g) => g.game_id));
  const R = rows.filter((r) => r.season === season && r.season_type === "REG" && finishedIds.has(r.game_id) && played(r));
  const posOf = (id) => posGroup(players[id]?.pos);
  const nameOf = (id) => players[id]?.name ?? id;

  // player → week → row ; team → finished team-games
  const byPlayer = new Map();
  for (const r of R) { if (!byPlayer.has(r.player_id)) byPlayer.set(r.player_id, new Map()); byPlayer.get(r.player_id).set(r.week, r); }
  const teamGames = new Map();
  for (const g of finished) for (const t of [g.home, g.away]) (teamGames.get(t) ?? teamGames.set(t, []).get(t)).push(teamGame(g, t));
  for (const a of teamGames.values()) a.sort((x, y) => x.week - y.week);

  // ── team offense / defense per game ──
  const off = new Map(), def = new Map();   // team → game_id → agg
  const agg = (m, t, gid) => { if (!m.has(t)) m.set(t, new Map()); const mm = m.get(t); if (!mm.has(gid)) mm.set(gid, { pass_att: 0, pass_yds: 0, sacks: 0, rush_att: 0, rush_yds: 0, pos: {} }); return mm.get(gid); };
  for (const r of R) {
    const pos = posOf(r.player_id);
    for (const [m, t] of [[off, r.team], [def, r.opponent]]) {
      const a = agg(m, t, r.game_id);
      a.pass_att += z(r, "pass_att"); a.pass_yds += z(r, "pass_yds"); a.sacks += z(r, "sacks_taken"); a.rush_att += z(r, "rush_att"); a.rush_yds += z(r, "rush_yds");
      if (DEF_STATS[pos]) { const p = (a.pos[pos] ??= {}); for (const s of DEF_STATS[pos]) p[s] = (p[s] ?? 0) + STAT[s](r); }
    }
  }
  const perGame = (m, t, f) => { const gs = [...(m.get(t)?.values() ?? [])]; return gs.length ? mean(gs.map(f)) : NaN; };
  const teamsList = [...teamGames.keys()].sort();
  const offRow = (t) => {
    const plays = perGame(off, t, (a) => a.pass_att + a.sacks + a.rush_att), dropbacks = perGame(off, t, (a) => a.pass_att + a.sacks);
    return { plays, pass_rate: dropbacks / plays, pass_yds: perGame(off, t, (a) => a.pass_yds), rush_att: perGame(off, t, (a) => a.rush_att), rush_yds: perGame(off, t, (a) => a.rush_yds) };
  };
  const offs = new Map(teamsList.map((t) => [t, offRow(t)]));
  const lgOff = {}; for (const k of ["plays", "pass_rate", "pass_yds", "rush_att", "rush_yds"]) lgOff[k] = mean(teamsList.map((t) => offs.get(t)[k]));
  // allowed[pos][stat] → Map(team → per game)
  const allowed = {};
  for (const [pos, stats] of Object.entries(DEF_STATS)) {
    allowed[pos] = {};
    for (const s of stats) {
      const per = new Map(teamsList.map((t) => [t, perGame(def, t, (a) => a.pos[pos]?.[s] ?? 0)]));
      const lg = mean([...per.values()]);
      const ranked = [...per].sort((a, b) => b[1] - a[1]).map(([t]) => t);
      allowed[pos][s] = { per, lg, ranked };
    }
  }
  const allowedTo = (team, pos, s) => {
    const a = allowed[pos]?.[s]; const v = a?.per.get(team);
    if (!a || !Number.isFinite(v) || !a.lg) return null;
    return { per_game: r1(v), league: r1(a.lg), pct: r3(v / a.lg - 1), rank: a.ranked.indexOf(team) + 1 };
  };

  // ── teams ──
  const teams = {};
  for (const t of teamsList) {
    const tg = teamGames.get(t), o = offs.get(t);
    const w = tg.filter((g) => g.margin > 0).length, l = tg.filter((g) => g.margin < 0).length;
    const ats = tg.filter((g) => g.covered != null);
    const defense = {};
    for (const pos of Object.keys(DEF_STATS)) { defense[pos] = {}; for (const s of DEF_STATS[pos]) defense[pos][s] = allowedTo(t, pos, s); }
    const tags = [];
    if (o.pass_rate >= lgOff.pass_rate + 0.04) tags.push("pass-heavy"); else if (o.pass_rate <= lgOff.pass_rate - 0.04) tags.push("run-heavy");
    if (o.plays >= lgOff.plays + 3) tags.push("high-volume"); else if (o.plays <= lgOff.plays - 3) tags.push("low-volume");
    for (const pos of ["QB", "RB", "WR", "TE"]) {
      const f = defense[pos].fantasy; if (!f) continue;
      if (f.pct >= TAG_PCT) tags.push(`D: ${pos}-friendly`); else if (f.pct <= -TAG_PCT) tags.push(`D: stops ${pos}s`);
    }
    const pY = allowedTo(t, "QB", "pass_yds"), rY = allowedTo(t, "RB", "rush_yds");
    if (pY && rY) { if (pY.pct >= 0.08 && rY.pct <= -0.08) tags.push("D: pass funnel"); else if (rY.pct >= 0.08 && pY.pct <= -0.08) tags.push("D: run funnel"); }
    // starters = most snaps per position over the team's last 2 games
    const last2 = new Set(tg.slice(-2).map((g) => g.week));
    const snapSum = new Map();
    for (const r of R) if (r.team === t && last2.has(r.week) && SKILL.has(posOf(r.player_id))) snapSum.set(r.player_id, (snapSum.get(r.player_id) ?? 0) + z(r, "off_pct"));
    const top = (pos, n) => [...snapSum].filter(([id]) => posOf(id) === pos).sort((a, b) => b[1] - a[1]).slice(0, n).map(([id]) => nameOf(id));
    teams[t] = {
      team: t, games: tg.length, record: `${w}-${l}${tg.length - w - l ? `-${tg.length - w - l}` : ""}`,
      ats: ats.length ? `${ats.filter((g) => g.covered === 1).length}-${ats.filter((g) => g.covered === 0).length}` : null,
      pf: r1(mean(tg.map((g) => g.pf))), pa: r1(mean(tg.map((g) => g.pa))),
      offense: { plays: r1(o.plays), pass_rate: r3(o.pass_rate), pass_yds: r1(o.pass_yds), rush_att: r1(o.rush_att), rush_yds: r1(o.rush_yds) },
      defense, tags,
      starters: { QB: top("QB", 1), RB: top("RB", 2), WR: top("WR", 3), TE: top("TE", 1) },
    };
  }

  // ── injuries (latest week) ──
  const injWeek = Math.max(-Infinity, ...injuries.filter((r) => r.season === season).map((r) => r.week));
  const injById = new Map(injuries.filter((r) => r.season === season && r.week === injWeek && r.report_status).map((r) => [r.player_id, { status: r.report_status, injury: r.primary_injury ?? null }]));

  // ── next game per team ──
  const next = new Map();
  for (const g of [...sched].sort((a, b) => (a.gameday + a.gametime).localeCompare(b.gameday + b.gametime))) {
    if (g.home_score != null || (today && g.gameday < today)) continue;
    for (const t of [g.home, g.away]) if (!next.has(t)) {
      const home = g.home === t, spread = g.spread_line == null ? null : (home ? -g.spread_line : g.spread_line);
      next.set(t, { game_id: g.game_id, week: g.week, gameday: g.gameday, gametime: g.gametime, home, opp: home ? g.away : g.home, spread, total: g.total_line ?? null,
        implied: spread != null && g.total_line != null ? r1(g.total_line / 2 - spread / 2) : null });
    }
  }

  // ── graded prop record ──
  const gradedBy = new Map();
  for (const g of graded) if (g.gsis_id && g.outcome?.hit_or_miss) (gradedBy.get(g.gsis_id) ?? gradedBy.set(g.gsis_id, []).get(g.gsis_id)).push(g);

  // ── players ──
  const profiles = {};
  for (const [id, wk] of byPlayer) {
    const pos = posOf(id);
    if (!SKILL.has(pos) || wk.size < MIN_GAMES) continue;
    const mine = [...wk.values()].sort((a, b) => a.week - b.week);
    const team = mine.at(-1).team;
    const tg = (teamGames.get(team) ?? []).filter((g) => wk.has(g.week) && wk.get(g.week).team === team);
    const myRows = new Map(tg.map((g) => [g.week, wk.get(g.week)]));
    const stats = {};
    for (const s of POS_STATS[pos]) stats[s] = consistency(mine.map(STAT[s]));
    const snap = mine.map(STAT.snap_pct), ts = mine.map((r) => z(r, "target_share") * 100);
    const usage = { snap_pct: r1(mean(snap)), snap_pct_l3: r1(mean(snap.slice(-TREND_N))), target_share: r1(mean(ts)), target_share_l3: r1(mean(ts.slice(-TREND_N))) };
    const keyFns = Object.fromEntries([...KEY_STATS[pos], "snap_pct"].map((s) => [s, STAT[s]]));

    // with/without each core teammate: skill position, ≥ CORE_SNAP avg snaps when playing, and
    // played ≥ half the team's games (spot-start backups are noise) unless on this week's report
    const ww = [], teamN = (teamGames.get(team) ?? []).length;
    for (const [tid, twk] of byPlayer) {
      if (tid === id || !SKILL.has(posOf(tid)) || posOf(tid) === "K") continue;
      const trows = [...twk.values()].filter((r) => r.team === team);
      if (!trows.length || mean(trows.map((r) => z(r, "off_pct"))) < CORE_SNAP) continue;
      if (trows.length < teamN / 2 && !injById.has(tid)) continue;
      const withG = [], withoutG = [];
      for (const g of tg) (twk.get(g.week)?.team === team ? withG : withoutG).push(myRows.get(g.week));
      if (!withG.length || !withoutG.length) continue;
      const e = { teammate: nameOf(tid), teammate_id: tid, pos: posOf(tid), n_with: withG.length, n_without: withoutG.length, status: injById.get(tid)?.status ?? null, stats: {} };
      for (const [k, f] of Object.entries(keyFns)) e.stats[k] = { with: r1(mean(withG.map(f))), without: r1(mean(withoutG.map(f))) };
      ww.push(e);
    }
    ww.sort((a, b) => (b.status != null) - (a.status != null) || b.n_without - a.n_without);

    const split = (pred) => bucketSplit(tg, keyFns, myRows, pred);
    const nx = next.get(team);
    const matchup = nx ? Object.fromEntries((DEF_STATS[pos] ?? []).map((s) => [s, allowedTo(nx.opp, pos, s)])) : null;
    const lineRecord = ppLineRecord(gradedBy.get(id) ?? []);

    // anomalies
    const anomalies = [];
    const last = mine.at(-1);
    if (usage.snap_pct_l3 != null && usage.snap_pct != null && Math.abs(usage.snap_pct_l3 - usage.snap_pct) >= 10) anomalies.push(`snaps ${usage.snap_pct}% season → ${usage.snap_pct_l3}% last ${TREND_N}`);
    if (pos !== "QB" && pos !== "K" && Math.abs(usage.target_share_l3 - usage.target_share) >= 6) anomalies.push(`target share ${usage.target_share}% → ${usage.target_share_l3}% last ${TREND_N}`);
    for (const s of KEY_STATS[pos]) { const c = stats[s], v = STAT[s](last); if (c.n >= 5 && (v < c.floor || v > c.ceiling)) anomalies.push(`last game ${s} ${r1(v)} outside floor–ceiling ${c.floor}–${c.ceiling}`); }

    profiles[id] = {
      id, name: nameOf(id), team, pos, games: mine.length, injury: injById.get(id) ?? null,
      role: roleOf(pos, mine), usage, stats,
      with_without: ww,
      splits: {
        favored: split((g) => g.spread != null && g.spread < 0), underdog: split((g) => g.spread != null && g.spread > 0),
        close: split((g) => Math.abs(g.margin) <= CLOSE_MARGIN), blowout_win: split((g) => g.margin >= BLOWOUT_MARGIN), blowout_loss: split((g) => g.margin <= -BLOWOUT_MARGIN),
        home: split((g) => g.home), away: split((g) => !g.home),
      },
      next: nx ?? null, matchup,
      pp_lines: lineRecord,
      anomalies,
    };
  }
  return { built_at: new Date().toISOString(), season, through_week: Math.max(...finished.map((g) => g.week)), injury_week: Number.isFinite(injWeek) ? injWeek : null,
    league: { offense: Object.fromEntries(Object.entries(lgOff).map(([k, v]) => [k, k === "pass_rate" ? r3(v) : r1(v)])) }, teams, players: profiles };
}

/**
 * PrizePicks STANDARD line record per stat: one line per (stat, game) — the
 * last one logged before kickoff — and whether the OVER cleared it.
 * The graded store holds every sweep × line × side, so raw counts overweight
 * players with many props. → { stat: { n, overs, pushes, last_line } }
 */
export function ppLineRecord(graded) {
  const last = new Map();
  for (const g of graded) {
    if (g.odds_type !== "standard" || !g.nfl_stat || g.outcome?.actual_value == null) continue;
    if (g.logged_at && g.game_start_time && g.logged_at > new Date(g.game_start_time).toISOString()) continue;
    const k = `${g.nfl_stat}|${g.nfl_game_id ?? g.game_start_time}`, cur = last.get(k);
    if (!cur || (g.logged_at ?? "") > (cur.logged_at ?? "")) last.set(k, g);
  }
  const out = {};
  for (const g of [...last.values()].sort((a, b) => (a.game_start_time ?? "").localeCompare(b.game_start_time ?? ""))) {
    const s = (out[g.nfl_stat] ??= { n: 0, overs: 0, pushes: 0, last_line: null });
    const v = g.outcome.actual_value;
    if (v === g.line) s.pushes++; else { s.n++; if (v > g.line) s.overs++; }
    s.last_line = g.line;
  }
  return Object.keys(out).length ? out : null;
}

export function roleOf(pos, rows) {
  const avg = (f) => mean(rows.map(f)), snap = Math.round(avg((r) => z(r, "off_pct")) * 100);
  if (pos === "QB") return avg(STAT.rush_yds) >= 25 ? "dual-threat QB" : "pocket QB";
  if (pos === "RB") { const c = avg(STAT.rush_att), t = avg(STAT.targets); return c >= 15 ? `workhorse RB (${snap}% snaps)` : t >= 4 ? `receiving back (${snap}% snaps)` : c < 8 ? `rotational RB (${snap}% snaps)` : `committee RB (${snap}% snaps)`; }
  if (pos === "WR" || pos === "TE") {
    const air = rows.reduce((s, r) => s + z(r, "rec_air_yds"), 0), tg = rows.reduce((s, r) => s + z(r, "targets"), 0), adot = tg ? air / tg : 0;
    const ts = avg((r) => z(r, "target_share"));
    const tier = ts >= 0.22 ? "alpha" : ts >= 0.15 ? "primary" : ts >= 0.08 ? "secondary" : "depth";
    return `${tier} ${pos} (${Math.round(ts * 100)}% tgt share, aDOT ${adot.toFixed(1)}${adot >= 13 ? " deep" : adot <= 7 ? " short/YAC" : ""}, ${snap}% snaps)`;
  }
  return pos;
}

// ── render ─────────────────────────────────────────────────────────────────
const pct = (x) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`);
const LBL = { pass_att: "pass att", completions: "comp", pass_yds: "pass yds", pass_td: "pass TD", pass_int: "INT", rush_att: "carries", rush_yds: "rush yds", targets: "targets", rec: "rec", rec_yds: "rec yds",
  rush_rec_yds: "rush+rec yds", pass_rush_yds: "pass+rush yds", rush_rec_td: "TDs", fantasy: "fantasy", fg_made: "FG", kicking_pts: "kick pts", snap_pct: "snap%" };

export function renderNflProfiles(a, { teams: only = null } = {}) {
  const out = [`# NFL profiles ${a.season} — through week ${a.through_week} (injury report wk ${a.injury_week}) · built ${a.built_at}`, ""];
  const lg = a.league.offense;
  out.push(`League per team-game: ${lg.plays} plays, pass rate ${Math.round(lg.pass_rate * 100)}%, ${lg.pass_yds} pass yds, ${lg.rush_att} carries, ${lg.rush_yds} rush yds`, "");
  for (const t of Object.keys(a.teams).sort()) {
    if (only && !only.includes(t)) continue;
    const T = a.teams[t];
    out.push(`## ${t} — ${T.record} (ATS ${T.ats ?? "—"}), ${T.pf}–${T.pa} pts/g${T.tags.length ? " · " + T.tags.join(", ") : ""}`);
    out.push(`Offense: ${T.offense.plays} plays/g, pass rate ${Math.round(T.offense.pass_rate * 100)}%, ${T.offense.pass_yds} pass yds, ${T.offense.rush_att} car / ${T.offense.rush_yds} rush yds`);
    out.push(`Starters: QB ${T.starters.QB.join(", ")} · RB ${T.starters.RB.join(", ")} · WR ${T.starters.WR.join(", ")} · TE ${T.starters.TE.join(", ")}`);
    out.push(`Defense allows (per game, vs league, rank 1 = most): ` + ["QB", "RB", "WR", "TE"].map((p) => { const f = T.defense[p].fantasy; return f ? `${p} ${f.per_game} fant (${pct(f.pct)}, #${f.rank})` : null; }).filter(Boolean).join(" · "));
    out.push("");
    const ps = Object.values(a.players).filter((p) => p.team === t).sort((x, y) => y.usage.snap_pct - x.usage.snap_pct || y.games - x.games);
    for (const p of ps) {
      const key = KEY_STATS[p.pos].map((s) => { const c = p.stats[s]; return `${LBL[s]} ${c.mean} ±${c.sd} (floor ${c.floor}, worst ${c.worst}, ceil ${c.ceiling})`; }).join("; ");
      out.push(`- **${p.name}** ${p.pos}${p.injury ? ` ⚠ ${p.injury.status}` : ""} — ${p.role}, ${p.games} g · ${key}`);
      if (p.next) out.push(`  - next: ${p.next.home ? "vs" : "@"} ${p.next.opp} ${p.next.gameday}${p.next.spread != null ? `, spread ${p.next.spread > 0 ? "+" : ""}${p.next.spread}` : ""}${p.next.implied != null ? `, team total ${p.next.implied}` : ""}`
        + (p.matchup ? " · opp allows " + Object.entries(p.matchup).filter(([, m]) => m).map(([s, m]) => `${LBL[s]} ${pct(m.pct)} (#${m.rank})`).join(", ") : ""));
      const ww = p.with_without.filter((w) => w.status || w.n_without >= 2).slice(0, 4);
      if (ww.length) out.push("  - with/without: " + ww.map((w) => `${w.teammate}${w.status ? ` (${w.status})` : ""} out ${w.n_without}g: ` + KEY_STATS[p.pos].map((s) => `${LBL[s]} ${w.stats[s].with}→${w.stats[s].without}`).join(", ") + `, snap% ${w.stats.snap_pct.with}→${w.stats.snap_pct.without}`).join(" · "));
      const sp = p.splits, k0 = KEY_STATS[p.pos][0];
      const sTxt = [["fav", sp.favored], ["dog", sp.underdog], ["close", sp.close], ["blowout W", sp.blowout_win], ["blowout L", sp.blowout_loss]].filter(([, v]) => v).map(([n, v]) => `${n} ${v[k0]} (${v.n}g)`).join(", ");
      if (sTxt) out.push(`  - script (${LBL[k0]}): ${sTxt}`);
      if (p.pp_lines) {
        const ls = Object.entries(p.pp_lines).sort((x, y) => y[1].n - x[1].n).slice(0, 4);
        out.push(`  - PP std lines (over hit): ` + ls.map(([s, r]) => `${LBL[s] ?? s} ${r.overs}/${r.n} (last ${r.last_line})`).join(", "));
      }
      if (p.anomalies.length) out.push(`  - ⚑ ${p.anomalies.join("; ")}`);
    }
    out.push("");
  }
  return out.join("\n");
}
