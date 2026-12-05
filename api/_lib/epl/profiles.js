// EPL team tracker + player profiles (this season) — the EPL counterpart of the
// NBA team tracker / player profiles and the NFL profiles. Built from the
// FotMob store scripts/refresh-epl-data.mjs writes; no network.
//
// Pure + point-in-time: everything is computed from matches that kicked off
// BEFORE `asOf`, so a backtest can rebuild the profiles as they stood before
// any past match (scripts/_tmp-epl-profile-backtest.mjs).
//
//   buildEplProfiles(inputs) → { teams, league, players }     (artifact)
//   eplNote(artifact, pick)  → { score, lean, text, signals } (one pick)
//   renderEplProfiles(artifact) → markdown
//
// Team: record/form, per-match offense + what it allows (rank, % vs league),
// what it allows to each POSITION per stat, playstyle tags, usual XI, next fixture.
// Player: role (start rate, minutes), per-stat consistency on comparable games
// (starts ≥ 60 min when he is a starter) — mean/SD/floor/ceiling/L5/trend —
// home/away + vs strong/weak defence splits, with/without every core teammate,
// PrizePicks standard-line record, availability, anomalies.
// Read by no rule — a scouting artifact (user decision 2026-12-04: notes only
// until a backtest shows they add to the engine).

import { actualFor } from "./grading.js";

export const POS = { 0: "GK", 1: "DEF", 2: "MID", 3: "FWD" };
export const OUTFIELD_STATS = ["shots", "sot", "goals", "assists", "goal_assist", "key_passes", "passes_att", "tackles", "clearances", "crosses_att", "dribbles_att", "fouls", "fantasy"];
export const GK_STATS = ["saves", "passes_att"];
const statsFor = (pos) => (pos === "GK" ? GK_STATS : OUTFIELD_STATS);

const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

// team per-match columns: [key, fn(t = own team_stats, o = opponent team_stats), label]
const ratio = (a, b, k = 1) => (a == null || !b ? null : (a / b) * k);
export const TEAM_COLS = [
  ["possession", (t) => t.possession, "Poss%"],
  ["xg", (t) => t.npxg ?? t.xg, "xG"],
  ["xga", (t, o) => o.npxg ?? o.xg, "xGA"],
  ["shots", (t) => t.shots, "Sh"],
  ["shots_a", (t, o) => o.shots, "ShA"],
  ["sot", (t) => t.sot, "SoT"],
  ["sot_a", (t, o) => o.sot, "SoTA"],
  ["passes", (t) => t.passes_att, "Pass"],
  ["passes_a", (t, o) => o.passes_att, "PassA"],
  ["crosses", (t) => t.crosses_att, "Cr"],
  ["crosses_a", (t, o) => o.crosses_att, "CrA"],
  ["tackles", (t) => t.tackles, "Tkl"],
  ["clearances", (t) => t.clearances, "Clr"],
  ["fouls", (t) => t.fouls, "Fls"],
  ["fouled", (t, o) => o.fouls, "FlsD"],
  ["tilt", (t, o) => ratio(t.opp_half_passes, (t.opp_half_passes ?? 0) + (o.opp_half_passes ?? 0), 100), "Tilt%"],
  ["ppda", (t, o) => ratio(o.own_half_passes, (t.tackles ?? 0) + (t.interceptions ?? 0) + (t.fouls ?? 0)), "PPDA~"],
];

/**
 * @param {{ matches:Object[], fixtures:Object[], playerMatches:Object[], registry:Object, graded?:Object[], asOf:number|string }} inp
 *   matches/fixtures/playerMatches = data/epl-matches.json; registry = data/epl-players.json;
 *   graded = readGraded({ league: "EPL" }) (optional, for the PP line record)
 */
export function buildEplProfiles({ matches, fixtures, playerMatches, registry, graded = [], asOf }) {
  const T = typeof asOf === "number" ? asOf : Date.parse(asOf);
  const abbr = (tid) => registry.teams?.[tid]?.abbr ?? String(tid);
  const ko = new Map(fixtures.map((f) => [String(f.match_id), Date.parse(f.kickoff_utc)]));
  const played = matches.filter((m) => Date.parse(m.kickoff_utc) < T).sort((a, b) => Date.parse(a.kickoff_utc) - Date.parse(b.kickoff_utc));
  const playedIds = new Set(played.map((m) => String(m.match_id)));
  const rows = playerMatches.filter((r) => playedIds.has(String(r.match_id)));
  const rowsByMatch = new Map();
  for (const r of rows) (rowsByMatch.get(String(r.match_id)) ?? rowsByMatch.set(String(r.match_id), []).get(String(r.match_id))).push(r);

  // ── teams ──
  const teams = {};
  const team = (tid) => (teams[abbr(tid)] ??= { abbr: abbr(tid), team_id: String(tid), name: registry.teams?.[tid]?.name ?? String(tid), games: [], allowed: { GK: {}, DEF: {}, MID: {}, FWD: {} } });
  for (const m of played) {
    for (const [side, other] of [["home", "away"], ["away", "home"]]) {
      const t = team(m[side].team_id), ts = m.team_stats?.[side] ?? {}, os = m.team_stats?.[other] ?? {};
      const g = { match_id: String(m.match_id), t: Date.parse(m.kickoff_utc), opp: abbr(m[other].team_id), venue: side, gf: m[side].score ?? 0, ga: m[other].score ?? 0, cols: {} };
      for (const [k, fn] of TEAM_COLS) { const v = fn(ts, os); if (v != null && Number.isFinite(v)) g.cols[k] = v; }
      t.games.push(g);
      // what this team ALLOWED to each position = the opponent players' totals in this match
      const oppRows = (rowsByMatch.get(String(m.match_id)) ?? []).filter((r) => String(r.team_id) === String(m[other].team_id) && r.minutes > 0);
      for (const pos of ["GK", "DEF", "MID", "FWD"]) {
        const pr = oppRows.filter((r) => POS[r.usual_position_id ?? (r.gk ? 0 : 2)] === pos);
        for (const s of statsFor(pos)) (t.allowed[pos][s] ??= []).push(pr.reduce((a, r) => a + (actualFor(s, r) ?? 0), 0));
      }
    }
  }
  const tList = Object.values(teams);
  const league = { cols: {}, allowed: { GK: {}, DEF: {}, MID: {}, FWD: {} }, teams: tList.length };
  for (const [k] of TEAM_COLS) league.cols[k] = r2(mean(tList.flatMap((t) => t.games.map((g) => g.cols[k]).filter((v) => v != null))));
  for (const pos of Object.keys(league.allowed)) for (const s of statsFor(pos)) league.allowed[pos][s] = r2(mean(tList.flatMap((t) => t.allowed[pos][s] ?? [])));
  const rankOf = (vals, v) => 1 + vals.filter((x) => x > v).length; // 1 = highest
  const allowedMeans = {};
  for (const pos of Object.keys(league.allowed)) for (const s of statsFor(pos)) allowedMeans[`${pos}|${s}`] = tList.map((x) => mean(x.allowed[pos][s] ?? [])).filter(Number.isFinite);
  const colMeans = Object.fromEntries(TEAM_COLS.map(([k]) => [k, tList.map((t) => mean(t.games.map((g) => g.cols[k]).filter((v) => v != null)))]));
  for (const t of tList) {
    const n = t.games.length;
    t.mp = n;
    const w = t.games.filter((g) => g.gf > g.ga).length, d = t.games.filter((g) => g.gf === g.ga).length;
    t.record = `${w}-${d}-${n - w - d}`;
    t.gf_ga = `${t.games.reduce((s, g) => s + g.gf, 0)}-${t.games.reduce((s, g) => s + g.ga, 0)}`;
    t.form = t.games.slice(-5).map((g) => (g.gf > g.ga ? "W" : g.gf === g.ga ? "D" : "L")).join("");
    t.stats = {};
    for (const [k] of TEAM_COLS) {
      const v = mean(t.games.map((g) => g.cols[k]).filter((x) => x != null));
      const l5 = mean(t.games.slice(-5).map((g) => g.cols[k]).filter((x) => x != null));
      t.stats[k] = { avg: r2(v), l5: r2(l5), rank: Number.isFinite(v) ? rankOf(colMeans[k].filter(Number.isFinite), v) : null, vs_league: league.cols[k] ? r1((100 * (v - league.cols[k])) / league.cols[k]) : null };
    }
    // allowed to position: per match, % vs league, rank (1 = allows the most)
    const allowed = {};
    for (const pos of Object.keys(t.allowed)) {
      allowed[pos] = {};
      for (const s of statsFor(pos)) {
        const v = mean(t.allowed[pos][s] ?? []), all = allowedMeans[`${pos}|${s}`], lg = league.allowed[pos][s];
        allowed[pos][s] = { avg: r2(v), vs_league: lg ? r1((100 * (v - lg)) / lg) : null, rank: Number.isFinite(v) ? rankOf(all, v) : null };
      }
    }
    t.allowed = allowed;
    t.tags = teamTags(t);
    const nx = fixtures.filter((f) => !f.finished && !f.cancelled && Date.parse(f.kickoff_utc) >= T && (abbr(f.home.team_id) === t.abbr || abbr(f.away.team_id) === t.abbr))
      .sort((a, b) => Date.parse(a.kickoff_utc) - Date.parse(b.kickoff_utc))[0];
    t.next = nx ? { match_id: String(nx.match_id), kickoff: nx.kickoff_utc, venue: abbr(nx.home.team_id) === t.abbr ? "home" : "away", opp: abbr(nx.home.team_id) === t.abbr ? abbr(nx.away.team_id) : abbr(nx.home.team_id) } : null;
    t.match_ids = t.games.map((g) => g.match_id);
    delete t.games;
  }

  // ── players ──
  const byP = new Map();
  for (const r of rows) if (r.minutes > 0) (byP.get(String(r.player_id)) ?? byP.set(String(r.player_id), []).get(String(r.player_id))).push({ ...r, t: ko.get(String(r.match_id)) ?? 0 });
  const xgaRank = Object.fromEntries(tList.map((t) => [t.abbr, t.stats.xga.rank])); // 1 = concedes the most
  const players = {};
  for (const [pid, apps] of byP) {
    apps.sort((a, b) => a.t - b.t);
    const last = apps.at(-1), tm = teams[abbr(last.team_id)];
    if (!tm || apps.length < 3) continue;
    const cur = apps.filter((r) => String(r.team_id) === String(last.team_id)); // current team only
    const pos = POS[last.usual_position_id ?? (last.gk ? 0 : 2)] ?? "MID";
    const teamN = tm.match_ids.filter((id) => ko.get(id) >= (cur[0]?.t ?? 0)).length || tm.mp;
    const starts = cur.filter((r) => r.started), l5team = tm.match_ids.slice(-5);
    const l5starts = l5team.filter((id) => cur.some((r) => String(r.match_id) === id && r.started)).length;
    const startRate = starts.length / Math.max(1, teamN);
    const role = startRate >= 0.75 && l5starts >= 4 ? "Nailed starter" : startRate >= 0.4 || l5starts >= 3 ? "Rotation starter" : "Bench / impact sub";
    const starter = role !== "Bench / impact sub";
    const fullStarts = cur.filter((r) => r.started && r.minutes >= 60);
    const basis = starter && fullStarts.length >= 3 ? fullStarts : cur;
    const reg = registry.players?.[pid];
    const p = {
      id: pid, name: last.name, team: tm.abbr, pos, role, basis: basis === fullStarts ? "starts ≥60 min" : "all apps",
      apps: cur.length, starts: starts.length, team_matches: teamN, start_rate: r2(startRate), l5_starts: l5starts,
      min_avg: r1(mean(cur.map((r) => r.minutes))), min_start_avg: r1(mean(starts.map((r) => r.minutes))),
      min_l5: cur.slice(-5).map((r) => r.minutes), min_l3_avg: r1(mean(cur.slice(-3).map((r) => r.minutes))),
      status: reg ? { fpl: reg.status ?? null, chance_next: reg.chance_next ?? null, news: reg.news ?? null } : null,
      stats: {}, splits: {}, with_without: {}, pp_record: {}, anomalies: [],
    };
    for (const s of statsFor(pos)) {
      const xs = basis.map((r) => actualFor(s, r) ?? 0);
      const per90 = (cur.reduce((a, r) => a + (actualFor(s, r) ?? 0), 0) / Math.max(1, cur.reduce((a, r) => a + r.minutes, 0))) * 90;
      const l5 = xs.slice(-5);
      p.stats[s] = { n: xs.length, mean: r2(mean(xs)), sd: r2(sd(xs)), median: r2(quantile(xs, 0.5)), floor: r2(quantile(xs, 0.1)), ceiling: r2(quantile(xs, 0.9)), worst: Math.min(...xs), best: Math.max(...xs), per90: r2(per90), l5, l5_mean: r2(mean(l5)) };
      const home = basis.filter((r) => r.side === "home").map((r) => actualFor(s, r) ?? 0), away = basis.filter((r) => r.side === "away").map((r) => actualFor(s, r) ?? 0);
      const oppOf = (r) => { const f = fixtures.find((x) => String(x.match_id) === String(r.match_id)); return f ? abbr(String(f.home.team_id) === String(r.team_id) ? f.away.team_id : f.home.team_id) : null; };
      const weak = basis.filter((r) => (xgaRank[oppOf(r)] ?? 99) <= 7).map((r) => actualFor(s, r) ?? 0); // opp concedes the most xG
      const strong = basis.filter((r) => (xgaRank[oppOf(r)] ?? 0) >= tList.length - 6).map((r) => actualFor(s, r) ?? 0);
      p.splits[s] = { home: r2(mean(home)), home_n: home.length, away: r2(mean(away)), away_n: away.length, vs_weak_d: r2(mean(weak)), weak_n: weak.length, vs_strong_d: r2(mean(strong)), strong_n: strong.length };
    }
    players[pid] = p;
  }
  // with/without every core teammate (≥ 50% starts, top-11 by minutes) — on the player's basis games
  for (const tm of tList) {
    const squad = Object.values(players).filter((p) => p.team === tm.abbr);
    const core = squad.filter((p) => p.start_rate >= 0.5).sort((a, b) => b.min_avg * b.apps - a.min_avg * a.apps).slice(0, 11);
    tm.core = core.map((p) => ({ id: p.id, name: p.name, pos: p.pos, start_rate: p.start_rate }));
    const playedIn = new Map(core.map((c) => [c.id, new Set((byP.get(c.id) ?? []).map((r) => String(r.match_id)))]));
    for (const p of squad) {
      const games = (byP.get(p.id) ?? []).filter((r) => String(r.team_id) === String(tm.team_id) && (p.basis === "all apps" || (r.started && r.minutes >= 60)));
      for (const c of core) {
        if (c.id === p.id) continue;
        const wo = games.filter((r) => !playedIn.get(c.id).has(String(r.match_id))), wi = games.filter((r) => playedIn.get(c.id).has(String(r.match_id)));
        if (wo.length < 1) continue;
        p.with_without[c.id] = { name: c.name, without_n: wo.length, with_n: wi.length, stats: Object.fromEntries(statsFor(p.pos).map((s) => [s, { with: r2(mean(wi.map((r) => actualFor(s, r) ?? 0))), without: r2(mean(wo.map((r) => actualFor(s, r) ?? 0))) }])) };
      }
    }
  }
  // PrizePicks standard-line record (one per match-stat-line), only matches before asOf
  const seen = new Set();
  for (const g of graded) {
    if (g.odds_type !== "standard" || !g.outcome || g.outcome.actual_value == null || Date.parse(g.game_start_time) >= T) continue;
    const p = players[String(g.fotmob_player_id)]; if (!p) continue;
    const k = `${g.fotmob_player_id}|${g.fotmob_match_id}|${g.epl_stat}|${g.line}`; if (seen.has(k)) continue; seen.add(k);
    const rec = (p.pp_record[g.epl_stat] ??= { over: 0, under: 0, push: 0 });
    const a = g.outcome.actual_value, l = Number(g.line);
    if (a > l) rec.over++; else if (a < l) rec.under++; else rec.push++;
  }
  for (const p of Object.values(players)) {
    if (p.min_l3_avg != null && p.min_avg != null && p.min_l3_avg - p.min_avg >= 15) p.anomalies.push(`minutes up: L3 ${p.min_l3_avg} vs ${p.min_avg}`);
    if (p.min_l3_avg != null && p.min_avg != null && p.min_avg - p.min_l3_avg >= 15) p.anomalies.push(`minutes down: L3 ${p.min_l3_avg} vs ${p.min_avg}`);
    if (p.role === "Nailed starter" && p.l5_starts <= 3) p.anomalies.push(`started only ${p.l5_starts} of the last 5`);
  }
  return { built_as_of: new Date(T).toISOString(), matches: played.length, league, teams, players };
}

function teamTags(t) {
  const tags = [], s = t.stats, n = t.mp, top = (k, x = 5) => s[k]?.rank != null && s[k].rank <= x, bot = (k, x = 5) => s[k]?.rank != null && s[k].rank >= 21 - x;
  if (n < 5) return ["(small sample)"];
  if (s.possession.avg >= 56) tags.push("Possession side");
  if (s.possession.avg <= 43) tags.push("Sits deep / counters");
  if (bot("ppda")) tags.push("High press");
  if (top("ppda")) tags.push("Passive block");
  if (top("shots")) tags.push("High shot volume");
  if (top("shots_a")) tags.push("Concedes shots");
  if (bot("shots_a")) tags.push("Limits shots");
  if (top("sot_a")) tags.push("Concedes shots on target");
  if (top("crosses")) tags.push("Cross-heavy");
  if (top("crosses_a")) tags.push("Concedes crosses");
  if (top("fouls")) tags.push("Foul-prone");
  if (top("fouled")) tags.push("Draws fouls");
  if (top("tackles")) tags.push("Tackle-heavy");
  if (top("xga")) tags.push("Leaky (xGA)");
  if (bot("xga")) tags.push("Tight defence (xGA)");
  return tags;
}

const LBL = { shots: "shots", sot: "SoT", goals: "goals", assists: "assists", goal_assist: "G+A", key_passes: "key passes", passes_att: "passes", tackles: "tackles", clearances: "clearances", crosses_att: "crosses", dribbles_att: "dribbles", fouls: "fouls", fantasy: "fantasy", saves: "saves" };

/**
 * Profile note for one pick. Signals are signed for the pick's side (+ helps it).
 * @param {Object} art  buildEplProfiles() artifact
 * @param {{ playerId:string, stat:string, side:"OVER"|"UNDER", line:number, opp?:string, venue?:"home"|"away", out?:string[] }} pk
 *   out = player ids unavailable for his team in this match (defaults to FPL injured/suspended/doubtful in the registry status)
 * @returns {{ score:number, lean:string, text:string, signals:{k:string,w:number,txt:string}[] }}
 */
export function eplNote(art, { playerId, stat, side, line, opp = null, venue = null, out = null }) {
  const p = art.players[String(playerId)];
  if (!p) return { score: 0, lean: "no profile", text: "no profile (< 3 appearances)", signals: [] };
  const st = p.stats[stat];
  if (!st) return { score: 0, lean: "no profile", text: `no ${stat} profile for a ${p.pos}`, signals: [] };
  const s = side === "OVER" ? 1 : -1, L = Number(line), sig = [];
  const add = (k, w, txt) => sig.push({ k, w, txt: `${w > 0 ? "✅" : w < 0 ? "⚠" : "•"} ${txt}` });
  const tm = art.teams[p.team], nx = tm?.next;
  const oppT = art.teams[opp ?? nx?.opp], ven = venue ?? nx?.venue;
  // 1. matchup: what tonight's opponent allows to his position
  const al = oppT?.allowed?.[p.pos]?.[stat];
  if (al?.vs_league != null && Math.abs(al.vs_league) >= 15) add("matchup", Math.sign(al.vs_league) * s * 3, `${oppT.abbr} allows ${al.vs_league > 0 ? "+" : ""}${al.vs_league}% ${LBL[stat]} to ${p.pos} (#${al.rank})`);
  // 2. floor / ceiling / median vs the line
  if (s > 0 && st.floor > L) add("floor", 3, `line below his floor (${st.floor})`);
  else if (s < 0 && st.ceiling < L) add("floor", 3, `line above his ceiling (${st.ceiling})`);
  if (s > 0 && st.median < L) add("median", -2, `line above his median (${st.median})`);
  if (s < 0 && st.median > L) add("median", -2, `line below his median (${st.median})`);
  // 3. trend
  if (st.n >= 6 && st.mean > 0.3) {
    const r = st.l5_mean / st.mean;
    if (r >= 1.25) add("trend", 2 * s, `${LBL[stat]} up (L5 ${st.l5_mean} vs ${st.mean})`);
    else if (r <= 0.75) add("trend", -2 * s, `${LBL[stat]} down (L5 ${st.l5_mean} vs ${st.mean})`);
  }
  // 4. minutes / role
  if (p.min_l3_avg - p.min_avg >= 15) add("minutes", s > 0 ? 1 : -2, `minutes up (L3 ${p.min_l3_avg} vs ${p.min_avg})`);
  if (p.min_avg - p.min_l3_avg >= 15) add("minutes", s > 0 ? -2 : 1, `minutes down (L3 ${p.min_l3_avg} vs ${p.min_avg})`);
  if (s > 0 && p.role === "Bench / impact sub") add("role", -3, `bench role (${Math.round(p.start_rate * 100)}% starts)`);
  // 5. teammates out
  const outIds = out ?? Object.values(art.players).filter((q) => q.team === p.team && ["i", "s", "u", "n"].includes(q.status?.fpl)).map((q) => q.id);
  for (const id of outIds) {
    const ww = p.with_without[id]; if (!ww) { const c = tm?.core?.find((x) => x.id === String(id)); if (c) add("tm-out", 0, `${c.name} out — no games without him`); continue; }
    const d = ww.stats[stat]; if (!d || ww.without_n < 2) { add("tm-out", 0, `${ww.name} out — ${ww.without_n} game(s) without him`); continue; }
    const rel = (d.without - d.with) / Math.max(0.5, d.with);
    if (Math.abs(rel) >= 0.2) add("tm-out", Math.sign(rel) * s * 2, `${ww.name} out: ${d.without - d.with > 0 ? "+" : ""}${r2(d.without - d.with)} ${LBL[stat]} without him (${ww.without_n}g)`);
  }
  // 6. venue split
  const sp = p.splits[stat];
  if (ven && sp && sp.home_n >= 3 && sp.away_n >= 3) {
    const here = ven === "home" ? sp.home : sp.away, there = ven === "home" ? sp.away : sp.home;
    if (Math.max(here, there) > 0.3 && Math.abs(here - there) / Math.max(0.5, there) >= 0.25) add("venue", Math.sign(here - there) * s, `${LBL[stat]} ${here} ${ven} (tonight) vs ${there}`);
  }
  // 7. PP standard-line record on this stat
  const pr = p.pp_record[stat];
  if (pr && pr.over + pr.under >= 4) {
    const rate = pr.over / (pr.over + pr.under);
    if (rate >= 0.7) add("pp", 2 * s, `PP std ${LBL[stat]} lines went over ${pr.over}/${pr.over + pr.under}`);
    else if (rate <= 0.3) add("pp", -2 * s, `PP std ${LBL[stat]} lines went over ${pr.over}/${pr.over + pr.under}`);
  }
  // 8. availability
  if (p.status?.fpl === "d") add("status", s > 0 ? -2 : 0, `FPL doubtful${p.status.chance_next != null ? ` (${p.status.chance_next}%)` : ""}`);
  if (oppT?.tags?.length) sig.push({ k: "opp-style", w: 0, txt: `${oppT.abbr}: ${oppT.tags.slice(0, 3).join(", ")}` });
  const score = sig.reduce((a, x) => a + x.w, 0);
  const lean = score >= 4 ? "lean ✅" : score <= -3 ? "lean ⚠" : "mixed";
  return { score, lean, signals: sig, text: `${sig.map((x) => x.txt).join(" · ") || "no signals"} → **${lean}**` };
}

export function renderEplProfiles(art, { teams = null } = {}) {
  const L = [], P = (x) => L.push(x), fmt = (x) => (x == null ? "—" : x);
  P(`# EPL team tracker + player profiles — as of ${art.built_as_of} (${art.matches} matches)\n`);
  P(`## Teams\n| Team | Record | GF-GA | Form | xG | xGA | Sh | ShA | Poss% | Tilt% | PPDA~ | Tags | Next |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
  const tl = Object.values(art.teams).sort((a, b) => (b.stats.xg.avg - b.stats.xga.avg) - (a.stats.xg.avg - a.stats.xga.avg));
  for (const t of tl) P(`| ${t.abbr} | ${t.record} | ${t.gf_ga} | ${t.form} | ${fmt(t.stats.xg.avg)} (#${t.stats.xg.rank}) | ${fmt(t.stats.xga.avg)} (#${t.stats.xga.rank}) | ${fmt(t.stats.shots.avg)} | ${fmt(t.stats.shots_a.avg)} | ${fmt(t.stats.possession.avg)} | ${fmt(t.stats.tilt.avg)} | ${fmt(t.stats.ppda.avg)} | ${t.tags.join(", ") || "—"} | ${t.next ? `${t.next.venue === "home" ? "vs" : "@"} ${t.next.opp}` : "—"} |`);
  P(`\n## What each team allows by position (% vs league; + = allows more)\n| Team | FWD shots | FWD SoT | MID shots | MID key passes | MID tackles | DEF tackles | DEF clearances | DEF crosses | GK saves |\n|---|---|---|---|---|---|---|---|---|---|`);
  const a = (t, pos, s) => { const x = t.allowed?.[pos]?.[s]; return x?.vs_league == null ? "—" : `${x.vs_league > 0 ? "+" : ""}${x.vs_league}%`; };
  for (const t of tl) P(`| ${t.abbr} | ${a(t, "FWD", "shots")} | ${a(t, "FWD", "sot")} | ${a(t, "MID", "shots")} | ${a(t, "MID", "key_passes")} | ${a(t, "MID", "tackles")} | ${a(t, "DEF", "tackles")} | ${a(t, "DEF", "clearances")} | ${a(t, "DEF", "crosses_att")} | ${a(t, "GK", "saves")} |`);
  const KEY = { GK: ["saves"], DEF: ["tackles", "clearances", "passes_att"], MID: ["shots", "key_passes", "tackles", "passes_att"], FWD: ["shots", "sot", "key_passes"] };
  for (const t of tl) {
    if (teams && !teams.includes(t.abbr)) continue;
    P(`\n## ${t.name} (${t.abbr}) — ${t.record}, form ${t.form} · ${t.tags.join(", ") || "—"}`);
    P(`| Player | Pos | Role | Starts | Min (L3) | Key stats: mean · floor–ceiling · L5 | Anomalies |\n|---|---|---|---|---|---|---|`);
    const sq = Object.values(art.players).filter((p) => p.team === t.abbr && p.role !== "Bench / impact sub").sort((x, y) => y.start_rate - x.start_rate);
    for (const p of sq) P(`| ${p.name} | ${p.pos} | ${p.role} | ${p.starts}/${p.team_matches} | ${p.min_avg} (${p.min_l3_avg}) | ${KEY[p.pos].map((s) => { const x = p.stats[s]; return x ? `${LBL[s]} ${x.mean} · ${x.floor}–${x.ceiling} · ${x.l5.join("/")}` : ""; }).join("; ")} | ${p.anomalies.join("; ") || "—"} |`);
  }
  return L.join("\n") + "\n";
}
