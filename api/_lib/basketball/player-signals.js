// NBA player signals — per-player search for pregame-knowable effects across
// every stored season (game logs only): home/away, rest, schedule density,
// opponent rest, road trips, team result last game, top-2 teammates out, heavy
// minutes last game, season half, carry-over of the last game / last 5, and
// opponent defense / pace to date. Pure; no I/O. Read by no rule.
//
// Each stat line is compared with the player's own leave-one-out season mean
// (so role changes between seasons don't leak in). Per player ~90 tests
// (15 signals × 6 stats); the bar is the player's own shuffled max |t| (stat
// lines permuted within season, carry-over features recomputed), so the
// multiple-testing is priced in:
//   strong  : |t| > shuffled 99th percentile AND same direction in every
//             season with ≥10 games (≥2 seasons)
//   notable : same, at the 95th percentile
// Across ~200 players chance alone gives ~2 players with a strong lead and
// ~10 with a notable one.

export const STATS = ["pts", "reb", "ast", "fg3m", "pra", "min"];
const STAT_LABEL = { pts: "PTS", reb: "REB", ast: "AST", fg3m: "3PM", pra: "PRA", min: "MIN" };
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const r2 = (x) => Math.round(x * 100) / 100;

// kind: bin → effect = mean(true) − mean(false); cont → least-squares slope.
export const SIGNALS = [
  { key: "home", label: "at home (vs away)", kind: "bin", get: (x) => x.home },
  { key: "b2b", label: "on back-to-backs (vs rested)", kind: "bin", get: (x) => x.rest === 0 },
  { key: "rest2", label: "with 2+ days rest (vs 1)", kind: "bin", get: (x) => (x.rest === 0 ? null : x.rest >= 2) },
  { key: "dense", label: "3rd game in 4 nights", kind: "bin", get: (x) => x.dense },
  { key: "opp_b2b", label: "opponent on a back-to-back", kind: "bin", get: (x) => x.oppRest === 0 },
  { key: "road3", label: "3rd+ straight road game", kind: "bin", get: (x) => x.roadIdx >= 3 },
  { key: "lost_prev", label: "team lost its previous game", kind: "bin", get: (x) => x.teamLostPrev },
  { key: "mate1_out", label: "#1 teammate out", kind: "bin", get: (x) => x.mate1Out, mate: 0 },
  { key: "mate2_out", label: "#2 teammate out", kind: "bin", get: (x) => x.mate2Out, mate: 1 },
  { key: "heavy_prev", label: "after 40+ min last game", kind: "bin", get: (x) => (x.prevMin == null ? null : x.prevMin >= 40) },
  { key: "half2", label: "2nd half of the season (vs 1st)", kind: "bin", get: (x) => x.phase >= 0.5 },
  { key: "carry_last", label: "carry-over from last game", kind: "cont", get: (x, s) => x.prevRes?.[s] ?? null, unit: "per unit above his average last game" },
  { key: "carry_l5", label: "carry-over from last 5", kind: "cont", get: (x, s) => x.l5?.[s] ?? null, unit: "per unit above his average over the last 5" },
  { key: "opp_drtg", label: "opponent DRtg to date", kind: "cont", get: (x) => (x.oppD == null ? null : x.oppD / 5), unit: "per +5 opponent DRtg (worse defense)" },
  { key: "opp_pace", label: "opponent pace to date", kind: "cont", get: (x) => (x.oppPace == null ? null : x.oppPace / 2), unit: "per +2 opponent possessions" },
];

// Per-season context from a game-log file: team schedules + opponent DRtg/pace
// to date (strictly before the game date, ≥5 games).
export function seasonContext(gl) {
  const tg = [...gl.team_games].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  const byTeam = {}; for (const g of tg) (byTeam[g.team] ??= []).push(g);
  const cum = {}, toDate = {};
  let i = 0;
  for (const d of [...new Set(tg.map((g) => g.date))]) {
    for (const [t, c] of Object.entries(cum)) if (c.g >= 5) toDate[`${t}|${d}`] = { drtg: (100 * c.opp) / c.poss, pace: c.poss / c.g };
    for (; i < tg.length && tg[i].date === d; i++) { const g = tg[i], c = (cum[g.team] ??= { g: 0, poss: 0, opp: 0 }); c.g++; c.poss += g.poss; c.opp += g.opp_pts; }
  }
  const rowsBy = {}; for (const r of gl.rows) if (r.min > 0) (rowsBy[r.player_id] ??= []).push(r);
  return { gl, byTeam, toDate, rowsBy };
}

// One player's games across seasons with features + residuals.
// seasons: [{ season, ctx }] oldest → newest.
export function playerGames(pid, seasons) {
  const out = [];
  for (const { season, ctx } of seasons) {
    const { gl, byTeam, toDate, rowsBy } = ctx;
    const mine = rowsBy[pid] ?? []; if (!mine.length) continue;
    const played = new Map(mine.map((r) => [r.game_id + r.team, r]));
    const cnt = {}; for (const r of mine) cnt[r.team] = (cnt[r.team] ?? 0) + 1;
    const teams = Object.keys(cnt), main = teams.sort((a, b) => cnt[b] - cnt[a])[0];
    const tot = {};
    for (const [id, rs] of Object.entries(rowsBy)) if (String(id) !== String(pid)) for (const r of rs) if (r.team === main) tot[id] = (tot[id] ?? 0) + (r.pts ?? 0);
    const mates = Object.entries(tot).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
    const mateGames = mates.map((id) => new Set((rowsBy[id] ?? []).map((r) => r.game_id)));
    const mateNames = mates.map((id) => gl.players[id]?.name ?? String(id));
    const rows = [];
    for (const team of teams) {
      const sched = byTeam[team] ?? [];
      sched.forEach((g, k) => {
        const r = played.get(g.game_id + team); if (!r) return;
        const prev = sched[k - 1], oSched = byTeam[g.opponent] ?? [], ok = oSched.findIndex((x) => x.game_id === g.game_id);
        const v = Object.fromEntries(["pts", "reb", "ast", "fg3m"].map((s) => [s, r[s] ?? 0]));
        let away = 0; for (let j = k; j >= 0 && !sched[j].home; j--) away++;
        rows.push({
          season, date: g.date, v: { ...v, pra: v.pts + v.reb + v.ast, min: r.min },
          home: !!g.home, rest: prev ? dayDiff(prev.date, g.date) - 1 : 3,
          dense: sched.slice(Math.max(0, k - 3), k + 1).filter((x) => dayDiff(x.date, g.date) <= 3).length >= 3,
          oppRest: ok > 0 ? dayDiff(oSched[ok - 1].date, g.date) - 1 : 3,
          roadIdx: away, teamLostPrev: prev ? prev.pts < prev.opp_pts : null,
          mate1Out: mates[0] && team === main ? !mateGames[0].has(g.game_id) : null,
          mate2Out: mates[1] && team === main ? !mateGames[1].has(g.game_id) : null,
          oppD: toDate[`${g.opponent}|${g.date}`]?.drtg ?? null, oppPace: toDate[`${g.opponent}|${g.date}`]?.pace ?? null,
        });
      });
    }
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (rows.length < 2) continue;
    rows.forEach((x, k) => { x.phase = k / Math.max(1, rows.length - 1); x.mates = mateNames; });
    for (const s of STATS) { const sum = rows.reduce((a, x) => a + x.v[s], 0); rows.forEach((x) => ((x.res ??= {})[s] = x.v[s] - (sum - x.v[s]) / (rows.length - 1))); }
    carryOver(rows);
    out.push(...rows);
  }
  return out;
}

function carryOver(rows) {
  rows.forEach((x, k) => {
    const p = rows[k - 1];
    x.prevRes = p && dayDiff(p.date, x.date) <= 7 ? p.res : null;
    x.prevMin = p ? p.v.min : null;
    const l5 = rows.slice(Math.max(0, k - 5), k);
    x.l5 = l5.length >= 3 ? Object.fromEntries(STATS.map((s) => [s, l5.reduce((a, y) => a + y.res[s], 0) / l5.length])) : null;
  });
}

export function effect(rows, sig, s) {
  const pts = []; for (const x of rows) { const f = sig.get(x, s); if (f != null) pts.push([f, x.res[s]]); }
  if (sig.kind === "bin") {
    const a = pts.filter(([f]) => f).map(([, y]) => y), c = pts.filter(([f]) => !f).map(([, y]) => y);
    if (a.length < 5 || c.length < 5) return null;
    const m = (z) => z.reduce((p, q) => p + q, 0) / z.length, v = (z) => { const mm = m(z); return z.reduce((p, q) => p + (q - mm) ** 2, 0) / (z.length - 1); };
    const d = m(a) - m(c), se = Math.sqrt(v(a) / a.length + v(c) / c.length), t = d / se;
    return Number.isFinite(t) ? { eff: d, t, n: a.length } : null;
  }
  if (pts.length < 15) return null;
  const mx = pts.reduce((p, [f]) => p + f, 0) / pts.length, my = pts.reduce((p, [, y]) => p + y, 0) / pts.length;
  let sxy = 0, sxx = 0, syy = 0; for (const [f, y] of pts) { sxy += (f - mx) * (y - my); sxx += (f - mx) ** 2; syy += (y - my) ** 2; }
  const r = sxy / Math.sqrt(sxx * syy), t = (r * Math.sqrt(pts.length - 2)) / Math.sqrt(1 - r * r);
  return Number.isFinite(t) ? { eff: sxy / sxx, t, n: pts.length } : null;
}

export function allTests(rows) {
  const out = [];
  for (const sig of SIGNALS) for (const s of STATS) { const e = effect(rows, sig, s); if (e) out.push({ sig, s, ...e }); }
  return out;
}

export function makeRng(seed) { let x = seed >>> 0 || 1; return () => (x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296; }
export function seedOf(id) { let h = 2166136261; for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return h >>> 0; }

// Shuffled-null thresholds: permute stat lines within season, recompute carry-over.
export function nullThresholds(rows, perms, rng) {
  const bySeason = {}; for (const x of rows) (bySeason[x.season] ??= []).push(x);
  const maxT = [];
  for (let it = 0; it < perms; it++) {
    const sh = [];
    for (const rs of Object.values(bySeason)) {
      const res = rs.map((x) => x.res);
      for (let k = res.length - 1; k > 0; k--) { const j = Math.floor(rng() * (k + 1)); [res[k], res[j]] = [res[j], res[k]]; }
      const copy = rs.map((x, k) => ({ ...x, res: res[k] }));
      carryOver(copy);
      sh.push(...copy);
    }
    let m = 0; for (const r of allTests(sh)) m = Math.max(m, Math.abs(r.t));
    maxT.push(m);
  }
  maxT.sort((a, b) => a - b);
  const q = (p) => maxT[Math.floor(p * (maxT.length - 1))];
  return { t50: q(0.5), t95: q(0.95), t99: q(0.99) };
}

// Full search for one player → { games, per_season, thresholds, findings[] }.
export function searchPlayer(rows, { perms = 400, seed = 1, minSeasonGames = 10 } = {}) {
  const seasons = [...new Set(rows.map((x) => x.season))];
  const per = Object.fromEntries(seasons.map((s) => [s, rows.filter((x) => x.season === s)]));
  const th = nullThresholds(rows, perms, makeRng(seed));
  const findings = [];
  for (const r of allTests(rows)) {
    const abs = Math.abs(r.t); if (abs <= th.t95) continue;
    const bySeason = seasons.map((s) => (per[s].length >= minSeasonGames ? effect(per[s], r.sig, r.s) : null));
    const valid = bySeason.filter(Boolean);
    if (valid.length < 2 || !valid.every((e) => Math.sign(e.eff) === Math.sign(r.eff))) continue;
    findings.push({
      level: abs > th.t99 ? "strong" : "notable", signal: r.sig.key, label: r.sig.label, kind: r.sig.kind, stat: r.s,
      effect: r2(r.eff), t: r2(r.t), n: r.n,
      seasons: seasons.map((s, i) => ({ season: s, effect: bySeason[i] ? r2(bySeason[i].eff) : null, n: bySeason[i]?.n ?? per[s].length })),
      mates: r.sig.mate != null ? seasons.map((s) => ({ season: s, name: per[s][0]?.mates?.[r.sig.mate] ?? null })) : undefined,
    });
  }
  findings.sort((a, b) => (a.level === b.level ? Math.abs(b.t) - Math.abs(a.t) : a.level === "strong" ? -1 : 1));
  return { games: rows.length, per_season: Object.fromEntries(seasons.map((s) => [s, per[s].length])), thresholds: { t50: r2(th.t50), t95: r2(th.t95), t99: r2(th.t99) }, findings };
}

// League view: pooled direction of every signal × stat across players (Stouffer Z of capped t).
export function leagueSummary(testsByPlayer) {
  const acc = {};
  for (const tests of testsByPlayer) for (const r of tests) {
    const k = `${r.sig.key}|${r.s}`, a = (acc[k] ??= { signal: r.sig.key, label: r.sig.label, stat: r.s, ts: [], effs: [] });
    a.ts.push(Math.max(-4, Math.min(4, r.t))); a.effs.push(r.eff);
  }
  return Object.values(acc).map((a) => ({
    signal: a.signal, label: a.label, stat: a.stat, players: a.ts.length,
    z: r2(a.ts.reduce((p, q) => p + q, 0) / Math.sqrt(a.ts.length)),
    share_positive: r2(a.effs.filter((e) => e > 0).length / a.effs.length),
    mean_effect: r2(a.effs.reduce((p, q) => p + q, 0) / a.effs.length),
  })).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
}

const sgn = (x) => (x > 0 ? `+${x}` : `${x}`);
const r1 = (x) => Math.round(x * 10) / 10;
const short = (s) => `'${s.slice(2, 4)}-${s.slice(5)}`;
// "Victor Wembanyama '25-26–'26-27; DeMar DeRozan '24-25" (newest first, consecutive seasons merged)
function mateNames(mates) {
  const runs = [];
  for (const m of mates.filter((x) => x.name)) { const last = runs.at(-1); if (last?.name === m.name) last.to = m.season; else runs.push({ name: m.name, from: m.season, to: m.season }); }
  return runs.reverse().map((r) => `${r.name} ${short(r.from)}${r.to !== r.from ? `–${short(r.to)}` : ""}`).join("; ");
}
const NOTE = {
  half2: "season-arc effect, applies from around mid-season",
  carry_last: "recent form carries over", carry_l5: "recent form carries over",
  mate1_out: "check this season's injury report", mate2_out: "check this season's injury report",
};

// Findings grouped one line per signal (strongest first), stats ordered by |t|.
export function groupFindings(findings) {
  const by = new Map();
  for (const f of findings) (by.get(f.signal) ?? by.set(f.signal, []).get(f.signal)).push(f);
  return [...by.values()].map((fs) => {
    fs.sort((a, b) => Math.abs(b.t) - Math.abs(a.t));
    return { signal: fs[0].signal, level: fs.some((f) => f.level === "strong") ? "strong" : "notable", findings: fs };
  }).sort((a, b) => (a.level === b.level ? Math.abs(b.findings[0].t) - Math.abs(a.findings[0].t) : a.level === "strong" ? -1 : 1));
}

// One-line human description of a signal group (or a single finding).
export function describeFinding(g) {
  if (!g.findings) g = { signal: g.signal, level: g.level, findings: [g] };
  const top = g.findings[0], sig = SIGNALS.find((s) => s.key === top.signal);
  const stats = g.findings.map((f) => `${sgn(r1(f.effect))} ${STAT_LABEL[f.stat]}${g.level === "strong" && f.level !== "strong" ? " (notable)" : ""}`).join(", ");
  let head;
  if (top.mates) head = `${top.label} (${mateNames(top.mates)}) — ${top.n} games without him: ${stats}`;
  else if (top.kind === "cont") head = `${top.label}: ${stats} ${sig.unit}`;
  else head = `${top.label} (${top.n} games): ${stats}`;
  const per = top.seasons.map((s) => `${short(s.season)} ${s.effect == null ? "—" : `${sgn(r1(s.effect))} (${s.n}g)`}`).join(", ");
  let note = NOTE[top.signal] ?? "";
  if ((top.signal === "carry_last" || top.signal === "carry_l5") && top.stat === "min") note = "rotation role moves within a season: lean on recent minutes over the season average";
  return `${g.level === "strong" ? "STRONG" : "notable"} · ${head} · ${STAT_LABEL[top.stat]} by season: ${per} (t ${top.t})${note ? ` · ${note}` : ""}`;
}
