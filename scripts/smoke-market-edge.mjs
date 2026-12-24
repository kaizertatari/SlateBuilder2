// Unit smoke for rule-market-edge (no network; injects a synthetic market).
//   node scripts/smoke-market-edge.mjs
import { apply } from "../api/_lib/rules/rule-market-edge.js";
import { setOdds } from "../api/_lib/odds.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error("  FAIL: " + m); } };
const ctx = (player, stat, direction, line, league) => ({ groundTruth: { player, info: { full_name: player }, league }, statType: stat, direction, line });
const setOne = ({ player = "Test Player", stat = "Points", line = 16.5, fair_over }) =>
  setOdds({ source: "draftkings", league: "WNBA", by_player: { [player]: [{ stat, line, over_american: -110, under_american: -110, fair_over }] }, games: {} });

// A) market supports the OVER → signals + positive confidence, no skip
setOne({ fair_over: 0.62 });
let r = apply(ctx("Test Player", "Points", "OVER", 16.5));
ok(r.fired && !r.hard_skip && r.signals_added === 2 && r.confidence_delta > 0, "A support → 2 signals, +conf");
ok(r._market && Math.abs(r._market.fair_at_line - 0.62) < 0.001, "A fair_at_line = 0.62");

// B) market strongly disagrees with the OVER → SKIP
setOne({ fair_over: 0.35 });
r = apply(ctx("Test Player", "Points", "OVER", 16.5));
ok(r.fired && r.hard_skip && r.tier_cap === "SKIP", "B strong disagree → SKIP");

// C) mild disagreement → suppressor, cap A
setOne({ fair_over: 0.45 });
r = apply(ctx("Test Player", "Points", "OVER", 16.5));
ok(r.fired && r.suppressor && r.tier_cap === "A" && !r.hard_skip, "C mild disagree → cap A");

// D) UNDER bet, low over-fair → high under-fair → supported
setOne({ fair_over: 0.35 });
r = apply(ctx("Test Player", "Points", "UNDER", 16.5));
ok(r.fired && r.signals_added === 2 && !r.hard_skip, "D under supported when over-fair low");

// E) line shift: PP line 1pt below book → fair P(over) rises (within reliability cap)
setOne({ stat: "Points", line: 16.5, fair_over: 0.50 });
r = apply(ctx("Test Player", "Points", "OVER", 15.5));
ok(r.fired && r._market.fair_at_line > 0.54 && r._market.line_delta === -1, `E shift raises fair (got ${r._market?.fair_at_line})`);

// F) no matching market → no-op (NBA today / unmatched names)
setOdds({ source: "draftkings", by_player: {}, games: {} });
r = apply(ctx("Nobody", "Points", "OVER", 16.5));
ok(r.fired === false, "F no market → fired:false");

// Stage 5 — per-league market tuning. Set a league-tagged single-book entry.
const setLeagueOne = (league, fair_over, line = 16.5) =>
  setOdds({ source: "dk", league, by_player: { "Test Player": [{ stat: "Points", league, line, over_american: -110, under_american: -110, fair_over, sources: [{ book: "dk", line, over_american: -110, under_american: -110, fair_over }] }] }, games: {} });

// G) looser WNBA signal threshold: pDir 0.55 signals in WNBA (sig1 0.54), not NBA (0.56)
setLeagueOne("WNBA", 0.55);
const wSig = apply(ctx("Test Player", "Points", "OVER", 16.5, "WNBA")).signals_added;
setLeagueOne("NBA", 0.55);
const nSig = apply(ctx("Test Player", "Points", "OVER", 16.5, "NBA")).signals_added;
ok(wSig >= 1 && nSig === 0, `G WNBA acts on a 0.55 edge (WNBA ${wSig} sig, NBA ${nSig})`);

// H) WNBA tolerates a larger line gap: an 8pt gap off a 24.5 book line is
// priced in WNBA (cap 1.25σ ≈ 8.8pt) but discarded in NBA (0.9σ ≈ 7.7pt)
setLeagueOne("WNBA", 0.50, 24.5);
const wPriced = apply(ctx("Test Player", "Points", "OVER", 16.5, "WNBA")).fired;
setLeagueOne("NBA", 0.50, 24.5);
const nPriced = apply(ctx("Test Player", "Points", "OVER", 16.5, "NBA")).fired;
ok(wPriced && !nPriced, `H WNBA prices an 8pt gap, NBA discards it (WNBA ${wPriced}, NBA ${nPriced})`);

// I) goblin line 5pt under a 15.5 book line: priced from the fitted normal
// (the old linear shift discarded it), saturating well short of the clamp
setLeagueOne("WNBA", 0.52, 15.5);
r = apply(ctx("Test Player", "Points", "OVER", 10.5, "WNBA"));
ok(r.fired && r._market.fair_at_line > 0.72 && r._market.fair_at_line < 0.82 && r.signals_added === 2,
  `I goblin 5pt below book priced ~0.77 (got ${r._market?.fair_at_line})`);

// J) threes use Poisson: 2.5 book at 0.5765 → λ≈3 → P(≥2) ≈ 0.80
setOdds({ source: "dk", league: "WNBA", by_player: { "Test Player": [{ stat: "3-Pointers Made", league: "WNBA", line: 2.5, fair_over: 0.5765, sources: [{ book: "dk", line: 2.5, over_american: -140, under_american: 110, fair_over: 0.5765 }] }] }, games: {} });
r = apply(ctx("Test Player", "3-Pointers Made", "OVER", 1.5, "WNBA"));
ok(r.fired && Math.abs(r._market.fair_at_line - 0.80) < 0.01, `J threes Poisson 2.5→1.5 ≈ 0.80 (got ${r._market?.fair_at_line})`);

// K) same-game guard (2026-12-23): odds.json is keyed by player name, so a
// snapshot scraped for an earlier slate must not price a later game's line.
{
  const q = (start_time) => ({ stat: "Points", league: "NBA", line: 25.5, fair_over: 0.7, start_time, sources: [{ book: "dk", line: 25.5, fair_over: 0.7 }] });
  const gctx = (date) => ({ groundTruth: { player: "Test Player", info: { full_name: "Test Player" }, league: "NBA", game: { date } }, statType: "Points", direction: "OVER", line: 25.5 });
  setOdds({ fetched_at: "2026-12-23T21:00:00Z", by_player: { "Test Player": [q("2026-12-24T00:40:00Z")] }, games: {} });
  r = apply(gctx("2026-12-25T17:00Z"));
  ok(!r.fired, "K1 quote for the 12-23 game does not price the Christmas line");
  r = apply(gctx("2026-12-24T00:30Z"));
  ok(r.fired && Math.abs(r._market.fair_at_line - 0.7) < 0.001, "K2 same game (10 min apart) still prices");
  r = apply({ ...gctx(null), groundTruth: { player: "Test Player", info: { full_name: "Test Player" }, league: "NBA" } });
  ok(r.fired, "K3 no game start on the context → legacy name-only lookup");
  // undated quote (older snapshot / FD-only before start times were stored):
  // trusted only for a game starting within a day after the scrape
  setOdds({ fetched_at: "2026-12-23T21:00:00Z", by_player: { "Test Player": [q(undefined)] }, games: {} });
  r = apply(gctx("2026-12-24T00:40Z"));
  ok(r.fired, "K4 undated quote prices tonight's game");
  r = apply(gctx("2026-12-26T01:00Z"));
  ok(!r.fired, "K5 undated quote does not price a game two days out");
  // two dated quotes for the same stat (back-to-back): the matching one wins
  setOdds({ fetched_at: "2026-12-23T21:00:00Z", by_player: { "Test Player": [q("2026-12-24T00:40:00Z"), { ...q("2026-12-25T00:10:00Z"), fair_over: 0.4, sources: [{ book: "dk", line: 25.5, fair_over: 0.4 }] }] }, games: {} });
  r = apply(gctx("2026-12-25T00:00Z"));
  ok(r.fired && Math.abs(r._market.fair_at_line - 0.4) < 0.001, `K6 back-to-back picks the matching game's quote (got ${r._market?.fair_at_line})`);
}

setOdds(null);
console.log(`\nsmoke-market-edge: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
