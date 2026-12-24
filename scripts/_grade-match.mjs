// Shared NBA/WNBA grading core: verdict → game matching and per-stat actuals.
// Used by grade-outcomes.mjs (new grades) and regrade-graded.mjs (repairs).
//
// Matching. A verdict's game_start_time comes in two shapes for the same
// game: ESPN's UTC stamp ("2026-11-08T00:00Z") from engine verdicts and
// PrizePicks' local stamp ("2026-11-07T19:00:00.000-05:00") from slate legs
// and some board runs. The grader used to compare game_start_time.slice(0, 10)
// with the gamelog's UTC calendar date: right for the UTC stamp, a day behind
// for the local one on every evening tip — so on a back-to-back it graded the
// line with the PREVIOUS night's game, and otherwise found no game at all and
// left the verdict ungraded. Now both sides are compared as instants: the game
// whose ESPN tip-off is nearest the verdict's start, within MAX_TIP_GAP_MS
// (consecutive games of one player are ≥ ~20 h apart; a posted start and the
// real tip differ by minutes).

export const MAX_TIP_GAP_MS = 12 * 3600 * 1000;

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** UTC calendar day (YYYY-MM-DD) of an ISO instant, or null. */
export function utcDay(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

/**
 * UTC calendar day of a gamelog `date`. fmtDate (string-utils.js) builds
 * "MMM DD, YYYY" from the UTC parts of ESPN's gameDate, so parse it as UTC —
 * `new Date("Nov 07, 2026")` would read it in the machine's time zone.
 */
export function gamelogDay(date) {
  const s = String(date ?? "").trim();
  const m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(s);
  if (m && m[1] in MONTHS) return new Date(Date.UTC(Number(m[3]), MONTHS[m[1]], Number(m[2]))).toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return utcDay(s);
}

/**
 * The gamelog entry a verdict refers to, or null (not played yet / postponed /
 * not in the log). Entries carrying `tip_utc` are matched by nearest tip-off
 * within MAX_TIP_GAP_MS; entries without it (older gamelog shape) fall back to
 * the UTC day of the verdict's start instant.
 */
export function findGameForStart(games, gameStart) {
  const t = Date.parse(gameStart);
  if (!Number.isFinite(t) || !Array.isArray(games) || !games.length) return null;
  let best = null, gap = Infinity, timed = 0;
  for (const g of games) {
    const s = Date.parse(g?.tip_utc);
    if (!Number.isFinite(s)) continue;
    timed++;
    const d = Math.abs(s - t);
    if (d < gap) { gap = d; best = g; }
  }
  if (timed) return gap <= MAX_TIP_GAP_MS ? best : null;
  const day = utcDay(gameStart);
  return games.find((g) => gamelogDay(g?.date) === day) ?? null;
}

export function num(v) {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Per-stat extractor against an ESPN gamelog entry. Composites are summed
// in JS so we don't depend on the gamelog shipping a PRA/PR/PA/RA field
// (it doesn't — getLastNGames computes PRA but not the partials).
//
// Fantasy Score uses the FanDuel formula:
//   pts + 1.2·reb + 1.5·ast + 3·stl + 3·blk − 1·tov
// matching api/_lib/ground-truth.js fantasyScoreFanDuel. Missing tov in the
// gamelog (rare; ESPN ships TO in the column map) underestimates the
// penalty by at most ~2-3 pts on a ~50-pt baseline — acceptable risk for
// hit/miss decisions; if it becomes a problem we can return null and
// treat the grade as unknown like postponed games.
export const STAT_TO_ACTUAL = {
  Points: (g) => num(g.pts),
  Rebounds: (g) => num(g.reb),
  Assists: (g) => num(g.ast),
  PRA: (g) => num(g.pts) + num(g.reb) + num(g.ast),
  PR: (g) => num(g.pts) + num(g.reb),
  PA: (g) => num(g.pts) + num(g.ast),
  RA: (g) => num(g.reb) + num(g.ast),
  "3-Pointers Made": (g) => num(g.fg3m),
  "3-Pointers Attempted": (g) => num(g.fg3a),
  "FG Attempted": (g) => num(g.fga),
  "Blocks+Steals": (g) => num(g.blk) + num(g.stl),
  "Fantasy Score": (g) =>
    num(g.pts)
    + 1.2 * num(g.reb)
    + 1.5 * num(g.ast)
    + 3 * num(g.stl)
    + 3 * num(g.blk)
    - num(g.tov),
};

export function canonicalStat(propType) {
  if (!propType) return null;
  return String(propType).replace(/\s+(OVER|UNDER)\s*$/i, "").trim();
}

export function gradeRaw(actual, line, direction) {
  if (!Number.isFinite(actual) || !Number.isFinite(line)) return "miss";
  if (actual === line) return "push";
  if (String(direction).toUpperCase() === "OVER") return actual > line ? "hit" : "miss";
  return actual < line ? "hit" : "miss";
}

/** Outcome for one verdict against its gamelog entry (DNP → void), or null for an unknown stat. */
export function outcomeFor(verdict, entry) {
  const getActual = STAT_TO_ACTUAL[canonicalStat(verdict.prop_type)];
  if (!getActual) return null;
  if (num(entry.minutes) === 0) return { hit_or_miss: "void", reason: "dnp", actual_value: null };
  const actual = getActual(entry);
  return { hit_or_miss: gradeRaw(actual, num(verdict.line), verdict.direction), reason: null, actual_value: actual };
}

/** Gamelog context stored next to an outcome, for sanity-checking the join. */
export function gameContext(entry) {
  return {
    game_id: entry.game_id,
    matchup: entry.matchup,
    minutes: num(entry.minutes),
    pts: num(entry.pts),
    reb: num(entry.reb),
    ast: num(entry.ast),
  };
}
