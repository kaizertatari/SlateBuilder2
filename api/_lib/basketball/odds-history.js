// Sportsbook player-prop history (2026-12-24). data/odds.json is overwritten on
// every scrape, so line movement (open → close) was never kept. After each
// scrape, scripts/capture-odds-history.mjs appends one compact line holding only
// the props that are new or moved since the last capture:
//
//   data/basketball/odds-history/nba-<season>.jsonl
//   { t: fetched_at, fields: ["p","s","g","l","o","b"], rows: [[player, stat, game_start, line, fair_over, books], ...] }
//
// Only dated entries (DraftKings-tagged, or FanDuel with its event start) are
// kept — an undated quote can't be tied to a game. Pure helpers; read by the NBA
// player profiles (no engine rule).

export const ODDS_HISTORY_FIELDS = ["p", "s", "g", "l", "o", "b"];
export const PROB_MOVE = 0.03; // a same-line move in fair P(over) that counts as a move
const norm = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");
const etDate = (s) => new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const keyOf = (p, s, g) => `${norm(p)}|${s}|${new Date(g).toISOString()}`;

/** Parse history lines → [{ t, p, s, g, l, o, b }] in capture order. */
export function readHistory(lines) {
  const out = [];
  for (const ln of lines) {
    const rec = typeof ln === "string" ? JSON.parse(ln) : ln, f = rec.fields ?? ODDS_HISTORY_FIELDS;
    for (const row of rec.rows ?? []) { const o = { t: rec.t }; f.forEach((k, i) => { o[k] = row[i]; }); out.push(o); }
  }
  return out;
}

/** Last stored quote per player|stat|game. */
export function latestByKey(entries) {
  const m = new Map();
  for (const e of entries) m.set(keyOf(e.p, e.s, e.g), e);
  return m;
}

/**
 * Rows to append for one odds.json snapshot: every dated prop of `league` whose game has not
 * started, that is new or changed (line, |Δ fair_over| ≥ 0.005, or book count) since `latest`.
 */
export function diffSnapshot(latest, odds, { league = "NBA" } = {}) {
  const at = Date.parse(odds?.fetched_at), rows = [];
  for (const [player, props] of Object.entries(odds?.by_player ?? {})) for (const p of props) {
    if ((p.league ?? null) !== league || !p.start_time || p.line == null || p.fair_over == null) continue;
    const g = Date.parse(p.start_time);
    if (!Number.isFinite(g) || (Number.isFinite(at) && g <= at)) continue;
    const prev = latest.get(keyOf(player, p.stat, p.start_time));
    if (prev && prev.l === p.line && Math.abs(prev.o - p.fair_over) < 0.005 && prev.b === (p.books ?? null)) continue;
    rows.push([player, p.stat, new Date(p.start_time).toISOString(), p.line, p.fair_over, p.books ?? null]);
  }
  return rows;
}

/** Odds stat name → box-row field. */
export const ODDS_STAT_FIELD = { Points: "pts", Rebounds: "reb", Assists: "ast", "3-Pointers Made": "fg3m" };

/**
 * One player's line movement. entries: readHistory() output; rows: his box rows (for results).
 * next: open → latest for games not yet started. past: games with ≥2 captures before tip —
 * did the result land on the side the market moved toward (vs the closing line)?
 */
export function lineMovement(entries, name, rows = [], now = new Date()) {
  const key = norm(name), byKey = new Map();
  for (const e of entries) {
    if (norm(e.p) !== key || Date.parse(e.t) >= Date.parse(e.g)) continue;
    const k = `${e.s}|${e.g}`; (byKey.get(k) ?? byKey.set(k, []).get(k)).push(e);
  }
  const next = [], moves = [];
  for (const [k, es] of byKey) {
    es.sort((a, b) => a.t.localeCompare(b.t));
    const [stat, g] = k.split("|"), open = es[0], cur = es.at(-1);
    const lineMove = cur.l - open.l, probMove = cur.o - open.o;
    if (Date.parse(g) > now.getTime()) { next.push({ stat, start: g, open: { line: open.l, over: open.o, t: open.t }, now: { line: cur.l, over: cur.o, t: cur.t }, captures: es.length }); continue; }
    if (es.length < 2) continue;
    const dir = lineMove !== 0 ? Math.sign(lineMove) : Math.abs(probMove) >= PROB_MOVE ? Math.sign(probMove) : 0;
    const row = rows.find((r) => r.date === etDate(g)), f = ODDS_STAT_FIELD[stat];
    const actual = row && f ? row[f] : null;
    moves.push({ stat, start: g, line_move: lineMove, prob_move: r3(probMove), dir, close: cur.l, actual, hit: dir && actual != null && actual !== cur.l ? (dir > 0 ? actual > cur.l : actual < cur.l) : null });
  }
  const moved = moves.filter((m) => m.dir), graded = moved.filter((m) => m.hit != null);
  return { next: next.sort((a, b) => a.stat.localeCompare(b.stat)),
    past: { props: moves.length, moved: moved.length, avg_abs_line_move: moved.length ? r1(moved.reduce((s, m) => s + Math.abs(m.line_move), 0) / moved.length) : null,
      move_side: { n: graded.length, hit: graded.filter((m) => m.hit).length } } };
}
