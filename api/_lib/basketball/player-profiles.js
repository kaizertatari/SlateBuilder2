// NBA player profiles (this season) — every team's starters (most starts in the
// team's last 5 games) + key bench (top-3 bench minutes, ≥5 games, ≥12 mpg).
//
// Pure: buildProfiles(inputs) → artifact; renderProfiles(artifact) → markdown.
// Inputs are the already-loaded stores:
//   box      data/basketball/box/nba-<season>.json   (games[]: traditional + misc + adv + hustle + matchup)
//   players  data/basketball/nba-<season>.json .players   (id → { name, position, group })
//   past     { "2025-26": gamelog store, ... }        (history)
//   tracker  data/nba-team-tracker.json               (team ratings, pace, tags)
//   pregame  data/basketball/pregame/nba-<season>.jsonl rows (spreads + injuries)
//   graded   readGraded({ league: "NBA" })            (PP lines + engine verdicts with outcomes)
//   odds     data/odds.json                           (upcoming spreads, optional)
//   tracking data/basketball/tracking/nba-<season>.json (optional — shot profile, playmaking,
//            rebounding, on/off, lineups, matchups; see nba-tracking.js)
//   trackingHistory  …/tracking/nba-<season>-history.jsonl lines (daily season-to-date
//            snapshots → L5 / L10 touches, potential assists, rebound chances)
//   oddsHistory      readHistory(…/odds-history/nba-<season>.jsonl) (line movement)
//
// Per player: role + archetype, stat line, strengths / weaknesses (percentile
// vs position group), consistency (SD, floor/ceiling) for every PP stat + line
// ladders + last-10 + current-role window (profile-context.js), opportunity
// L5/L10, market record + line movement, injury return, blowout risk (expected
// minutes by spread), with/without every rotation teammate, foul trouble, prop
// record (PP lines + engine picks), schedule load (rest, 3-in-4, travel, time
// zones), tracking (shot zones + shooting luck, touches / potential assists,
// rebound chances, on/off + lineups + primary defenders), trend, splits,
// anomalies, history.
// Read by no rule — a scouting artifact.

import { scheduleLoad } from "./arenas.js";
import { shotProfile, playmaking, rebounding, courtImpact } from "./nba-tracking.js";
import { describeFinding, groupFindings } from "./player-signals.js";
import { PROP_STATS, CORE_STATS, consistency, ladder, ladderAt, statBlock, roleWindow, opportunity, marketRecord, injuryReturn, KEY_MATES, KEY_MATE_MIN_GAMES } from "./profile-context.js";
import { lineMovement } from "./odds-history.js";
export { consistency, ladder, ladderAt };

// DraftKings/ESPN game keys use short forms; "LA" is BOTH Los Angeles teams (resolved per game below).
const ESPN_ABBR = { NY: "NYK", GS: "GSW", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS", PHO: "PHX" };
export const abbr = (x) => ESPN_ABBR[x] ?? x;
const norm = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");
const etDate = (s) => new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
/** Linear-interpolated quantile (q in [0,1]). */
export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
export const fantasy = (r) => r.pts + 1.2 * r.reb + 1.5 * r.ast + 3 * r.stl + 3 * r.blk - r.tov;

// ── tunables ───────────────────────────────────────────────────────────────
export const BLOWOUT_MARGIN = 15;           // final |margin| that counts as a blowout
export const SPREAD_BUCKETS = [0, 4, 8, 12]; // |spread| bucket lower bounds
export const BLOWOUT_SHRINK_K = 4;          // games of prior on a player's blowout/close minutes ratio
export const FOUL_TROUBLE_PF = 5;
const SPLIT_T = 2, MIN_POOL_MPG = 15, MIN_POOL_N = 5;

// ── consistency ────────────────────────────────────────────────────────────
// Every PP stat (profile-context.js PROP_STATS); the report's headline line shows CORE_STATS.
export const CONSISTENCY_STATS = PROP_STATS;

// ── blowout model ──────────────────────────────────────────────────────────
const bucketOf = (absSpread) => { let b = 0; for (let i = 0; i < SPREAD_BUCKETS.length; i++) if (absSpread >= SPREAD_BUCKETS[i]) b = i; return b; };
/** League P(|final margin| ≥ BLOWOUT_MARGIN) by |pregame spread| bucket. games: [{ spread, margin }] (one per game). */
export function fitBlowoutCurve(games) {
  const cnt = SPREAD_BUCKETS.map(() => ({ n: 0, b: 0 }));
  for (const g of games) { const c = cnt[bucketOf(Math.abs(g.spread))]; c.n++; if (Math.abs(g.margin) >= BLOWOUT_MARGIN) c.b++; }
  const all = games.length ? games.filter((g) => Math.abs(g.margin) >= BLOWOUT_MARGIN).length / games.length : 0.3;
  // light shrink (5 games) to the overall rate, then force non-decreasing in |spread|
  const p = cnt.map((c) => (c.b + 5 * all) / (c.n + 5));
  for (let i = 1; i < p.length; i++) p[i] = Math.max(p[i], p[i - 1]);
  return { margin: BLOWOUT_MARGIN, buckets: SPREAD_BUCKETS.map((lo, i) => ({ from: lo, n: cnt[i].n, p_blowout: r3(p[i]) })), overall: r3(all) };
}
export const pBlowout = (curve, spread) => curve.buckets[bucketOf(Math.abs(spread ?? 0))].p_blowout;
/** League blowout/close minutes ratio by role (starter/bench), from player rows. */
export function leagueBlowoutRatios(rowsByPlayer) {
  const acc = { starter: { c: 0, b: 0 }, bench: { c: 0, b: 0 } };
  for (const rows of rowsByPlayer) {
    const close = rows.filter((r) => Math.abs(r.margin) < BLOWOUT_MARGIN), blow = rows.filter((r) => Math.abs(r.margin) >= BLOWOUT_MARGIN);
    if (close.length < 3 || blow.length < 2) continue;
    const role = rows.filter((r) => r.starter).length >= rows.length / 2 ? "starter" : "bench";
    acc[role].c += mean(close.map((r) => r.min)) * blow.length; acc[role].b += mean(blow.map((r) => r.min)) * blow.length;
  }
  return { starter: acc.starter.c ? acc.starter.b / acc.starter.c : 0.85, bench: acc.bench.c ? acc.bench.b / acc.bench.c : 1.1 };
}
/** Player minutes in close vs blowout games (ratio shrunk to his role's league ratio) + expected minutes at spreads. */
export function blowoutRisk(rows, curve, leagueRatio, spreadTonight = null) {
  const close = rows.filter((r) => Math.abs(r.margin) < BLOWOUT_MARGIN), blow = rows.filter((r) => Math.abs(r.margin) >= BLOWOUT_MARGIN);
  const mClose = close.length ? mean(close.map((r) => r.min)) : mean(rows.map((r) => r.min));
  const rawRatio = blow.length && mClose > 0 ? mean(blow.map((r) => r.min)) / mClose : leagueRatio;
  const ratio = (blow.length * rawRatio + BLOWOUT_SHRINK_K * leagueRatio) / (blow.length + BLOWOUT_SHRINK_K);
  const at = (s) => r1(mClose * (1 - pBlowout(curve, s)) + mClose * ratio * pBlowout(curve, s));
  return { close_n: close.length, blowout_n: blow.length, min_close: r1(mClose), min_blowout_raw: blow.length ? r1(mean(blow.map((r) => r.min))) : null,
    ratio: r3(ratio), exp_min: { "0": at(0), "6": at(6), "12": at(12) },
    tonight: spreadTonight == null ? null : { spread: spreadTonight, p_blowout: pBlowout(curve, spreadTonight), exp_min: at(spreadTonight) } };
}

// ── foul trouble ───────────────────────────────────────────────────────────
export function foulTrouble(rows) {
  const ft = rows.filter((r) => r.pf >= FOUL_TROUBLE_PF), rest = rows.filter((r) => r.pf < FOUL_TROUBLE_PF);
  const min = rows.reduce((s, r) => s + r.min, 0);
  return { games: rows.length, trouble_games: ft.length, rate: r3(rows.length ? ft.length / rows.length : NaN), fouled_out: rows.filter((r) => r.pf >= 6).length,
    pf_per36: r1(min ? (36 * rows.reduce((s, r) => s + r.pf, 0)) / min : NaN),
    min_in_trouble: ft.length ? r1(mean(ft.map((r) => r.min))) : null, min_otherwise: rest.length ? r1(mean(rest.map((r) => r.min))) : null };
}

// ── with / without ─────────────────────────────────────────────────────────
const WW_STATS = ["min", "pts", "reb", "ast", "fg3m", "fga", "fant"];
/**
 * Player's averages with vs without each rotation teammate.
 * mates: [{ id, name, window: [firstDate, lastDate] }]; playedIn(game_id, id) → bool.
 * Only games inside the teammate's window (he was on the team) count; needs ≥2 games without.
 */
export function withWithout(rows, mates, playedIn) {
  const out = [];
  for (const m of mates) {
    const inWin = rows.filter((r) => r.date >= m.window[0] && r.date <= m.window[1]);
    const w = inWin.filter((r) => playedIn(r.game_id, m.id)), wo = inWin.filter((r) => !playedIn(r.game_id, m.id));
    if (wo.length < 2 || w.length < 2) continue;
    const d = {};
    for (const k of WW_STATS) d[k] = { with: r1(mean(w.map((r) => r[k]))), without: r1(mean(wo.map((r) => r[k]))) };
    const uw = mean(w.map((r) => r.usg).filter(Number.isFinite)), uwo = mean(wo.map((r) => r.usg).filter(Number.isFinite));
    d.usg = { with: r3(uw), without: r3(uwo) };
    out.push({ id: m.id, name: m.name, n_with: w.length, n_without: wo.length, stats: d, d_fant: r1(d.fant.without - d.fant.with) });
  }
  return out.sort((a, b) => Math.abs(b.d_fant) - Math.abs(a.d_fant));
}

// ── role change ────────────────────────────────────────────────────────────
// Backtest 2026-12-02 (scripts/_tmp-std-filters.mjs, 27 slates, every board line):
//  - bench player (< 20 mpg) with a FRESH rotation absence: goblin OVERs 77.6% vs 70.9% base (both halves);
//    same-group absence + < 24 mpg → 53% of them play 5+ more minutes (21% base)
//  - right after a minutes surge (L3 ≥ +5 mpg) OVERs do WORSE (goblin 66.7%, std 46.9%) — lines catch up
//  - a rotation teammate RETURNING did not hurt consistency ★ goblins (40-4) — shown as information only
export const ROLE_MIN_SHIFT = 5, ROLE_MATE_MPG = 20, ROLE_RETURN_MISSED = 3;
const ROLE_STATS = ["min", "pts", "reb", "ast", "fga", "fant"];
/**
 * rows: player's rows on this team (date order). teamGames: this team's game_ids (date order).
 * mates: [{ id, name, group, rows }] rotation teammates (their rows on this team). statusOf(name) → report status or null.
 * playedIn(game_id, id) → bool.
 */
export function roleChange({ rows, teamGames, mates, group, statusOf, playedIn }) {
  const mpg = mean(rows.map((r) => r.min)), l3 = mean(rows.slice(-3).map((r) => r.min));
  const delta = rows.length >= 6 ? l3 - mpg : NaN;
  const out = { minutes: { mpg: r1(mpg), l3: r1(l3), delta: r1(delta), trend: Math.abs(delta) >= ROLE_MIN_SHIFT ? (delta > 0 ? "up" : "down") : null },
    vacated: [], returning: [], bench_beneficiary: false, summary: [] };
  const last3 = teamGames.slice(-3), avgs = (rs) => Object.fromEntries(ROLE_STATS.map((k) => [k, r1(mean(rs.map((r) => r[k] ?? 0)))]));
  for (const m of mates) {
    const mm = mean(m.rows.map((r) => r.min)); if (m.rows.length < 3 || !(mm >= ROLE_MATE_MPG)) continue;
    const status = statusOf(m.name), outTonight = /out|doubt/i.test(status ?? "");
    if (outTonight && last3.filter((gid) => playedIn(gid, m.id)).length >= 2) out.vacated.push({ id: m.id, name: m.name, mpg: r1(mm), status, same_group: m.group === group });
    let missed = 0; for (let i = teamGames.length - 1; i >= 0 && !playedIn(teamGames[i], m.id); i--) missed++;
    if (!outTonight && missed >= ROLE_RETURN_MISSED) {
      const first = m.rows[0].date, w = rows.filter((r) => playedIn(r.game_id, m.id)), wo = rows.filter((r) => r.date >= first && !playedIn(r.game_id, m.id));
      out.returning.push({ id: m.id, name: m.name, mpg: r1(mm), missed, status: status ?? "not on report", same_group: m.group === group,
        n_with: w.length, n_without: wo.length, with: w.length ? avgs(w) : null, without: wo.length ? avgs(wo) : null });
    }
  }
  out.bench_beneficiary = out.vacated.length > 0 && mpg < 20;
  const last = (n) => n.split(" ").slice(-1)[0];
  if (out.minutes.trend) out.summary.push(`minutes ${out.minutes.trend} ${out.minutes.delta > 0 ? "+" : ""}${out.minutes.delta} (L3 ${out.minutes.l3} vs ${out.minutes.mpg})`);
  for (const v of out.vacated) out.summary.push(`${last(v.name)} out (${v.mpg} mpg${v.same_group ? ", same position" : ""}) — fresh absence`);
  for (const r of out.returning) out.summary.push(`${last(r.name)} back? missed ${r.missed} straight (${r.status})${r.with ? ` — with him ${r.with.min} min / ${r.with.pts} pts / ${r.with.fga} FGA (${r.n_with}g) vs ${r.without?.min ?? "—"} / ${r.without?.pts ?? "—"} / ${r.without?.fga ?? "—"} without (${r.n_without}g)` : " — never played with him"}`);
  if (out.bench_beneficiary) out.summary.push("bench player with a fresh rotation absence (goblin OVERs 77.6% vs 70.9% base)");
  return out;
}

// ── prop record ────────────────────────────────────────────────────────────
const PROP_LABEL = { PRA: "PRA", PR: "Pts+Rebs", PA: "Pts+Asts", RA: "Rebs+Asts" };
/** PP line results + engine record from graded rows (already filtered to this player + season). */
export function propRecord(rows) {
  const lineSeen = new Map(), pickSeen = new Map();
  for (const r of rows) {
    const o = r.outcome; if (!o || o.actual_value == null) continue;
    const stat = r.prop_type.replace(/\s+(OVER|UNDER)$/, ""), date = etDate(r.game_start_time);
    const lk = `${stat}|${r.line}|${r.odds_type}|${date}`;
    if (!lineSeen.has(lk)) lineSeen.set(lk, { stat: PROP_LABEL[stat] ?? stat, line: r.line, odds_type: r.odds_type, actual: o.actual_value, date });
    if (r.verdict && r.verdict !== "SKIP" && !r.pre_filtered && r.tier) {
      const pk = `${stat}|${r.line}|${r.odds_type}|${r.direction}|${date}`;
      if (!pickSeen.has(pk) || r.source !== "build-slate") pickSeen.set(pk, { tier: r.tier, odds_type: r.odds_type, res: o.hit_or_miss });
    }
  }
  const std = [...lineSeen.values()].filter((l) => l.odds_type === "standard");
  const byStat = {};
  for (const l of std) {
    const s = (byStat[l.stat] ??= { n: 0, over: 0, under: 0, push: 0, diff: 0 });
    s.n++; s.diff += l.actual - l.line;
    if (l.actual > l.line) s.over++; else if (l.actual < l.line) s.under++; else s.push++;
  }
  for (const s of Object.values(byStat)) s.diff = r1(s.diff / s.n);
  const picks = [...pickSeen.values()], rec = (ps) => ({ hit: ps.filter((p) => p.res === "hit").length, miss: ps.filter((p) => p.res === "miss").length, push: ps.filter((p) => p.res === "push").length });
  const tiers = {}; for (const t of ["S", "A", "B"]) tiers[t] = rec(picks.filter((p) => p.tier === t));
  const over = std.filter((l) => l.actual > l.line).length, under = std.filter((l) => l.actual < l.line).length;
  return { std_lines: std.length, games: new Set(std.map((l) => l.date)).size, over, under, by_stat: byStat, engine: { ...rec(picks), standard: rec(picks.filter((p) => p.odds_type === "standard")), tiers } };
}

// ── schedule load summary ──────────────────────────────────────────────────
/** Next game's load + how the player has done in each load condition (fantasy per game vs his average). */
export function scheduleSummary(rows, next) {
  const avg = mean(rows.map((r) => r.fant));
  const cond = [["b2b", (r) => r.load?.b2b], ["three_in_four", (r) => r.load?.three_in_four], ["long_travel", (r) => r.load?.miles >= 1000], ["tz_2plus", (r) => r.load && Math.abs(r.load.tz_shift) >= 2], ["road_3plus", (r) => r.load?.road_game_n >= 3]];
  const by = {};
  for (const [k, f] of cond) { const g = rows.filter(f); by[k] = { n: g.length, fant: g.length ? r1(mean(g.map((r) => r.fant))) : null, min: g.length ? r1(mean(g.map((r) => r.min))) : null }; }
  return { next, season_fant: r1(avg), by_condition: by };
}

// ── archetype / percentiles / splits / anomalies (shared with the report) ──
const sum = (rs, k) => rs.reduce((s, r) => s + (r[k] ?? 0), 0);
const wavg = (rs, k) => { const v = rs.filter((r) => r[k] != null); const m = sum(v, "min"); return m ? v.reduce((s, r) => s + r[k] * r.min, 0) / m : NaN; };
export function aggregate(rs) {
  const n = rs.length, min = sum(rs, "min"), per36 = (k) => (36 * sum(rs, k)) / min;
  const fga = sum(rs, "fga"), fta = sum(rs, "fta"), fg3a = sum(rs, "fg3a"), mfga = sum(rs, "m_fga");
  const hus = rs.filter((r) => r.defl != null), husMin = sum(hus, "min");
  return { n, mpg: min / n, starts: rs.filter((r) => r.starter).length,
    ppg: sum(rs, "pts") / n, rpg: sum(rs, "reb") / n, apg: sum(rs, "ast") / n, spg: sum(rs, "stl") / n, bpg: sum(rs, "blk") / n, tpg: sum(rs, "tov") / n, tpm: sum(rs, "fg3m") / n,
    fpg: sum(rs, "fant") / n, pts36: per36("pts"), stl36: per36("stl"), blk36: per36("blk"), fg3a36: per36("fg3a"),
    ts: sum(rs, "pts") / (2 * (fga + 0.44 * fta)), fg3: fg3a >= 20 ? sum(rs, "fg3m") / fg3a : NaN, fg3a_tot: fg3a,
    ftr: fga ? fta / fga : NaN, rate3: fga ? fg3a / fga : NaN, paintShare: sum(rs, "pts") ? sum(rs, "paint") / sum(rs, "pts") : NaN,
    usg: wavg(rs, "usg"), ast_pct: wavg(rs, "ast_pct"), oreb_pct: wavg(rs, "oreb_pct"), dreb_pct: wavg(rs, "dreb_pct"), tov_ratio: wavg(rs, "tov_ratio"),
    defl36: husMin ? (36 * sum(hus, "defl")) / husMin : NaN, cont36: husMin ? (36 * sum(hus, "contests")) / husMin : NaN,
    mfg: mfga >= 60 ? sum(rs, "m_fgm") / mfga : NaN, pm36: (36 * sum(rs, "pm")) / min, pf36: per36("pf") };
}
const METRICS = [ // key, strength label, weakness label, higher-is-better, volume gate
  ["pts36", "scoring volume", "limited scoring", true], ["ts", "efficient scorer", "inefficient scorer", true],
  ["fg3", "3PT shooting", "poor 3PT shooting", true, (s) => s.fg3a_tot >= 20 && s.fg3a36 >= 3], ["fg3a36", "3PT volume", null, true],
  ["ftr", "gets to the line", "rarely gets to the line", true], ["ast_pct", "playmaking", "little playmaking", true],
  ["tov_ratio", "ball security", "turnover-prone", false, (s) => s.usg >= 0.15], ["oreb_pct", "offensive rebounding", null, true],
  ["dreb_pct", "defensive rebounding", "weak defensive rebounding", true], ["stl36", "steals / hands", null, true], ["blk36", "shot blocking", null, true],
  ["defl36", "deflections (active hands)", "few deflections", true], ["cont36", "contests shots", "few contests", true],
  ["mfg", "tough on-ball defender (FG% allowed)", "opponents shoot well vs him", false], ["pm36", "team wins his minutes (+/-)", "team loses his minutes (+/-)", true],
  ["pf36", null, "foul-prone", false],
];
export function archetype(s, group) {
  const tags = [];
  if (s.usg >= 0.28 && s.ast_pct >= 0.28) tags.push("primary creator");
  else if (s.usg >= 0.26) tags.push("lead scorer");
  else if (s.usg >= 0.21) tags.push("secondary scorer");
  if (!tags.includes("primary creator") && s.ast_pct >= 0.24) tags.push(s.usg >= 0.21 ? "secondary playmaker" : "connector / playmaker");
  if (s.rate3 >= 0.5 && s.fg3a36 >= 6) tags.push(group === "big" ? "stretch big" : "volume 3PT shooter");
  if (s.paintShare >= 0.55 && group !== "big") tags.push("rim attacker");
  if (s.blk36 >= 1.8) tags.push("rim protector");
  if ((s.dreb_pct >= 0.25 || s.oreb_pct >= 0.1) && group === "big") tags.push("glass cleaner");
  if ((s.stl36 >= 1.6 || s.defl36 >= 3.5) && s.usg < 0.21) tags.push("perimeter defender");
  if (s.usg < 0.16 && !tags.length) tags.push("low-usage role player");
  return tags.length ? tags : ["rotation player"];
}
function tstat(a, b) {
  if (a.length < 3 || b.length < 3) return 0;
  const s = Math.sqrt(((a.length - 1) * sd(a) ** 2 + (b.length - 1) * sd(b) ** 2) / (a.length + b.length - 2)) || 1;
  return (mean(a) - mean(b)) / (s * Math.sqrt(1 / a.length + 1 / b.length));
}
const tsOf = (rs) => sum(rs, "pts") / (2 * (sum(rs, "fga") + 0.44 * sum(rs, "fta")));
const pc = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "—"), f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : "—");
const SPLIT_STATS = [["pts", "pts"], ["reb", "reb"], ["ast", "ast"], ["fg3m", "3PM"], ["fant", "fantasy"], ["min", "min"]];
function splitFindings(rows, splits) {
  const out = [];
  for (const [key, fa, fb, la, lb] of splits) {
    const A = rows.filter(fa), B = rows.filter(fb);
    if (A.length < 3 || B.length < 3) continue;
    for (const [k, lab] of SPLIT_STATS) {
      if (key === "close" && k !== "min" && k !== "fant") continue;
      const a = A.map((r) => r[k]), b = B.map((r) => r[k]), t = tstat(a, b), ma = mean(a), mb = mean(b);
      if (Math.abs(t) < SPLIT_T || Math.abs(ma - mb) / Math.max(1, (ma + mb) / 2) < (k === "min" ? 0.1 : 0.2)) continue;
      let why = "", cause = "minutes";
      if (k !== "min") {
        const mA = mean(A.map((r) => r.min)), mB = mean(B.map((r) => r.min));
        const rA = sum(A, k) / sum(A, "min"), rB = sum(B, k) / sum(B, "min");
        const minShare = Math.abs(mA - mB) / Math.max(mA, mB), rateShare = Math.abs(rA - rB) / Math.max(rA, rB, 1e-9);
        const uA = mean(A.map((r) => r.usg).filter(Number.isFinite)), uB = mean(B.map((r) => r.usg).filter(Number.isFinite));
        cause = minShare > rateShare ? "minutes" : "rate";
        why = cause === "minutes" ? `minutes-driven (${f1(mA)} vs ${f1(mB)} mpg)` : `per-minute change (${(36 * rA).toFixed(1)} vs ${(36 * rB).toFixed(1)} per 36${Number.isFinite(uA) && Math.abs(uA - uB) >= 0.025 ? `; usage ${pc(uA)} vs ${pc(uB)}` : ""})`;
        if ((k === "pts" || k === "fant") && Math.abs(tsOf(A) - tsOf(B)) >= 0.06) why += `; TS ${pc(tsOf(A))} vs ${pc(tsOf(B))}`;
      }
      out.push({ split: key, stat: k, t: r1(Math.abs(t)), cause, text: `${lab} ${f1(ma)} ${la} (${A.length}g) vs ${f1(mb)} ${lb} (${B.length}g)${why ? ` — ${why}` : ""}` });
    }
  }
  return out.sort((x, y) => y.t - x.t);
}

// ── build ──────────────────────────────────────────────────────────────────
/**
 * Resolve an odds-feed team code on a date. "LA" → whichever of LAL / LAC met `otherRaw` that day in the box
 * scores (past games) or in `matchups` (`${date}|${team}` → opponent, e.g. from the PrizePicks board) for
 * upcoming games; null when it can't be told apart.
 */
export function resolveTeam(raw, otherRaw, date, { games = [], matchups = new Map() } = {}) {
  if (raw !== "LA") return abbr(raw);
  const other = otherRaw === "LA" ? null : abbr(otherRaw);
  if (!other) return null;
  const g = games.find((x) => x.date === date && x.teams[other] && (x.teams.LAL || x.teams.LAC));
  if (g) return g.teams.LAL ? "LAL" : "LAC";
  const m = matchups.get(`${date}|${other}`);
  return m === "LAL" || m === "LAC" ? m : null;
}

// Multi-season pregame signals (scripts/build-nba-player-signals.mjs): strong + notable findings only.
function signalsFor(art, id) {
  const s = art?.players?.[String(id)];
  return s ? { seasons: art.seasons, games: s.games, per_season: s.per_season, findings: s.findings } : null;
}
function signalLines(sg) {
  if (!sg) return ["- **Signals (multi-season):** not computed (needs ≥8 g and ≥20 mpg this season, ≥60 g across the stored seasons)"];
  if (!sg.findings.length) return [`- **Signals (multi-season, ${sg.games} g):** no lead beats his shuffled bar in every season`];
  return [`- **Signals (multi-season, ${sg.games} g):**`, ...groupFindings(sg.findings).map((g) => `  - ${describeFinding(g)}`)];
}

export function buildProfiles({ box, players: plMeta = {}, past = {}, tracker, pregame = [], graded = [], odds = null, tracking = null, trackingHistory = [], oddsHistory = [], matchups = new Map(), signals = null, now = new Date() }) {
  const games = [...box.games].sort((a, b) => a.date.localeCompare(b.date));
  const res = (raw, other, date) => resolveTeam(raw, other, date, { games, matchups });
  const T = tracker.teams, teams = Object.keys(T);
  const rankBy = (f, desc) => Object.fromEntries([...teams].sort((a, b) => (desc ? f(b) - f(a) : f(a) - f(b))).map((t, i) => [t, i + 1]));
  const defRank = rankBy((t) => T[t].defense.drtg, false), paceRank = rankBy((t) => T[t].offense.pace, true);

  const spread = new Map();
  for (const snap of pregame) for (const g of snap.games ?? []) {
    if (g.home_spread == null) continue;
    const d = etDate(g.start_time), h = res(g.home, g.away, d), a = res(g.away, g.home, d);
    if (h) spread.set(`${d}|${h}`, g.home_spread);
    if (a) spread.set(`${d}|${a}`, -g.home_spread);
  }
  const injNow = new Map();
  for (const t of pregame.at(-1)?.injuries ?? []) for (const i of t.injuries ?? []) injNow.set(norm(i.player), { status: i.status, detail: i.detail ? i.detail.split(/(?<=\.)\s/)[0] : "" });
  const upcoming = new Map(); // team → { spread, opp, start }
  for (const g of Object.values(odds?.games ?? {})) {
    if (g.home_spread == null || Date.parse(g.start_time) < now.getTime()) continue;
    const d = etDate(g.start_time), h = res(g.home, g.away, d), a = res(g.away, g.home, d);
    if (!h || !a) continue;
    if (!upcoming.has(h) || g.start_time < upcoming.get(h).start) upcoming.set(h, { spread: g.home_spread, opp: a, start: g.start_time, home: true, venue: h });
    if (!upcoming.has(a) || g.start_time < upcoming.get(a).start) upcoming.set(a, { spread: -g.home_spread, opp: h, start: g.start_time, home: false, venue: h });
  }

  const teamDates = new Map(), played = new Map(), gameSpread = [];
  for (const g of games) for (const t of Object.keys(g.teams)) {
    (teamDates.get(t) ?? teamDates.set(t, []).get(t)).push(g.date);
    played.set(`${g.game_id}|${t}`, new Set(g.players.filter((p) => p.team === t && p.min > 0).map((p) => p.id)));
    if (g.teams[t].home) { const s = spread.get(`${g.date}|${t}`); if (s != null) gameSpread.push({ spread: s, margin: g.teams[t].totals.pts - g.teams[g.teams[t].opp].totals.pts }); }
  }
  const loads = new Map(); // team → Map(date → load), incl. the next game
  for (const t of teamDates.keys()) {
    const gs = games.filter((g) => g.teams[t]).map((g) => ({ date: g.date, home: g.teams[t].home, venue: g.teams[t].home ? t : g.teams[t].opp }));
    const up = upcoming.get(t);
    loads.set(t, scheduleLoad(t, gs, up ? { date: etDate(up.start), home: up.home, venue: up.venue } : null));
  }
  const restOf = (t, d) => { const ds = teamDates.get(t), i = ds.indexOf(d); return i > 0 ? Math.round((Date.parse(d) - Date.parse(ds[i - 1])) / 864e5) - 1 : null; };

  const P = new Map();
  for (const g of games) for (const p of g.players) {
    if (!(p.min > 0)) continue;
    const tm = g.teams[p.team], op = g.teams[p.opp];
    const row = { date: g.date, game_id: g.game_id, team: p.team, opp: p.opp, home: tm.home, starter: !!p.starter, min: p.min,
      pts: p.pts, reb: p.reb, oreb: p.oreb, dreb: p.dreb, ast: p.ast, stl: p.stl, blk: p.blk, tov: p.tov, pf: p.pf, fgm: p.fgm, fga: p.fga,
      fg3m: p.fg3m, fg3a: p.fg3a, ftm: p.ftm, fta: p.fta, pm: p.pm ?? 0, margin: tm.totals.pts - op.totals.pts,
      usg: p.adv?.usg, ast_pct: p.adv?.ast_pct, oreb_pct: p.adv?.oreb_pct, dreb_pct: p.adv?.dreb_pct, tov_ratio: p.adv?.tov_ratio,
      paint: p.misc?.pts_paint ?? null, defl: p.hustle?.deflections ?? null, contests: p.hustle?.contests ?? null,
      m_fgm: p.matchup?.m_fgm ?? 0, m_fga: p.matchup?.m_fga ?? 0, rest: restOf(p.team, g.date), load: loads.get(p.team)?.get(g.date) ?? null, spread: spread.get(`${g.date}|${p.team}`) ?? null };
    row.fant = fantasy(row); row.pra = row.pts + row.reb + row.ast;
    row.pr = row.pts + row.reb; row.pa = row.pts + row.ast; row.ra = row.reb + row.ast; row.bs = row.blk + row.stl;
    if (!P.has(p.id)) P.set(p.id, { id: p.id, name: p.name, rows: [] });
    P.get(p.id).rows.push(row);
  }
  const groupOf = (id) => ({ G: "guard", W: "wing", B: "big" })[plMeta[id]?.group] ?? "wing";
  for (const p of P.values()) { p.s = aggregate(p.rows); p.group = groupOf(p.id); p.team = p.rows.at(-1).team; }
  const pool = [...P.values()].filter((p) => p.s.n >= MIN_POOL_N && p.s.mpg >= MIN_POOL_MPG);
  const pctile = (p, key, hi) => {
    const vals = pool.filter((q) => q.group === p.group && Number.isFinite(q.s[key])).map((q) => q.s[key]), v = p.s[key];
    if (!Number.isFinite(v) || vals.length < 10) return null;
    return vals.filter((x) => (hi ? x < v : x > v)).length / vals.length;
  };

  const curve = fitBlowoutCurve(gameSpread);
  const ratios = leagueBlowoutRatios([...P.values()].map((p) => p.rows));
  const seasonStart = games[0]?.date ?? "0000";
  const gradedBy = new Map();
  for (const r of graded) {
    if (r.league !== "NBA" || r.nba_id == null || !r.game_start_time || etDate(r.game_start_time) < seasonStart) continue;
    (gradedBy.get(String(r.nba_id)) ?? gradedBy.set(String(r.nba_id), []).get(String(r.nba_id))).push(r);
  }
  const nameOf = (id) => P.get(id)?.name ?? plMeta[id]?.name ?? String(id);
  const windowOf = (id, team) => {
    const rs = P.get(id).rows.filter((r) => r.team === team);
    return [rs[0].date, P.get(id).team === team ? "9999-12-31" : rs.at(-1).date];
  };

  // tracking snapshots per player: [{ date, gp, touches, … }] (one per day)
  const trkHist = new Map();
  for (const ln of trackingHistory) {
    const rec = typeof ln === "string" ? JSON.parse(ln) : ln, fi = rec.fields ?? [];
    for (const row of rec.rows ?? []) { const o = { date: rec.date }; fi.forEach((k, i) => { o[k] = row[i]; }); if (o.gp != null) (trkHist.get(String(o.id)) ?? trkHist.set(String(o.id), []).get(String(o.id))).push(o); }
  }
  const tp = tracking?.players ?? {};
  const rosterOf = (t) => new Set(Object.values(tp).filter((q) => q.team === t).map((q) => q.id));
  const trackingFor = (id, opp) => {
    const rec = tp[String(id)]; if (!rec || !tracking) return null;
    return { as_of: tracking.fetched_at, gp: rec.gp, shot: shotProfile(rec, tracking.league), playmaking: playmaking(rec, tracking.league),
      rebounding: rebounding(rec, tracking.league), court: courtImpact(rec, { oppRoster: opp ? rosterOf(opp) : null }), opp: opp ?? null };
  };
  const outTeams = {}, outPlayers = {};
  for (const team of [...teams].sort()) {
    if (!teamDates.has(team)) continue;
    const last5 = games.filter((g) => g.teams[team]).slice(-5).map((g) => g.game_id);
    const roster = [...P.values()].filter((p) => p.team === team);
    const startsL5 = (p) => p.rows.filter((r) => r.starter && last5.includes(r.game_id)).length;
    const starters = roster.filter((p) => startsL5(p) > 0).sort((a, b) => startsL5(b) - startsL5(a) || b.s.starts - a.s.starts || b.s.mpg - a.s.mpg).slice(0, 5);
    const bench = roster.filter((p) => !starters.includes(p) && p.s.n >= 5 && p.s.mpg >= 12).sort((a, b) => b.s.mpg - a.s.mpg).slice(0, 3);
    const rotation = [...P.values()].filter((p) => p.rows.some((r) => r.team === team) && p.rows.filter((r) => r.team === team).length >= 5 && mean(p.rows.filter((r) => r.team === team).map((r) => r.min)) >= 10);
    const usgRank = roster.filter((p) => p.s.n >= 3 && p.s.mpg >= 12).sort((a, b) => b.s.usg - a.s.usg);
    const keyIds = [...starters].sort((a, b) => b.s.usg * b.s.mpg - a.s.usg * a.s.mpg).slice(0, 3).map((p) => p.id);
    const playedIn = (gid, id) => played.get(`${gid}|${team}`)?.has(id) ?? false;
    const teamGameIds = games.filter((g) => g.teams[team]).map((g) => g.game_id);
    const teamGameList = games.filter((g) => g.teams[team]).map((g) => ({ game_id: g.game_id, date: g.date }));
    const roleRank = rotation.map((m) => ({ id: m.id, name: m.name, rs: m.rows.filter((r) => r.team === team) })).filter((m) => m.rs.length >= KEY_MATE_MIN_GAMES)
      .map((m) => { const g = aggregate(m.rs); return { id: m.id, name: m.name, load: (Number.isFinite(g.usg) ? g.usg : 0.2) * g.mpg }; }).sort((x, y) => y.load - x.load);
    const roleMates = (self) => roleRank.filter((m) => m.id !== self.id).slice(0, KEY_MATES).map(({ id, name }) => ({ id, name }));
    const mates = (self) => rotation.filter((m) => m.id !== self.id).map((m) => ({ id: m.id, name: m.name, window: windowOf(m.id, team) }));
    const up = upcoming.get(team) ?? null;

    // usage absorption: when a rotation player sits, who gains the most FGA
    const absorption = [];
    for (const m of rotation) {
      const gains = [];
      for (const q of roster) {
        if (q.id === m.id || q.s.n < 5) continue;
        const ww = withWithout(q.rows.filter((r) => r.team === team), [{ id: m.id, name: m.name, window: windowOf(m.id, team) }], playedIn)[0];
        if (ww) gains.push({ name: q.name, d_fga: r1(ww.stats.fga.without - ww.stats.fga.with), d_pts: r1(ww.stats.pts.without - ww.stats.pts.with), d_min: r1(ww.stats.min.without - ww.stats.min.with), n_without: ww.n_without });
      }
      if (gains.length) absorption.push({ out: m.name, n_without: Math.max(...gains.map((g) => g.n_without)), top: gains.sort((a, b) => b.d_fga - a.d_fga).slice(0, 3) });
    }

    outTeams[team] = { record: T[team].record, ortg: r1(T[team].offense.ortg), drtg: r1(T[team].defense.drtg), def_rank: defRank[team], pace: r1(T[team].offense.pace), pace_rank: paceRank[team],
      offense_tags: T[team].offense_tags ?? [], defense_tags: T[team].defense_tags ?? [], next_game: up ? { ...up, load: loads.get(team)?.get(etDate(up.start)) ?? null } : null,
      starters: starters.map((p) => p.id), bench: bench.map((p) => p.id), usage_absorption: absorption.sort((a, b) => b.n_without - a.n_without) };

    for (const [label, list] of [["starter", starters], ["bench", bench]]) for (const p of list) {
      const s = p.s, rows = p.rows, inj = injNow.get(norm(p.name)) ?? null;
      const strengths = [], weaknesses = [];
      for (const [k, sl, wl, hi, gate] of METRICS) {
        if (gate && !gate(s)) continue;
        const q = pctile(p, k, hi); if (q == null) continue;
        if (q >= 0.8 && sl) strengths.push({ metric: k, label: sl, pct: Math.round(q * 100) });
        if (q <= 0.2 && wl) weaknesses.push({ metric: k, label: wl, pct: Math.round(q * 100) });
      }
      strengths.sort((a, b) => b.pct - a.pct); weaknesses.sort((a, b) => a.pct - b.pct);
      const l5 = aggregate(rows.slice(-5)), trend = [];
      if (Math.abs(l5.mpg - s.mpg) >= 3) trend.push(`minutes ${l5.mpg > s.mpg ? "up" : "down"} (L5 ${f1(l5.mpg)} vs ${f1(s.mpg)})`);
      if (Math.abs(l5.ppg - s.ppg) >= Math.max(3, 0.2 * s.ppg)) trend.push(`scoring ${l5.ppg > s.ppg ? "up" : "down"} (L5 ${f1(l5.ppg)} vs ${f1(s.ppg)})`);
      if (Number.isFinite(l5.usg) && Math.abs(l5.usg - s.usg) >= 0.03) trend.push(`usage ${pc(l5.usg)} L5 vs ${pc(s.usg)}`);
      if (Math.abs(l5.ts - s.ts) >= 0.06 && l5.ppg >= 8) trend.push(`shooting ${l5.ts > s.ts ? "hot" : "cold"} (TS ${pc(l5.ts)} L5 vs ${pc(s.ts)})`);

      const ww = withWithout(rows.filter((r) => r.team === team), mates(p), (gid, id) => playedIn(gid, id));
      const role_change = roleChange({ rows: rows.filter((r) => r.team === team), teamGames: teamGameIds, group: p.group, playedIn,
        mates: [...P.values()].filter((m) => m.id !== p.id && m.team === team && m.rows.filter((r) => r.team === team).length >= 3).map((m) => ({ id: m.id, name: m.name, group: m.group, rows: m.rows.filter((r) => r.team === team) })),
        statusOf: (n) => injNow.get(norm(n))?.status ?? null });
      const keyMates = keyIds.filter((id) => id !== p.id);
      const splits = splitFindings(rows, [
        ["home", (r) => r.home, (r) => !r.home, "home", "away"],
        ["rest", (r) => r.rest === 0, (r) => r.rest >= 1, "back-to-back", "rested"],
        ["def", (r) => defRank[r.opp] <= 10, (r) => defRank[r.opp] >= 21, "vs top-10 defenses", "vs bottom-10 defenses"],
        ["pace", (r) => paceRank[r.opp] <= 10, (r) => paceRank[r.opp] >= 21, "vs fast teams", "vs slow teams"],
        ["fav", (r) => r.spread != null && r.spread <= -5, (r) => r.spread != null && r.spread >= 5, "favored by 5+", "underdog by 5+"],
        ["close", (r) => Math.abs(r.margin) <= 8, (r) => Math.abs(r.margin) >= BLOWOUT_MARGIN, "close games (≤8)", `blowouts (${BLOWOUT_MARGIN}+)`],
        ["start", (r) => r.starter, (r) => !r.starter, "starting", "off the bench"],
        ["3in4", (r) => r.load?.three_in_four, (r) => r.load && !r.load.three_in_four, "3rd game in 4 nights", "otherwise"],
        ["travel", (r) => r.load?.miles >= 1000, (r) => r.load && r.load.miles < 300, "after 1000+ mi travel", "after <300 mi"],
        ["tz", (r) => r.load && Math.abs(r.load.tz_shift) >= 2, (r) => r.load && r.load.tz_shift === 0, "2+ time zones moved", "same time zone"],
      ]).slice(0, 4);

      const f = rows.map((r) => r.fant), fm = mean(f), fs = sd(f), mm = mean(rows.map((r) => r.min)), anomalies = [];
      for (const r of rows) {
        const z = (r.fant - fm) / (fs || 1); if (Math.abs(z) < 1.8) continue;
        const why = [];
        if (r.min <= mm - 7) why.push(`only ${Math.round(r.min)} min${r.pf >= FOUL_TROUBLE_PF ? ` (foul trouble, ${r.pf} PF)` : Math.abs(r.margin) >= 20 ? ` (blowout ${r.margin > 0 ? "+" : ""}${r.margin})` : r.min <= mm / 2 ? " (left early — possible injury)" : ""}`);
        else if (r.min >= mm + 6) why.push(`${Math.round(r.min)} min${Math.abs(r.margin) <= 5 ? " (close game / OT)" : ""}`);
        if (r.fga >= 6) { const ts = r.pts / (2 * (r.fga + 0.44 * r.fta)); if (Math.abs(ts - s.ts) >= 0.12) why.push(`shot ${r.fgm}/${r.fga}${r.fg3a >= 4 ? `, ${r.fg3m}/${r.fg3a} 3PT` : ""} (TS ${pc(ts)})`); }
        if (r.usg != null && Number.isFinite(s.usg) && Math.abs(r.usg - s.usg) >= 0.06) why.push(`usage ${pc(r.usg)} vs ${pc(s.usg)} avg`);
        const missing = keyMates.filter((id) => !playedIn(r.game_id, id)).map((id) => nameOf(id).split(" ").slice(-1)[0]);
        if (missing.length) why.push(`without ${missing.join(", ")}`);
        if (z > 0 && r.reb >= s.rpg + 5) why.push(`${r.reb} reb`);
        if (z > 0 && r.ast >= s.apg + 5) why.push(`${r.ast} ast`);
        why.push(`vs ${r.opp} (D #${defRank[r.opp]})`);
        anomalies.push({ date: r.date, opp: r.opp, z: r1(z), text: `${r.date} vs ${r.opp}: ${r.pts}/${r.reb}/${r.ast} in ${Math.round(r.min)} min, fantasy ${r.fant.toFixed(1)} (${z > 0 ? "+" : ""}${z.toFixed(1)} SD) — ${why.join("; ")}` });
      }
      anomalies.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));

      const history = [];
      for (const [season, d] of Object.entries(past)) {
        const rs = d.rows.filter((r) => String(r.player_id) === String(p.id) && r.min > 0);
        if (!rs.length) continue;
        const tc = {}; for (const r of rs) tc[r.team] = (tc[r.team] ?? 0) + 1;
        const n = rs.length, av = (k) => rs.reduce((a, r) => a + (r[k] ?? 0), 0) / n;
        history.push({ season, games: n, team: Object.entries(tc).sort((a, b) => b[1] - a[1]).map(([t]) => t).join("/"), mpg: r1(av("min")), ppg: r1(av("pts")), rpg: r1(av("reb")), apg: r1(av("ast")), tpm: r1(av("fg3m")),
          ts: r3(rs.reduce((a, r) => a + (r.pts ?? 0), 0) / (2 * (rs.reduce((a, r) => a + (r.fga ?? 0), 0) + 0.44 * rs.reduce((a, r) => a + (r.fta ?? 0), 0)))) });
      }
      history.sort((a, b) => b.season.localeCompare(a.season));
      const lastSeason = history[0], change = [];
      if (!history.length) change.push("no NBA history in our data (rookie or new)");
      else {
        if (!lastSeason.team.split("/").includes(team)) change.push(`new team (was ${lastSeason.team})`);
        if (Math.abs(s.mpg - lastSeason.mpg) >= 4) change.push(`minutes ${s.mpg > lastSeason.mpg ? "+" : ""}${f1(s.mpg - lastSeason.mpg)} vs ${lastSeason.season}`);
        if (Math.abs(s.ppg - lastSeason.ppg) >= 4) change.push(`scoring ${s.ppg > lastSeason.ppg ? "+" : ""}${f1(s.ppg - lastSeason.ppg)} vs ${lastSeason.season}`);
        if (Number.isFinite(lastSeason.ts) && Math.abs(s.ts - lastSeason.ts) >= 0.05) change.push(`TS ${s.ts > lastSeason.ts ? "up" : "down"} ${Math.round(Math.abs(s.ts - lastSeason.ts) * 100)} pts vs ${lastSeason.season}`);
      }

      const role = label === "starter" ? "starter" : "bench";
      outPlayers[p.id] = {
        id: p.id, name: p.name, team, label, group: p.group, injury: inj,
        role: { starts: s.starts, games: s.n, mpg: r1(s.mpg), usg: r3(s.usg), usg_rank: usgRank.indexOf(p) + 1, archetype: archetype(s, p.group) },
        season: { ppg: r1(s.ppg), rpg: r1(s.rpg), apg: r1(s.apg), tpm: r1(s.tpm), spg: r1(s.spg), bpg: r1(s.bpg), tpg: r1(s.tpg), fpg: r1(s.fpg), ts: r3(s.ts), fg3: r3(s.fg3), fg3a36: r1(s.fg3a36), ftr: r3(s.ftr),
          ast_pct: r3(s.ast_pct), oreb_pct: r3(s.oreb_pct), dreb_pct: r3(s.dreb_pct), pm36: r1(s.pm36) },
        strengths: strengths.slice(0, 4), weaknesses: weaknesses.slice(0, 3), trend,
        consistency: Object.fromEntries(CONSISTENCY_STATS.map(([k]) => [k, consistency(rows.map((r) => r[k]).filter(Number.isFinite))])),
        ladder: statBlock(rows).ladder,
        last10: statBlock(rows.slice(-10), { withLadder: false }).consistency,
        role_window: roleWindow({ rows: rows.filter((r) => r.team === team), allRows: rows, team, teamGames: teamGameList, mates: roleMates(p), playedIn }),
        opportunity: opportunity(rows, trkHist.get(String(p.id)) ?? []),
        market: { record: marketRecord(gradedBy.get(String(p.id)) ?? []), movement: lineMovement(oddsHistory, p.name, rows, now) },
        availability: injuryReturn({ id: p.id, name: p.name, rows: rows.filter((r) => r.team === team), teamGames: teamGameList, playedIn, captures: pregame, status: inj }),
        blowout: blowoutRisk(rows, curve, ratios[role], up?.spread ?? null),
        foul_trouble: foulTrouble(rows),
        with_without: ww.slice(0, 6), role_change,
        prop_record: propRecord(gradedBy.get(String(p.id)) ?? []),
        schedule: scheduleSummary(rows, up ? loads.get(team)?.get(etDate(up.start)) ?? null : null),
        tracking: trackingFor(p.id, up?.opp),
        splits, anomalies: anomalies.slice(0, 4), history, change,
        signals: signalsFor(signals, p.id),
      };
    }
  }
  return { built_at: now.toISOString(), through: games.at(-1)?.date ?? null, games: games.length, blowout_curve: curve, blowout_ratios: { starter: r3(ratios.starter), bench: r3(ratios.bench) },
    injuries_as_of: pregame.at(-1)?.captured_at ?? null, teams: outTeams, players: outPlayers };
}

// ── markdown report ────────────────────────────────────────────────────────
const sgn = (x) => (x > 0 ? `+${x}` : `${x}`);
const ord = (n) => `${n}${[11, 12, 13].includes(n % 100) ? "th" : ({ 1: "st", 2: "nd", 3: "rd" })[n % 10] ?? "th"}`;
const loadTxt = (l) => [l.rest == null ? "first game" : l.b2b ? "BACK-TO-BACK" : `${l.rest} day${l.rest === 1 ? "" : "s"} rest`, l.three_in_four ? "3rd in 4 nights" : null,
  l.four_in_six ? "4th in 6" : null, l.miles ? `${l.miles} mi travel` : "no travel", l.tz_shift ? `${l.tz_shift > 0 ? "+" : ""}${l.tz_shift}h time zone` : null, l.road_game_n >= 2 ? `road game #${l.road_game_n}` : null].filter(Boolean).join(", ");
function scheduleLines(sc) {
  if (!sc) return [];
  const lab = { b2b: "back-to-backs", three_in_four: "3-in-4", long_travel: "after 1000+ mi", tz_2plus: "after 2+ time zones", road_3plus: "road game 3+" };
  const parts = Object.entries(sc.by_condition).filter(([, v]) => v.n >= 2).map(([k, v]) => `${lab[k]} ${v.fant} fantasy / ${v.min} min (${v.n}g)`);
  return [`- **Schedule load:** ${sc.next ? `next game — ${loadTxt(sc.next)}` : "no upcoming game in the odds file"} · season fantasy ${sc.season_fant}${parts.length ? `; ${parts.join(", ")}` : ""}`];
}
const zp = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`);
function trackingLines(t) {
  if (!t) return ["- **Tracking:** no stats.nba.com tracking row"];
  const L = [], sh = t.shot, pm = t.playmaking, rb = t.rebounding, c = t.court;
  if (sh) {
    L.push(`- **Shot profile:** ${sh.fga_pg} FGA/g — rim ${zp(sh.share.ra)} (${zp(sh.fg.ra)}), paint ${zp(sh.share.paint)} (${zp(sh.fg.paint)}), mid ${zp(sh.share.mid)} (${zp(sh.fg.mid)}), corner 3 ${zp(sh.corner3_share)}, above-break 3 ${zp(sh.share.atb3)} (${zp(sh.fg.atb3)})` +
      `${sh.catch_shoot ? ` · catch-and-shoot ${sh.catch_shoot.fga} FGA/g (eFG ${zp(sh.catch_shoot.efg)})` : ""}${sh.pull_up ? `, pull-up ${sh.pull_up.fga} (eFG ${zp(sh.pull_up.efg)})` : ""}${sh.open_share != null ? ` · ${zp(sh.open_share)} of shots open (4+ ft)` : ""}`);
    L.push(`  - shooting luck: eFG ${zp(sh.efg)} vs ${zp(sh.xefg)} expected from locations${sh.fg3 != null ? `; 3P ${zp(sh.fg3)} vs ${zp(sh.xfg3)} expected from defender distance` : ""}${sh.flags.length ? ` — ⚠ ${sh.flags.join("; ")}` : " — in line with shot quality"}`);
  }
  if (pm) L.push(`- **Playmaking volume:** ${pm.touches} touches, ${pm.time_of_poss} min of possession, ${pm.sec_per_touch}s / ${pm.drib_per_touch} dribbles per touch, ${pm.drives} drives (${pm.drive_pts} pts, ${pm.drive_ast} ast) · ${pm.potential_ast} potential ast → ${pm.ast} ast (${zp(pm.conversion)} converted; expected ${pm.x_ast}${pm.ast_luck != null && Math.abs(pm.ast_luck) >= 0.8 ? ` — ${pm.ast_luck > 0 ? "teammates hitting above normal, assists may dip" : "teammates missing, assists should rise"}` : ""})`);
  if (rb) L.push(`- **Rebound chances:** ${rb.chances} chances/g → ${rb.reb} reb (${zp(rb.conversion)}; expected ${rb.x_reb}), ${zp(rb.contested_share)} contested, ${rb.deferred} deferred to teammates, avg ${rb.avg_dist} ft${rb.reb_luck != null && Math.abs(rb.reb_luck) >= 1 ? ` — ${rb.reb_luck > 0 ? "beating his chance rate" : "under his chance rate"}` : ""}`);
  if (c) {
    L.push(`- **On/off:** team net ${c.on?.net ?? "—"} with him (${c.on?.min ?? 0} min) vs ${c.off?.net ?? "—"} without (${c.off?.min ?? 0} min)${c.net_diff != null ? ` → ${c.net_diff > 0 ? "+" : ""}${c.net_diff}` : ""}${c.lineups.length ? ` · top lineups: ${c.lineups.map((l) => `${l.names} ${l.min} min, net ${l.net}`).join(" | ")}` : ""}`);
    L.push(`- **Matchups:** most guarded by ${c.defenders.map((d) => `${d.name} ${zp(d.share)} of poss (${d.pts} pts, ${d.fgm}/${d.fga})`).join(", ") || "—"}` +
      `${t.opp ? ` · vs ${t.opp}: ${c.vs_opp.length ? c.vs_opp.map((d) => `${d.name} ${zp(d.share_vs_team)} (${d.gp}g, ${d.pts} pts, ${d.fgm}/${d.fga})`).join(", ") : "no meetings this season"}` : ""}` +
      `${c.guarded.length ? ` · he guards most: ${c.guarded.map((g) => `${g.name} (${g.pts} pts, ${g.fgm}/${g.fga})`).join(", ")}` : ""}`);
  }
  return L;
}
// consistency (every PP stat), line ladder, last-10 / current-role windows, opportunity, market, availability
const LAB = Object.fromEntries(PROP_STATS);
const cons = (c, ks) => ks.filter((k) => c[k]?.n).map((k) => `${LAB[k]} ${c[k].mean} ± ${c[k].sd}, median ${c[k].median} (${c[k].floor}–${c[k].ceiling})`).join(" · ");
// highest line he cleared in ≥85% (≈ goblin break-even) / ≥75% / ≥57.7% (standard break-even) of games
const LADDER_LEVELS = [[0.85, "85%"], [0.75, "75%"], [0.577, "58%"]];
const ladderTxt = (l) => {
  if (!l) return "";
  const pts = l.over.map((v, i) => [l.from + i, v]);
  return LADDER_LEVELS.map(([th, lab]) => { const top = pts.filter(([, v]) => v >= th).at(-1); return top ? `≥${lab} up to ${top[0]} (${Math.round(top[1] * 100)}%)` : null; }).filter(Boolean).join(", ");
};
function contextLines(p, c) {
  const OTHER = PROP_STATS.map(([k]) => k).filter((k) => !CORE_STATS.includes(k));
  const L = [`- **Consistency (avg ± SD, median, 10th–90th pct game):** ${cons(c, CORE_STATS)}`, `  - other PP stats: ${cons(c, OTHER)}`];
  const lad = CORE_STATS.filter((k) => k !== "min" && p.ladder?.[k]).map((k) => `${LAB[k]} ${ladderTxt(p.ladder[k])}`).filter((x) => /%/.test(x));
  if (lad.length) L.push(`- **Line ladder (highest line he went OVER in ≥85% / ≥75% / ≥58% of games; full ladder in the JSON):** ${lad.join(" · ")}`);
  if (p.last10) L.push(`- **Last 10:** ${cons(p.last10, CORE_STATS)}`);
  const rw = p.role_window;
  if (rw) L.push(`- **Current role:** ${rw.reasons.length ? `since ${rw.since} — ${rw.reasons.join("; ")}` : "no role break this season"} (${rw.n}g)${rw.stats ? `: ${cons(rw.stats.consistency, CORE_STATS)}` : rw.n < 3 ? " — too few games, use season / with-without" : ""}${rw.earlier.length ? ` · earlier breaks: ${rw.earlier.join("; ")}` : ""}`);
  const o = p.opportunity;
  if (o) {
    const bx = (k, lab, f = (x) => x) => `${lab} ${f(o.box[k].l5)} / ${f(o.box[k].l10)} / ${f(o.box[k].season)}`;
    const t = o.tracking, tk = (k, lab) => `${lab} ${t.l5?.[k] ?? "—"} / ${t.l10?.[k] ?? "—"} / ${t.season[k] ?? "—"}`;
    L.push(`- **Opportunity (L5 / L10 / season):** ${[bx("min", "min"), bx("fga", "FGA"), bx("fg3a", "3PA"), bx("fta", "FTA"), bx("usg", "usage", pc)].join(" · ")}${t ? ` · tracking${t.l5 ? ` (L5 = ${t.l5.n}g since ${t.l5.from})` : ""}: ${[tk("touches", "touches"), tk("potential_ast", "potential ast"), tk("reb_chances", "reb chances"), tk("drives", "drives")].join(" · ")}` : ""}${o.flags.length ? ` — ⚠ ${o.flags.join("; ")}` : ""}`);
  }
  const m = p.market;
  if (m) {
    const rec = Object.entries(m.record).map(([t, r]) => `${t} ${r.n} lines: book P(over) ${pc(r.book_over)} → went over ${pc(r.over_rate)} (${r.residual > 0 ? "+" : ""}${Math.round(r.residual * 100)} pts vs book), book's side hit ${pc(r.book_side_hit)}${r.pp_minus_book_line != null ? `, PP line ${sgn(r.pp_minus_book_line)} vs book` : ""}${r.book80.n ? `, book ≥80% over: ${r.book80.hit}/${r.book80.n}` : ""}`);
    const mv = m.movement, nx = mv.next.map((x) => `${x.stat} ${x.open.line} → ${x.now.line} (P over ${pc(x.open.over)} → ${pc(x.now.over)}, ${x.captures} captures)`);
    L.push(`- **Market (graded lines with a book price; lines in a game are correlated):** ${rec.join(" · ") || "no priced lines graded yet"}`);
    L.push(`  - line movement: ${nx.length ? `next game ${nx.join(", ")}` : "next game not captured yet"}${mv.past.moved ? ` · past moves ${mv.past.moved}/${mv.past.props} props, avg ${mv.past.avg_abs_line_move} pts, result on the moved side ${mv.past.move_side.hit}/${mv.past.move_side.n}` : ""}`);
  }
  const av = p.availability;
  if (av && av.state !== "healthy") {
    const why = av.reason ? `${av.reason.status ? `${av.reason.status}${av.reason.injury ? ` (${av.reason.injury})` : ""} — ` : ""}${av.reason.detail}` : "";
    L.push(av.state === "out" ? `- **Availability:** ⚠ missed the team's last ${av.missed} game${av.missed === 1 ? "" : "s"} (since ${av.missed_from})${why ? ` — ${why}` : ""}`
      : `- **Availability:** returned ${av.returned_on} after missing ${av.missed} (${why || "reason unknown"}); ${av.games_since} game${av.games_since === 1 ? "" : "s"} back, minutes ${av.min_since.join(", ")} vs ${av.min_before} before${av.min_cap ? " — ⚠ likely minutes cap" : ""}${av.games_since <= 1 ? " (backtest: standard UNDERs in the first game back 56.6%, below the 57.7% break-even)" : ""}`);
  }
  return L;
}
export function renderProfiles(a) {
  const L = [`# NBA player profiles`, "",
    `Built ${a.built_at} · box scores through ${a.through} (${a.games} games) · injuries as of ${a.injuries_as_of ?? "—"}.`,
    "Starters = most starts in the team's last 5 games; key bench = top-3 bench minutes (≥5 games, ≥12 mpg). Percentiles vs position group (guard / wing / big, ≥15 mpg, ≥5 games).",
    `Splits shown only when |t| ≥ ${SPLIT_T} and the gap ≥ 20% (10% for minutes). Thousands of splits are tested on ~15-game samples, so many PER-MINUTE splits are chance — minutes-driven ones (blowouts, starting vs bench) are the reliable kind.`,
    `Tracking (stats.nba.com, season-to-date, not per game): ${Object.values(a.players)[0]?.tracking?.as_of ?? "not loaded"}. Expected eFG = league FG% by shot zone × his zone mix; expected 3P% = league 3P% by closest-defender distance × his 3PA mix; expected assists / rebounds = league conversion of potential assists / rebound chances.`,
    "Signals (multi-season, from logs/nba-player-signals-latest.md): pregame effects vs his own season average over every stored season — STRONG beats his shuffled 99th-percentile bar and points the same way every season, notable the 95th. Teammate-out signals name that season's top-2 scorers.",
    `Blowout model: P(final margin ≥ ${a.blowout_curve.margin}) by |spread| — ${a.blowout_curve.buckets.map((b) => `${b.from}+: ${pc(b.p_blowout)} (${b.n}g)`).join(", ")}; league blowout/close minutes ratio starters ${a.blowout_ratios.starter}, bench ${a.blowout_ratios.bench}.`, ""];
  for (const [team, t] of Object.entries(a.teams)) {
    L.push(`## ${team} (${t.record.w}-${t.record.l}) — ORtg ${t.ortg}, DRtg ${t.drtg} (D #${t.def_rank}), pace ${t.pace} (#${t.pace_rank})`, "");
    L.push(`Offense: ${t.offense_tags.join(", ") || "—"} · Defense: ${t.defense_tags.join(", ") || "—"}${t.next_game ? ` · Next: ${t.next_game.home ? "vs" : "@"} ${t.next_game.opp}, spread ${sgn(t.next_game.spread)}${t.next_game.load ? ` · load: ${loadTxt(t.next_game.load)}` : ""}` : ""}`, "");
    const ab = t.usage_absorption.filter((x) => x.top[0]?.d_fga >= 1.5).slice(0, 4);
    if (ab.length) L.push(`Usage when someone sits: ${ab.map((x) => `**${x.out} out** (${x.n_without}g) → ${x.top.filter((g) => g.d_fga >= 1).map((g) => `${g.name} ${sgn(g.d_fga)} FGA / ${sgn(g.d_pts)} pts`).join(", ")}`).join(" · ")}`, "");
    for (const id of [...t.starters, ...t.bench]) {
      const p = a.players[id], s = p.season, c = p.consistency, b = p.blowout, ft = p.foul_trouble, pr = p.prop_record;
      L.push(`### ${p.name} — ${p.label === "starter" ? "Starter" : "Bench"}${p.injury ? ` · ⚠ ${p.injury.status}${p.injury.detail ? ` — ${p.injury.detail}` : ""}` : ""}`, "",
        `- **Role:** ${p.label === "starter" ? "Starter" : "Bench"} (${p.role.starts}/${p.role.games} starts), ${p.role.mpg} mpg, usage ${pc(p.role.usg)} (#${p.role.usg_rank} on team), ${p.group} · ${p.role.archetype.join(", ")}`,
        `- **Line:** ${s.ppg} pts / ${s.rpg} reb / ${s.apg} ast / ${s.tpm} 3PM / ${s.spg} stl / ${s.bpg} blk / ${s.tpg} tov · fantasy ${s.fpg} · TS ${pc(s.ts)}${s.fg3 != null ? ` · 3P ${pc(s.fg3)} on ${s.fg3a36}/36` : ""} · FT rate ${pc(s.ftr)} · AST% ${pc(s.ast_pct)} · REB% ${pc(s.oreb_pct)} off / ${pc(s.dreb_pct)} def · +/- ${s.pm36}/36`,
        `- **Strengths:** ${p.strengths.map((x) => `${x.label} (${ord(x.pct)} pct)`).join("; ") || "nothing stands out vs position peers"}`,
        `- **Weaknesses:** ${p.weaknesses.map((x) => `${x.label} (${ord(x.pct)} pct)`).join("; ") || "none flagged vs position peers"}`,
        ...contextLines(p, c),
        `- **Blowout risk:** ${b.min_close} min in non-blowouts (${b.close_n}g)${b.min_blowout_raw != null ? `, ${b.min_blowout_raw} in blowouts (${b.blowout_n}g)` : ""}; expected min at spread 0 / 6 / 12: ${b.exp_min["0"]} / ${b.exp_min["6"]} / ${b.exp_min["12"]}${b.tonight ? ` · **next game spread ${sgn(b.tonight.spread)} → ${pc(b.tonight.p_blowout)} blowout chance, ~${b.tonight.exp_min} min**` : ""}`,
        `- **Foul trouble:** ${ft.trouble_games}/${ft.games} games with ${FOUL_TROUBLE_PF}+ PF (${pc(ft.rate)})${ft.fouled_out ? `, fouled out ${ft.fouled_out}×` : ""}, ${ft.pf_per36} PF/36${ft.min_in_trouble != null ? ` — ${ft.min_in_trouble} min in those games vs ${ft.min_otherwise}` : ""}`,
        `- **Role change:** ${p.role_change?.summary.length ? p.role_change.summary.join(" · ") : "none (minutes steady, no fresh absence or returning teammate)"}`,
        `- **With / without teammates:** ${p.with_without.length ? "" : "no teammate has missed 2+ of his games"}`,
        ...p.with_without.map((w) => `  - without ${w.name} (${w.n_without}g): ${w.stats.pts.without} pts / ${w.stats.reb.without} reb / ${w.stats.ast.without} ast in ${w.stats.min.without} min, usage ${pc(w.stats.usg.without)} — vs ${w.stats.pts.with} / ${w.stats.reb.with} / ${w.stats.ast.with} in ${w.stats.min.with} min, ${pc(w.stats.usg.with)} with him (fantasy ${sgn(w.d_fant)})`),
        `- **Prop record (graded store):** ${pr.std_lines ? `standard PP lines ${pr.over} over / ${pr.under} under of ${pr.std_lines} across ${pr.games} game${pr.games === 1 ? "" : "s"} (lines within a game are correlated) — ${Object.entries(pr.by_stat).filter(([, v]) => v.n >= 2).sort((x, y) => y[1].n - x[1].n).map(([k, v]) => `${k} ${v.over}-${v.under} O-U (avg ${sgn(v.diff)} vs line)`).join(", ")}` : "no graded PP lines"}`,
        `  - engine picks: ${pr.engine.hit}-${pr.engine.miss}${pr.engine.push ? `-${pr.engine.push}` : ""}${pr.engine.hit + pr.engine.miss ? ` (${pc(pr.engine.hit / (pr.engine.hit + pr.engine.miss))})` : ""} · standard ${pr.engine.standard.hit}-${pr.engine.standard.miss} · by tier ${["S", "A", "B"].map((t) => `${t} ${pr.engine.tiers[t].hit}-${pr.engine.tiers[t].miss}`).join(", ")}`,
        ...scheduleLines(p.schedule),
        ...trackingLines(p.tracking),
        `- **Trend:** ${p.trend.join("; ") || "steady (L5 ≈ season)"}`,
        `- **Patterns:** ${p.splits.length ? "" : "no split passes the significance bar yet"}`, ...p.splits.map((x) => `  - ${x.text}`),
        ...signalLines(p.signals),
        `- **Anomalies:** ${p.anomalies.length ? "" : "none (no game beyond ±1.8 SD fantasy)"}`, ...p.anomalies.map((x) => `  - ${x.text}`),
        `- **History:** ${p.change.join("; ") || "same role as last season"}`, ...p.history.map((h) => `  - ${h.season} ${h.team}: ${h.games}g, ${h.mpg} mpg, ${h.ppg}/${h.rpg}/${h.apg}, ${h.tpm} 3PM, TS ${pc(h.ts)}`), "");
    }
  }
  return L.join("\n");
}
