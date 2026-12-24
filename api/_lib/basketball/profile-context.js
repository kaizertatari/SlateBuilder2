// Prop context for the NBA player profiles (2026-12-24). Pure helpers used by
// player-profiles.js:
//   ladder         share of games OVER each PrizePicks-style .5 line (the goblin tail)
//   statBlock      consistency for every PP stat (+ ladder when the sample allows)
//   roleWindow     games since his current role began (starting status, team, key
//                  teammate out / back) — season numbers mix roles
//   opportunity    L5 / L10 vs season volume: box (min, FGA, 3PA, FTA, usage) and
//                  tracking (touches, potential assists, rebound chances, drives)
//                  from the daily season-to-date snapshots, by differencing
//   marketRecord   his graded PP lines vs the book price at the line
//   injuryReturn   current absence / recent return: games since, minutes vs before,
//                  reason from the pregame injury captures
// Read by no rule — scouting context.

const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
const etDate = (s) => new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const norm = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");

// Every stat PrizePicks posts for NBA players (the engine maps a subset; the profile covers all).
export const PROP_STATS = [
  ["pts", "Points"], ["reb", "Rebounds"], ["ast", "Assists"], ["fg3m", "3PM"], ["pra", "PRA"], ["pr", "Pts+Reb"], ["pa", "Pts+Ast"], ["ra", "Reb+Ast"],
  ["stl", "Steals"], ["blk", "Blocks"], ["bs", "Blk+Stl"], ["tov", "Turnovers"], ["fg3a", "3PA"], ["fga", "FGA"], ["ftm", "FTM"], ["fant", "Fantasy"], ["min", "Minutes"],
];
export const CORE_STATS = ["pts", "reb", "ast", "fg3m", "pra", "fant", "min"];

/** { mean, sd, cv, floor (p10), median, ceiling (p90), n } */
export function consistency(values) {
  const m = mean(values), s = sd(values);
  return { n: values.length, mean: r1(m), sd: r1(s), cv: r3(m > 0 ? s / m : NaN), floor: r1(quantile(values, 0.1)), median: r1(quantile(values, 0.5)), ceiling: r1(quantile(values, 0.9)) };
}

// ── line ladder ────────────────────────────────────────────────────────────
export const LADDER_MIN_N = 8;
/**
 * Share of games strictly OVER each .5 line from just under his ~3rd-percentile game to his
 * ~97th: { from, n, over: [...] } where over[i] is the share above line from + i.
 * (A PP line x.5 hits OVER on x+1 or more; fantasy works the same — strictly above the line.)
 */
export function ladder(values, { minN = LADDER_MIN_N } = {}) {
  const v = values.filter(Number.isFinite);
  if (v.length < minN) return null;
  const lo = Math.max(0, Math.floor(quantile(v, 0.03))), hi = Math.ceil(quantile(v, 0.97));
  const from = Math.max(0.5, lo - 0.5), over = [];
  for (let L = from; L <= hi + 0.5; L += 1) over.push(r2(v.filter((x) => x > L).length / v.length));
  return { from, n: v.length, over };
}
/** Over-rate at a line from a ladder (null off the ladder's range: ≥ ~97% below it, ≤ ~3% above). */
export function ladderAt(l, line) {
  if (!l) return null;
  const i = Math.round(line - l.from);
  return i >= 0 && i < l.over.length && Math.abs(l.from + i - line) < 1e-9 ? l.over[i] : null;
}

/** Consistency for every PP stat (+ ladders once the sample is big enough). */
export function statBlock(rows, { withLadder = true } = {}) {
  const out = { n: rows.length, consistency: {}, ladder: {} };
  for (const [k] of PROP_STATS) {
    const v = rows.map((r) => r[k]).filter(Number.isFinite);
    out.consistency[k] = consistency(v);
    if (withLadder && k !== "min") out.ladder[k] = ladder(v);
  }
  return out;
}

// ── current-role window ────────────────────────────────────────────────────
// key teammates = his team's top KEY_MATES rotation players by usage × minutes (≥5 games with the team)
export const ROLE_WINDOW_MIN = 3, KEY_MATES = 4, KEY_MATE_MIN_GAMES = 5, KEY_MATE_ABSENT = 2, KEY_MATE_RETURN = 3;
const trailing = (seq, val) => { let k = 0; for (let i = seq.length - 1; i >= 0 && seq[i] === val; i--) k++; return k; };
/**
 * Games since his current role began. A role break is (latest wins — every break is a state
 * still in force, so games after the latest one have all of them):
 *  - joined this team (trade / signing)
 *  - starting status flipped (current run of starts / bench games)
 *  - a key teammate (top-4 on the team by usage × minutes, ≥5 games with it) has missed the last 2+ team games
 *  - a key teammate came back after missing 3+ straight, or he did
 * rows: his rows on `team` (date order); allRows: all his rows this season;
 * teamGames: [{ game_id, date }] (date order); mates: [{ id, name }] key teammates;
 * playedIn(game_id, id) → bool.
 */
export function roleWindow({ rows, allRows = rows, team, teamGames, mates, playedIn }) {
  if (!rows.length) return null;
  const breaks = [];
  if (allRows.length > rows.length) breaks.push({ date: rows[0].date, why: `joined ${team}` });
  const st = rows.map((r) => !!r.starter), run = trailing(st, st.at(-1));
  if (run < rows.length) breaks.push({ date: rows[rows.length - run].date, why: st.at(-1) ? `starting (last ${run})` : `off the bench (last ${run})` });
  const tg = teamGames.filter((g) => g.date >= rows[0].date);
  // his own return after missing KEY_MATE_RETURN+ straight (minutes ramp / new rotation)
  const mine = new Set(rows.map((r) => r.game_id)), self = tg.map((g) => mine.has(g.game_id)), selfOn = trailing(self, true);
  const selfMissed = selfOn ? trailing(self.slice(0, self.length - selfOn), false) : 0;
  if (selfMissed >= KEY_MATE_RETURN) breaks.push({ date: tg[self.length - selfOn].date, why: `back from missing ${selfMissed} straight` });
  for (const m of mates) {
    const seq = tg.map((g) => playedIn(g.game_id, m.id)), out = trailing(seq, false);
    if (out >= KEY_MATE_ABSENT && out < seq.length) { breaks.push({ date: tg[seq.length - out].date, why: `${m.name} out (missed last ${out})` }); continue; }
    if (out > 0) continue;
    const on = trailing(seq, true), missed = trailing(seq.slice(0, seq.length - on), false);
    if (missed >= KEY_MATE_RETURN) breaks.push({ date: tg[seq.length - on].date, why: `${m.name} back (after missing ${missed})` });
  }
  const since = breaks.length ? breaks.map((b) => b.date).sort().at(-1) : rows[0].date;
  const win = rows.filter((r) => r.date >= since);
  return { since, n: win.length, reasons: breaks.filter((b) => b.date === since).map((b) => b.why), earlier: breaks.filter((b) => b.date !== since).map((b) => b.why),
    stats: win.length >= ROLE_WINDOW_MIN ? statBlock(win, { withLadder: win.length >= LADDER_MIN_N }) : null };
}

// ── opportunity: L5 / L10 vs season ────────────────────────────────────────
export const BOX_OPP = ["min", "fga", "fg3a", "fta", "usg"];
export const TRK_OPP = ["touches", "time_of_poss", "drives", "potential_ast", "reb_chances", "cs_fga", "pu_fga"];
// Flag a role change when the recent window moves ≥ the share below vs season (season level
// meaningful) AND is significant vs his own earlier games: z = (recent − earlier) /
// (game-to-game SD · √(1/n_recent + 1/n_earlier)) ≥ OPP_Z. Backtest (box stats FGA/3PA/FTA/min,
// last 5 vs earlier, next 3 games), 2026-12-24: any 5-game move stays on its side 64% of the
// time; the share-only rule (no z) 74–76% but flagged 22–31% of checks; z ≥ 2.5 86–88% on
// 2–4% of checks, both seasons. Tracking stats have no per-game values (season snapshots
// differenced), so their SD is his CV on the closest box stat (proxy) × his season level,
// floored at Poisson √level — an approximation, not backtested.
export const OPP_Z = 2.5;
const OPP_FLAGS = [["min", "minutes", 0.15, 15], ["fga", "FGA", 0.2, 5], ["fg3a", "3PA", 0.25, 3], ["usg", "usage", 0.12, 0.12],
  ["potential_ast", "potential assists", 0.2, 2, "ast"], ["reb_chances", "rebound chances", 0.15, 4, "reb"], ["touches", "touches", 0.15, 20, "fga"], ["drives", "drives", 0.25, 3, "fga"]];
const sdOf = (v) => { const m = mean(v); return v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1)) : null; };
/**
 * rows: his box rows (date order). hist: his tracking snapshots [{ date, gp, <TRK_OPP fields> }]
 * (season-to-date per-game averages, one per day). A window's per-game value = difference of
 * season totals between two snapshots / games between them — the snapshots are rounded to
 * 0.1, so expect ±0.1–0.2 noise on a 5-game window.
 */
export function opportunity(rows, hist = []) {
  const box = {};
  for (const k of BOX_OPP) {
    const v = rows.map((r) => r[k]).filter(Number.isFinite), f = k === "usg" ? r3 : r1;
    box[k] = { season: f(mean(v)), l5: f(mean(v.slice(-5))), l10: f(mean(v.slice(-10))) };
  }
  let tracking = null;
  const hs = hist.filter((h) => Number.isFinite(h.gp)).sort((a, b) => a.date.localeCompare(b.date));
  if (hs.length) {
    const cur = hs.at(-1);
    const win = (w) => {
      let then = [...hs].reverse().find((h) => h.gp <= cur.gp - w);
      if (!then) { const first = hs[0]; if (cur.gp - first.gp >= 3) then = first; }
      if (!then) return null;
      const n = cur.gp - then.gp, o = { n, from: then.date };
      for (const k of TRK_OPP) o[k] = Number.isFinite(cur[k]) && Number.isFinite(then[k]) ? r1((cur[k] * cur.gp - then[k] * then.gp) / n) : null;
      return o;
    };
    tracking = { as_of: cur.date, gp: cur.gp, season: Object.fromEntries(TRK_OPP.map((k) => [k, cur[k] ?? null])), l5: win(5), l10: win(10) };
  }
  const flags = [], flag_detail = [];
  if (rows.length >= 8) for (const [k, lab, th, minLevel, proxy] of OPP_FLAGS) {
    let season, recent, n, total, sd;
    if (proxy) {
      const w = tracking && (tracking.l5 ?? tracking.l10);
      if (!w) continue;
      season = tracking.season[k]; recent = w[k]; n = w.n; total = tracking.gp;
      const pv = rows.map((r) => r[proxy]).filter(Number.isFinite), pm = mean(pv), psd = sdOf(pv);
      // counts: never below Poisson noise (√level) — a box CV understates it on small levels (drives 3–4)
      sd = pm > 0 && psd != null && season > 0 ? Math.max((psd / pm) * season, Math.sqrt(season)) : null;
    } else {
      const v = rows.map((r) => r[k]).filter(Number.isFinite);
      season = mean(v); n = Math.min(5, v.length); recent = mean(v.slice(-n)); total = v.length; sd = sdOf(v);
    }
    if (![season, recent, sd].every(Number.isFinite) || season < minLevel || sd <= 0 || total - n < 3) continue;
    const earlier = (season * total - recent * n) / (total - n), d = recent / season - 1;
    const z = (recent - earlier) / (sd * Math.sqrt(1 / n + 1 / (total - n)));
    if (Math.abs(d) < th || Math.abs(z) < OPP_Z) continue;
    const fmt = (x) => (k === "usg" ? Math.round(x * 100) + "%" : r1(x));
    flags.push(`${lab} ${d > 0 ? "up" : "down"} ${Math.round(Math.abs(d) * 100)}% (last ${n}: ${fmt(recent)} vs ${fmt(earlier)} before, z ${r1(Math.abs(z))}${proxy ? ", SD from " + proxy.toUpperCase() : ""})`);
    flag_detail.push({ stat: k, dir: d > 0 ? "up" : "down", recent: k === "usg" ? r3(recent) : r1(recent), earlier: k === "usg" ? r3(earlier) : r1(earlier), season: k === "usg" ? r3(season) : r1(season), n, z: r1(z), sd_from: proxy ?? k });
  }
  return { box, tracking, flags, flag_detail };
}

// ── market record (graded store) ───────────────────────────────────────────
/**
 * His graded PP lines that carried a book price at the line. market_fair_at_line is the book's
 * no-vig P(BET SIDE) — converted to P(over) here. One entry per stat|line|type|date (both
 * directions of a line are one line). Pushes dropped. Lines within a game are correlated.
 */
export function marketRecord(rows) {
  const seen = new Map();
  for (const r of rows) {
    const o = r.outcome;
    if (!o || o.actual_value == null || r.market_fair_at_line == null || !r.direction) continue;
    const stat = String(r.prop_type).replace(/\s+(OVER|UNDER)$/, ""), key = `${stat}|${r.line}|${r.odds_type}|${etDate(r.game_start_time)}`;
    if (seen.has(key)) continue;
    const pOver = r.direction === "UNDER" ? 1 - r.market_fair_at_line : r.market_fair_at_line;
    seen.set(key, { type: r.odds_type ?? "standard", pOver, actual: o.actual_value, line: r.line, delta: r.market_line_delta });
  }
  const acc = {};
  for (const l of seen.values()) {
    if (l.actual === l.line) continue;
    const a = (acc[l.type] ??= { n: 0, book: 0, over: 0, fav: 0, delta: 0, nd: 0, b80: { n: 0, hit: 0 } }), ov = l.actual > l.line;
    a.n++; a.book += l.pOver; if (ov) a.over++; if ((l.pOver >= 0.5) === ov) a.fav++;
    if (Number.isFinite(l.delta)) { a.delta += l.delta; a.nd++; }
    if (l.pOver >= 0.8) { a.b80.n++; if (ov) a.b80.hit++; }
  }
  const out = {};
  for (const [t, a] of Object.entries(acc)) out[t] = { n: a.n, book_over: r3(a.book / a.n), over_rate: r3(a.over / a.n), residual: r3((a.over - a.book) / a.n),
    book_side_hit: r3(a.fav / a.n), pp_minus_book_line: a.nd ? r1(a.delta / a.nd) : null, book80: a.b80 };
  return out;
}

// ── injury return ──────────────────────────────────────────────────────────
export const RETURN_RECENT = 10, MIN_CAP_DROP = 4, INJURY_CAPTURES_FROM = "2026-10-28";
/** Latest pregame-capture entry for this player between two ET dates (inclusive). */
export function injuryReason(captures, name, fromDate, toDate) {
  const key = norm(name); let hit = null;
  for (const c of captures ?? []) {
    const d = c.captured_at ? etDate(c.captured_at) : null;
    if (!d || d < fromDate || d > toDate) continue;
    for (const t of c.injuries ?? []) for (const i of t.injuries ?? []) if (norm(i.player) === key) hit = { status: i.status, injury: (i.detail?.match(/\(([^)]+)\)/) ?? [])[1] ?? null, detail: i.detail ? i.detail.split(/(?<=\.)\s/)[0] : "", captured_at: c.captured_at };
  }
  return hit;
}
const dayBefore = (d) => new Date(Date.parse(d) - 864e5).toISOString().slice(0, 10);
/**
 * rows: his rows on this team (date order); teamGames: [{ game_id, date }] (date order);
 * playedIn(game_id, id); captures: pregame snapshots; status: current report entry or null.
 * state: "out" (missed the team's latest games) | "returned" (back within RETURN_RECENT games) | "healthy".
 */
export function injuryReturn({ id, name, rows, teamGames, playedIn, captures = [], status = null }) {
  if (!rows.length) return null;
  const tg = teamGames.filter((g) => g.date >= rows[0].date), seq = tg.map((g) => playedIn(g.game_id, id));
  const captured = (from, to) => (captures ?? []).some((c) => c.captured_at && etDate(c.captured_at) >= dayBefore(from) && etDate(c.captured_at) <= to);
  const reasonFor = (from, to) => injuryReason(captures, name, dayBefore(from), to)
    ?? { status: null, injury: null, detail: from < INJURY_CAPTURES_FROM ? "before the injury captures began (2026-10-28)"
      : captured(from, to) ? "not on the injury report in any capture — rest / personal / coach's decision?" : "no injury capture during that stretch (capture gap) — reason unknown" };
  const out = trailing(seq, false);
  if (out > 0) {
    const from = tg[seq.length - out].date;
    return { state: "out", missed: out, missed_from: from, status: status?.status ?? null, reason: reasonFor(from, "9999-12-31") };
  }
  const on = trailing(seq, true), missed = trailing(seq.slice(0, seq.length - on), false);
  if (!missed) return { state: "healthy", games_since: on };
  const fromIdx = seq.length - on - missed, missedFrom = tg[fromIdx].date, returned = tg[seq.length - on].date;
  const since = rows.filter((r) => r.date >= returned), before = rows.filter((r) => r.date < missedFrom).slice(-10);
  const minBefore = mean(before.map((r) => r.min)), first = since.slice(0, 3).map((r) => r.min);
  return { state: on <= RETURN_RECENT ? "returned" : "healthy", missed, missed_from: missedFrom, returned_on: returned, games_since: on,
    min_before: r1(minBefore), min_since: since.slice(0, 5).map((r) => r1(r.min)),
    min_cap: before.length >= 3 && first.length > 0 && mean(first) <= minBefore - MIN_CAP_DROP,
    reason: reasonFor(missedFrom, returned) };
}
