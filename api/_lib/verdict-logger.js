// Fire-and-forget structured event sink. Three event shapes share one
// Axiom dataset, discriminated by `event_type`:
//   • "verdict" — every (player, prop, line) decision from analyze /
//     analyze-all (this is the main emit; logVerdict below).
//   • "outcome" — written by scripts/grade-outcomes.mjs after games
//     complete; carries the same join keys as the matching verdict plus
//     hit/miss/push/void.
//   • "log"    — non-verdict structured logs from the external-API libs
//     (logEvent below) so swallowed failures are queryable instead of
//     vanishing into Vercel Runtime Logs' 1-hour Hobby retention.
//
// No SDK — direct Axiom ingest API. No-ops when AXIOM_TOKEN is unset so
// local dev / unconfigured prod keep working. Network errors are caught;
// non-2xx responses (bad token, missing dataset) surface via console.warn
// so misconfiguration doesn't silently drop events.
//
// On Vercel Fluid Compute the dangling promise typically completes —
// instances stay warm across requests. Cold-instance shutdown can drop
// the occasional event; this is telemetry, not a write-once audit log.

import { getReqId } from "./request-context.js";
import { PROP_TO_FIELD } from "./prop-types.js";
import { calibratedProbOver, nbShiftOver, shrinkMean, minutesProfile, lineupMinutes, EARLY_SEASON_K, LINEUP_DAMPED } from "./basketball/dist.js";
import { lineProbs } from "./distributions.js";
import { pipelineVerdict } from "./basketball/policy.js";
import { projectProb } from "./projection.js";
import { lookupMarket, gameStartOf } from "./odds.js";

const INGEST_URL_BASE = "https://api.axiom.co/v1/datasets";
const TIMEOUT_MS = 5000;

/**
 * Emit a structured verdict event. Pass whatever you have — missing pieces
 * become null, the event still ships.
 *
 * @param {Object} args
 * @param {Object} [args.input]        { player, propType, line }
 * @param {string} [args.oddsType]     "goblin" | "standard" | "demon" | null — the PrizePicks pricing tier the analyzed line came from
 * @param {Object} [args.result]       { verdict, tier, confidence, flags, overridden, override_reasons, pre_filtered }
 * @param {Object} [args.groundTruth]  raw groundTruth from gatherGroundTruth
 * @param {Object} [args.playerInfo]   resolved player identity { nba, espn, league, ... } from resolvePlayer
 * @param {Object} [args.trace]        the per-source provenance object built inside gatherGroundTruth (scoreboard/l5/splits/...)
 * @param {Object} [args.errorInfo]    { message, name, status } when an error path emitted instead of a verdict
 * @param {string} [args.source]       "analyze" | "analyze-all" — discriminator for cross-endpoint queries
 * @param {number} [args.durationMs]   wall-clock ms from request start to emit
 */
export function logVerdict({
  input,
  oddsType,
  result,
  groundTruth,
  playerInfo,
  trace,
  errorInfo,
  source,
  durationMs,
} = {}) {
  const token = process.env.AXIOM_TOKEN;
  if (!token) return;

  const stat = canonicalStat(input?.propType);
  const direction = directionOf(input?.propType);
  // SHADOW pipeline needs a mean on EVERY line, including the ~70% the
  // pre-filter SKIPs before the engine runs: fall back to the engine's own
  // baseline (projectProb — pure, same machinery the engine uses).
  const pipeMean = shadowMean(result, groundTruth, stat, direction, input?.line);
  const dist = distFields(groundTruth?.opp_factor, pipeMean.mean, input?.line, direction);
  // The market rule only runs inside the engine, so pre-filtered lines carry
  // no market — look it up the same way (rule-market-edge) for the pipeline.
  const pipeMarket = result?.market ?? shadowMarket(groundTruth, stat, input?.line);
  // Early-season shrink (NBA only; all null elsewhere). Policy v2
  // (2026-11-03): the pipeline prices the SHRUNK model when there is one —
  // one-game means had driven the 90–100% bucket to a 29% hit rate.
  const shrink = shrinkFields(groundTruth, dist.dist_mean, input?.line, direction, oddsType, pipeMarket?.no_vig_prob);
  const pipeModelOver = shrink.shrink_p_over ?? dist.dist_p_over;

  const event = {
    _time: new Date().toISOString(),
    event_type: "verdict",
    req_id: getReqId(),
    source: source ?? null,
    // Input + join keys (used by grade-outcomes to match verdicts ↔ outcomes)
    player: input?.player ?? null,
    prop_type: input?.propType ?? null,
    line: input?.line ?? null,
    // PrizePicks pricing tier: "goblin" | "standard" | "demon" | null.
    // Lowercased so Axiom dashboards can group cleanly; null for the
    // single-prop /api/analyze path where the caller doesn't supply one.
    odds_type: oddsType ? String(oddsType).toLowerCase() : null,
    direction,
    stat_field: stat ? (PROP_TO_FIELD[stat] ?? null) : null,
    // composeGroundTruth stores ESPN's full ISO timestamp under `game.date`
    // (see api/_lib/ground-truth.js:64). Fall back to `start_time` for any
    // future change in the upstream field name.
    game_start_time: groundTruth?.game?.date ?? groundTruth?.game?.start_time ?? null,
    nba_id: playerInfo?.nba ?? groundTruth?.info?.player_id ?? null,
    espn_id: playerInfo?.espn ?? null,
    // Latency. No LLM provider/model fields on the engine-only branch.
    duration_ms: durationMs ?? null,
    // Identifies this branch's verdicts in cross-branch Axiom joins
    // (Testing/main still log llm_provider/llm_model; this branch logs
    // engine_mode="rules" instead).
    engine_mode: "rules",
    // Result
    verdict: result?.verdict ?? null,
    tier: result?.tier ?? null,
    confidence: result?.confidence ?? null,
    // Raw pre-snap engine score — null on pre-filtered SKIPs and on the
    // LLM branches (which don't compute it). Calibration uses it for a
    // finer reliability curve than the three post-snap tier bands.
    raw_score: result?.raw_score ?? null,
    // SHADOW (temporary) — the would-be tier under the score-driven
    // demote/SKIP fix; lets calibration-report size that change pre-ship.
    shadow_tier: result?.shadow_tier ?? null,
    // Stage-1 sharp-market signal (rule-market-edge). Null when odds didn't
    // cover this pick. Lets calibration slice hit rate by market agreement and
    // prove the standard-line lift. no_vig_prob is at the book line;
    // market_fair_at_line is shifted to the PrizePicks line for the bet side.
    no_vig_prob: result?.market?.no_vig_prob ?? null,
    market_fair_at_line: result?.market?.fair_at_line ?? null,
    market_line_delta: result?.market?.line_delta ?? null,
    market_edge: result?.market?.edge ?? null,
    // Stage-2 game-script context (rule-game-script). Null when odds didn't
    // cover the player's game. Lets calibration slice by scoring environment /
    // blowout. Log-only — do NOT add these to the _axiom.mjs query projection
    // until they've been ingested (Axiom's data-driven schema rejects unseen
    // fields), same caveat as the market_* fields above.
    game_total: result?.vegas?.game_total ?? null,
    team_total: result?.vegas?.team_total ?? null,
    team_spread: result?.vegas?.team_spread ?? null,
    vegas_blowout: result?.vegas?.blowout ?? null,
    // Stage-3 native model probability (rule-projection). Null without a
    // baseline. Lets calibration test the model standalone and whether
    // model+market agreement beats the market alone. Log-only — keep out of
    // the _axiom.mjs query projection until ingested.
    model_prob: result?.projection?.model_prob ?? null,
    model_dir_prob: result?.projection?.dir_prob ?? null,
    model_mean: result?.projection?.mean ?? null,
    model_sigma: result?.projection?.sigma ?? null,
    model_market_agree: result?.projection?.market_agree ?? null,
    // Stage-4 rest / schedule density (rule-rest). Null without gamelog dates.
    rest_days: result?.rest?.rest_days ?? null,
    back_to_back: result?.rest?.back_to_back ?? null,
    three_in_four: result?.rest?.three_in_four ?? null,
    // Stage-4b usage shift (rule-usage-shift). teammate_out = a star own-team
    // teammate OUT (mech2, now fed by injury-ppg enrichment); minutes_restriction
    // = confirmed own restriction (mech1). Log-only.
    usage_teammate_out: result?.usage?.teammate_out ?? null,
    usage_teammate_ppg: result?.usage?.teammate_ppg ?? null,
    usage_minutes_restriction: result?.usage?.minutes_restriction ?? null,
    flags: result?.flags ?? null,
    pre_filtered: !!result?.pre_filtered,
    // Engine: which rule modules contributed to the verdict. Empty array
    // when only the pre-filter fast-path ran (those use pre-filter:<reason>
    // form). Lets grade-outcomes attribute hit rate per rule.
    rules_fired: result?.rules_fired ?? null,
    // Error path (mutually exclusive with verdict)
    error: errorInfo?.message ?? null,
    error_name: errorInfo?.name ?? null,
    error_status: errorInfo?.status ?? null,
    // Source provenance — pass-through of gatherGroundTruth's `trace`.
    // Lets queries distinguish "framework SKIP'd correctly" from "infra
    // dropped a source so we couldn't apply a rule."
    trace: trace ?? null,
    // Slim ground truth — enough to filter by context without exporting
    // the whole blob. Add fields here as queries demand; resist shipping
    // everything (volume + token cost on Axiom's free tier).
    league: groundTruth?.league ?? null,
    season_avg: pickAvg(groundTruth?.season?.averages, input?.propType),
    l5_avg: pickAvg(groundTruth?.l5?.averages, input?.propType),
    l5_type: groundTruth?.l5?.type ?? null,
    l5_n: groundTruth?.l5?.n ?? null,
    l5_playoff_n: groundTruth?.l5?.playoff_n ?? null,
    // σ from the Stage 4 extended window; null = slope-implied fallback
    // (fewer than VARIANCE_MIN_GAMES games).
    ppg_stddev: groundTruth?.variance?.ppg_stddev ?? null,
    variance_n: groundTruth?.variance?.n ?? null,
    // Move 2 — current-series mini-baseline (playoff_series mode only).
    // Lets grade-outcomes correlate hit rate against the blend ratio
    // (BLEND_CURRENT_SERIES_RATIO in weighted-l5.js) so we can recalibrate
    // from real outcomes per series-game-number.
    current_series_n: groundTruth?.l5?.weighted?.current_series_n ?? 0,
    current_series_avg: pickAvg(groundTruth?.l5?.weighted?.current_series_averages, input?.propType),
    l5_mode: groundTruth?.l5?.weighted?.mode ?? null,
    // Outlier-dampener provenance. `outlier_present` was previously only
    // consulted internally to widen the OVER buffer (and now to demote
    // UNDER tiers); surfacing it + the reference type lets calibration
    // queries correlate hit rate against L5 volatility and verify the
    // playoff-reference fix didn't over-trigger.
    outlier_present: !!groundTruth?.l5?.weighted?.outlier_present,
    outlier_ref_type: groundTruth?.l5?.weighted?.outlier_ref_type ?? null,
    // Drop-max trimmed baseline for the target field. Lets calibration
    // queries correlate hit rate against single-game-dependent picks
    // (where the trimmed mean diverges from the full weighted mean).
    trimmed_l5_avg: pickAvg(groundTruth?.l5?.weighted?.trimmed_averages, input?.propType),
    // Move 3 — regular-season H2H baseline. n=0 when playoff path or no
    // matchup history; non-zero only when current-season gamelog had
    // games against tonight's opponent. h2h_avg is null when the gate
    // (H2H_MIN_GAMES) isn't met OR the field doesn't apply to this stat.
    h2h_n: groundTruth?.h2h?.n ?? 0,
    h2h_avg: pickAvg(groundTruth?.h2h?.averages, input?.propType),
    season_ft_pct: groundTruth?.season?.averages?.ft_pct ?? null,
    home_away: groundTruth?.home_away ?? null,
    win_prob: groundTruth?.win_prob?.player_team_pct ?? null,
    opponent: groundTruth?.opponent_team?.abbr ?? null,
    def_rank: groundTruth?.opponent_defense?.def_rank ?? null,
    // Provenance of def_rank (team-defense.js): live | snapshot | live+prior
    // | snapshot+prior | prior, which season, when fetched, the opponent's
    // games played, and def_weight = this season's share of the blended
    // rating (0 = last season only, 1 = this season only). Null when
    // def_rank is null.
    def_source: groundTruth?.opponent_defense?.source ?? null,
    def_season: groundTruth?.opponent_defense?.season ?? null,
    def_as_of: groundTruth?.opponent_defense?.as_of ?? null,
    def_games: groundTruth?.opponent_defense?.games ?? null,
    def_weight: groundTruth?.opponent_defense?.weight ?? null,
    def_prior_season: groundTruth?.opponent_defense?.prior_season ?? null,
    // SHADOW opponent-factor model (api/_lib/basketball/opponent.js) — logged
    // to be validated against graded lines before any rule uses it.
    // opp_factor = defense effect on this prop (player's stat mix),
    // opp_pace_factor = game-pace effect, opp_adj_mean = the projection mean
    // with both applied. opp_weight = this season's share of the factor.
    opp_factor: groundTruth?.opp_factor?.opp_factor ?? null,
    opp_pace_factor: groundTruth?.opp_factor?.pace_factor ?? null,
    opp_games: groundTruth?.opp_factor?.games ?? null,
    opp_weight: groundTruth?.opp_factor?.weight ?? null,
    opp_fitted_at: groundTruth?.opp_factor?.fitted_at ?? null,
    opp_adj_mean: (groundTruth?.opp_factor && typeof result?.projection?.mean === "number")
      ? +(result.projection.mean * groundTruth.opp_factor.opp_factor * groundTruth.opp_factor.pace_factor).toFixed(3)
      : null,
    // SHADOW basketball probability pipeline step 1 (api/_lib/basketball/
    // dist.js): the same engine mean and line priced with the calibrated
    // negative binomial (× matchup × per-stat mean correction c) instead of
    // Normal(mean, fixed σ). Compare dist_p_over with model_prob on graded
    // lines before anything uses it.
    ...dist,
    dist_mean_src: dist.dist_p_over != null ? pipeMean.src : null,
    // SHADOW basketball probability pipeline step 2 (basketball/policy.js):
    // calibrated model P (shrunk on NBA, pipe_model_src) blended 20/80 in
    // log-odds (policy v2; v1 = 50/50) with the de-vigged market
    // at the line, tiered on the shared pick-policy contract. pipe_tier is
    // what the pipeline WOULD issue — graded against break-even in shadow.
    pipe_market_src: result?.market ? "engine" : (pipeMarket ? "lookup" : null),
    pipe_model_src: shrink.shrink_p_over != null ? "shrink" : (dist.dist_p_over != null ? "dist" : null),
    ...pipeFields(pipeModelOver, pipeMarket?.no_vig_prob, direction, oddsType),
    // Same pipeline with the book prices moved to the PrizePicks line by the
    // fitted NB instead of the fixed-σ normal (goblins/demons sit 2–7 points
    // from the book line). Both logged until graded NBA lines pick one.
    ...nbPipeFields(groundTruth?.opp_factor?.dist, pipeMarket?.sources, input?.line, pipeModelOver, direction, oddsType),
    // SHADOW early-season shrink (dist.js shrinkMean, 2026-10-28): the
    // calibrated mean above shrunk toward the opponent model's prior-carrying
    // mean by the player's games this season, then the same pipeline. Logged
    // to be graded against pipe_* before anything uses it.
    ...shrink,
    // SHADOW known-lineup minutes (dist.js lineupMinutes, 2026-10-28): the
    // shrunk mean above with minutes from the rotation minus teammates the
    // injury report lists Out/Doubtful, rescaled to 240. lineup_damped_*: the
    // same with an out teammate's minutes damped and shared by position
    // (LINEUP_DAMPED, 2026-10-29) — both logged until graded lines pick one.
    ...lineupFields(groundTruth, dist.dist_mean, input?.line, direction, oddsType, pipeMarket?.no_vig_prob),
    ...lineupDampedFields(groundTruth, dist.dist_mean, input?.line, direction, oddsType, pipeMarket?.no_vig_prob),
    primary_defender: groundTruth?.opponent_defense?.primary_defender?.player ?? null,
    is_playoff: !!groundTruth?.series,
    series_round: groundTruth?.series?.round ?? null,
    // WNBA semis carry round "STD" (same as regular season) — slice on this.
    series_round_name: groundTruth?.series?.round_name ?? null,
    game_number: groundTruth?.series?.next_game_number ?? null,
    days_out: groundTruth?.game?.days_out ?? null,
    is_listed_injured: !!groundTruth?.player_recent?.is_listed_injured,
    prior_season_baseline: !!(groundTruth?.season?.is_prior_season || groundTruth?.l5?.is_prior_season),
  };

  ingest(token, event);
}

/**
 * Emit gradeable `verdict` events for the slate builder's market-priced legs
 * (api/build-slate.js). The slate builder bets on `market_fair_at_line` (the
 * de-vig consensus) but has no ground-truth fan-out, so it never went through
 * logVerdict — leaving the probability it actually bets on un-graded and
 * un-calibratable. These events carry the SAME join keys + market fields the
 * grader and `calibrate-market` read, so the daily grader settles them and the
 * reliability of the de-vig prob can finally be measured.
 *
 * Batched into a single ingest call (a board can price 100+ legs/request).
 * Fire-and-forget; no-ops without AXIOM_TOKEN.
 *
 * Only GRADEABLE legs are emitted: a leg needs game_start_time plus an
 * espn_id (basketball gamelog grading).
 * NOTE: is_playoff is intentionally absent — the lines snapshot doesn't carry
 * it. The grader looks in the regular-season gamelog first and falls back to
 * the postseason bucket on a date miss, so playoff legs (NBA and WNBA) still
 * settle.
 *
 * @param {Array<Object>} legs  build-slate candidates (player, stat_type,
 *   direction, line, odds_type, league, game_start_time, espn_id, nba_id,
 *   market_fair_at_line, no_vig_prob, market_line_delta)
 * @param {Object} [opts]
 * @param {string} [opts.source="build-slate"]
 */
export function logSlateLegs(legs, { source = "build-slate" } = {}) {
  const token = process.env.AXIOM_TOKEN;
  if (!token) return;
  const events = [];
  for (const l of legs || []) {
    const e = buildSlateLegEvent(l, source);
    if (e) events.push(e);
  }
  if (events.length) ingestMany(token, events);
}

// Exported for the smoke — pure (no I/O). Returns the verdict event for one
// priced leg, or null when the leg isn't gradeable.
export function buildSlateLegEvent(l, source = "build-slate") {
  if (!l) return null;
  const gameStart = l.game_start_time ?? null;
  const league = l.league ?? null;
  // Gradeable only: need a start time, and an identity the grader can resolve.
  if (!gameStart) return null;
  if (!l.espn_id) return null;
  const stat = l.stat_type ?? null;
  const direction = l.direction ?? null;
  return {
    _time: new Date().toISOString(),
    event_type: "verdict",
    req_id: getReqId(),
    source: source ?? "build-slate",
    player: l.player ?? null,
    // grader: canonicalStat strips the trailing OVER/UNDER → "Points OVER".
    prop_type: stat && direction ? `${stat} ${direction}` : stat,
    line: l.line ?? null,
    odds_type: l.odds_type ? String(l.odds_type).toLowerCase() : null,
    direction,
    stat_field: stat ? (PROP_TO_FIELD[stat] ?? null) : null,
    game_start_time: gameStart,
    nba_id: l.nba_id ?? null,
    espn_id: l.espn_id ?? null,
    engine_mode: "rules",
    // The bet side IS the market-favored direction; verdict=direction keeps the
    // row in settledBettable (non-SKIP) so it grades + feeds calibrate-market.
    verdict: direction,
    tier: null,
    confidence: null,
    no_vig_prob: typeof l.no_vig_prob === "number" ? l.no_vig_prob : null,
    market_fair_at_line: typeof l.market_fair_at_line === "number" ? l.market_fair_at_line : null,
    market_line_delta: l.market_line_delta ?? null,
    league,
    pre_filtered: false,
    rules_fired: ["market-edge"],
  };
}

/**
 * Emit a structured non-verdict event (external API failure, scrape
 * error, etc.). Same Axiom dataset, `event_type: "log"`. Fire-and-forget.
 *
 * @param {Object} args
 * @param {"warn"|"error"} args.level
 * @param {string} args.source  short identifier of the emitting subsystem (e.g., "nba-http", "espn", "balldontlie")
 * @param {string} args.message human-readable message
 * @param {string} [args.errorName]    e.g., "AbortError", "TypeError"
 * @param {number|string} [args.errorStatus] HTTP status or numeric error code, if known
 * @param {Object} [args.context]      arbitrary JSON-safe extras (url, player, season, ...)
 */
/**
 * EPL verdicts (api/_lib/epl/verdict.js) as Axiom verdict events — the
 * shadow-mode record the EPL grader (step 5) settles from FotMob. Carries the
 * same join keys as basketball (player, prop_type "<Stat> <DIR>", line,
 * direction, game_start_time) plus the FotMob player/match ids; deliberately
 * NO espn_id, so the basketball ESPN grader skips them. Pre-filtered SKIPs
 * are kept (gates are part of the audit). Fire-and-forget; no-op without
 * AXIOM_TOKEN.
 */
export function logEplVerdicts(verdicts, { source = "analyze-all" } = {}) {
  const token = process.env.AXIOM_TOKEN;
  if (!token) return;
  const now = new Date().toISOString();
  const events = (verdicts || []).map((v) => ({
    _time: now,
    event_type: "verdict",
    req_id: getReqId(),
    source,
    league: "EPL",
    engine_mode: "epl-v1",
    player: v.player ?? null,
    prop_type: v.prop_type && v.direction ? `${v.prop_type} ${v.direction}` : v.prop_type ?? null,
    line: v.line ?? null,
    direction: v.direction ?? null,
    odds_type: v.odds_type ?? null,
    game_start_time: v.game_start_time ?? null,
    fotmob_player_id: v.player_id ?? null,
    fotmob_match_id: v.match_id ?? null,
    epl_stat: v.stat ?? null,
    verdict: v.verdict ?? null,
    tier: v.tier ?? null,
    confidence: v.confidence ?? null,
    epl_prob: v.prob ?? null,
    epl_break_even: v.break_even ?? null,
    epl_edge: v.edge ?? null,
    epl_p_model: v.detail?.p_model ?? null,
    epl_p_market: v.detail?.p_market ?? null,
    epl_p_play: v.detail?.p_play ?? null,
    epl_p_start: v.detail?.p_start ?? null,
    epl_mean: v.detail?.mean ?? null,
    epl_lineup: v.detail?.lineup ?? null,
    epl_model_only: v.detail?.model_only ?? null,
    epl_policy_version: v.detail?.policy_version ?? null,
    pre_filtered: !!v.pre_filtered,
    skip_reason: v.skip_reason ?? null,
    rules_fired: v.rules_fired ?? null,
    flags: v.flags ?? null,
  }));
  // A board sweep logs thousands of verdicts — batch so no single ingest
  // request outgrows the 5s timeout.
  for (let i = 0; i < events.length; i += 500) ingestMany(token, events.slice(i, i + 500));
}

/**
 * Log NFL verdicts (api/_lib/nfl/verdict.js) to Axiom — same join keys as the
 * other leagues (player, prop_type "<Stat> <DIR>", line, direction,
 * game_start_time) plus the nflverse gsis player id + game id for the NFL
 * grader; NO espn_id, so the basketball ESPN grader skips them. Pre-filtered
 * SKIPs are kept. Fire-and-forget; no-op without AXIOM_TOKEN.
 */
export function logNflVerdicts(verdicts, { source = "analyze-all" } = {}) {
  const token = process.env.AXIOM_TOKEN;
  if (!token) return;
  const now = new Date().toISOString();
  const events = (verdicts || []).map((v) => ({
    _time: now,
    event_type: "verdict",
    req_id: getReqId(),
    source,
    league: "NFL",
    engine_mode: "nfl-v1",
    player: v.player ?? null,
    prop_type: v.prop_type && v.direction ? `${v.prop_type} ${v.direction}` : v.prop_type ?? null,
    line: v.line ?? null,
    direction: v.direction ?? null,
    odds_type: v.odds_type ?? null,
    game_start_time: v.game_start_time ?? null,
    gsis_id: v.player_id ?? null,
    nfl_game_id: v.game_id ?? null,
    nfl_stat: v.stat ?? null,
    verdict: v.verdict ?? null,
    tier: v.tier ?? null,
    confidence: v.confidence ?? null,
    nfl_prob: v.prob ?? null,
    nfl_break_even: v.break_even ?? null,
    nfl_edge: v.edge ?? null,
    nfl_p_model: v.detail?.p_model ?? null,
    nfl_p_market: v.detail?.p_market ?? null,
    // Blended P before the per-line-type shift (NFL_POLICY.lineShift, v2).
    nfl_prob_raw: v.detail?.prob_raw ?? null,
    nfl_line_shift: v.detail?.line_shift ?? null,
    nfl_mean: v.detail?.mean ?? null,
    nfl_market_mean: v.detail?.market_mean ?? null,
    nfl_tilt: v.detail?.tilt ?? null,
    nfl_book_line: v.detail?.book_line ?? null,
    nfl_book_fair_over: v.detail?.book_fair_over ?? null,
    nfl_books: v.detail?.books ?? null,
    nfl_model_only: v.detail?.model_only ?? null,
    nfl_injury: v.detail?.injury ?? null,
    nfl_policy_version: v.detail?.policy_version ?? null,
    // Leads under forward test (api/_lib/nfl/leads.js) — logged, never used.
    nfl_workload_chg: v.detail?.workload_chg ?? null,
    nfl_vacated: v.detail?.vacated ?? null,
    nfl_lead: v.detail?.lead ?? null,
    pre_filtered: !!v.pre_filtered,
    skip_reason: v.skip_reason ?? null,
    rules_fired: v.rules_fired ?? null,
    flags: v.flags ?? null,
  }));
  for (let i = 0; i < events.length; i += 500) ingestMany(token, events.slice(i, i + 500));
}

export function logEvent({ level, source, message, errorName, errorStatus, context } = {}) {
  const token = process.env.AXIOM_TOKEN;
  if (!token) return;

  const event = {
    _time: new Date().toISOString(),
    event_type: "log",
    req_id: getReqId(),
    level: level ?? "warn",
    source: source ?? null,
    message: message ?? null,
    error_name: errorName ?? null,
    error_status: errorStatus ?? null,
    context: context ?? null,
  };

  ingest(token, event);
}

// --- internals ------------------------------------------------------------

function ingest(token, event) {
  ingestMany(token, [event]);
}

// Ship one or many events in a single ingest POST (Axiom accepts an array).
// In-flight ingest requests. Callers never await an ingest, but a serverless
// function can be frozen as soon as its response is returned, killing any
// request still in flight — a production analyze-all on 2026-10-19 landed 7
// of 24 verdicts (the late engine verdicts were lost). Handlers await
// flushVerdictLogs() before returning so every event reaches Axiom.
const pending = new Set();

/** Wait (at most maxMs) for every in-flight ingest to settle. Never throws. */
export async function flushVerdictLogs(maxMs = TIMEOUT_MS) {
  if (!pending.size) return;
  let timer;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise((resolve) => { timer = setTimeout(resolve, maxMs); }),
  ]);
  clearTimeout(timer);
}

function ingestMany(token, events) {
  if (!events || !events.length) return;
  const dataset = process.env.AXIOM_DATASET || "props_verdict";
  // Not awaited here (handlers flush once, before responding). Catch network
  // errors so they never escape as unhandled rejections; surface non-2xx
  // responses (bad token, missing dataset) as warnings so misconfiguration
  // doesn't silently drop events.
  const p = fetch(`${INGEST_URL_BASE}/${encodeURIComponent(dataset)}/ingest`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
    .then(async (res) => {
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        console.warn(`[verdict-logger] axiom ingest HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
    })
    .catch((err) => {
      console.warn(`[verdict-logger] axiom ingest failed: ${err.message}`);
    });
  pending.add(p);
  p.finally(() => pending.delete(p));
}

// The engine's projection mean, or — for pre-filtered SKIPs, which never
// reach the engine — the same baseline computed directly. Never throws.
function shadowMean(result, groundTruth, stat, direction, line) {
  if (typeof result?.projection?.mean === "number") return { mean: result.projection.mean, src: "engine" };
  if (!groundTruth || !stat || typeof line !== "number") return { mean: null, src: null };
  try {
    const p = projectProb({ groundTruth, statType: stat, direction, line });
    return typeof p?.mean === "number" ? { mean: p.mean, src: "baseline" } : { mean: null, src: null };
  } catch {
    return { mean: null, src: null };
  }
}

function pipeFields(pModelOver, pMarketOver, direction, oddsType) {
  const v = pipelineVerdict({ pModelOver, pMarketOver, direction, oddsType: oddsType || "standard" });
  if (!v) return { pipe_prob: null, pipe_tier: null, pipe_edge: null, pipe_break_even: null, pipe_model_only: null, pipe_market_over: null, pipe_policy_version: null };
  return {
    pipe_prob: +v.prob.toFixed(4),
    pipe_tier: v.tier,
    pipe_edge: +v.edge.toFixed(4),
    pipe_break_even: +v.break_even.toFixed(4),
    pipe_model_only: v.model_only,
    pipe_market_over: typeof pMarketOver === "number" ? pMarketOver : null,
    pipe_policy_version: v.version,
  };
}

// Market at the line for lines the engine never saw (same lookup as
// rule-market-edge). Never throws; null when odds don't cover the pick.
function shadowMarket(groundTruth, stat, line) {
  const player = groundTruth?.info?.full_name ?? groundTruth?.player;
  if (!player || !stat || typeof line !== "number") return null;
  try {
    const m = lookupMarket({ player, stat, line, league: groundTruth?.league, startTime: gameStartOf(groundTruth) });
    return m ? { no_vig_prob: m.fair_over, sources: (m.sources ?? []).map((x) => ({ book: x.book ?? null, line: x.line, fair_over: x.fair_over })) } : null;
  } catch {
    return null;
  }
}

function nbPipeFields(distParams, sources, line, pModelOver, direction, oddsType) {
  const target = typeof line === "number" ? line : Number(line);
  const shifted = (sources ?? [])
    .map((s) => nbShiftOver({ pOver: s.fair_over, bookLine: s.line, targetLine: target, r: distParams?.r }))
    .filter((p) => typeof p === "number");
  const marketOver = shifted.length ? shifted.reduce((a, b) => a + b, 0) / shifted.length : null;
  const v = marketOver != null ? pipelineVerdict({ pModelOver, pMarketOver: marketOver, direction, oddsType: oddsType || "standard" }) : null;
  return {
    market_over_nb: marketOver != null ? +marketOver.toFixed(4) : null,
    pipe_nb_prob: v ? +v.prob.toFixed(4) : null,
    pipe_nb_tier: v ? v.tier : null,
    pipe_nb_edge: v ? +v.edge.toFixed(4) : null,
  };
}

// Shadow early-season shrink fields (see logVerdict). n = the player's games
// this season (0 when ground truth fell back to last season); minutes = the
// recency-weighted profile of his recent games. All null when the calibrated
// mean, the opponent-model rate, minutes or the line is missing.
export function shrinkFields(groundTruth, distMean, line, direction, oddsType, pMarketOver) {
  const empty = { shrink_k: null, shrink_n: null, shrink_w: null, shrink_minutes: null, shrink_opp_mean: null, shrink_mean: null, shrink_p_over: null, shrink_dir_prob: null, shrink_pipe_prob: null, shrink_pipe_tier: null, shrink_pipe_edge: null };
  // Validated on NBA only (walk-forward + real graded NBA lines).
  if (groundTruth?.league !== "NBA") return empty;
  const opp = groundTruth?.opp_factor;
  const r = opp?.dist?.r, perMin = opp?.opp_per_min, target = typeof line === "number" ? line : Number(line);
  if (typeof distMean !== "number" || typeof perMin !== "number" || !(r > 0) || !Number.isFinite(target)) return empty;
  const season = groundTruth?.season;
  const n = season?.is_prior_season ? 0 : Number(season?.averages?.games ?? 0);
  // l5.games is newest-first; minutesProfile wants newest last.
  const mins = (groundTruth?.l5?.is_prior_season ? [] : (groundTruth?.l5?.games ?? []))
    .map((g) => Number(g.minutes)).filter((m) => m > 0).reverse();
  const prof = minutesProfile(mins);
  if (!prof) return empty;
  const oppMean = perMin * prof.mean;
  const s = shrinkMean({ mean: distMean, oppMean, n });
  if (!s) return empty;
  const pOver = +lineProbs(target, s.mean, r).over.toFixed(4);
  const v = pipelineVerdict({ pModelOver: pOver, pMarketOver: typeof pMarketOver === "number" ? pMarketOver : null, direction, oddsType: oddsType || "standard" });
  return {
    shrink_k: EARLY_SEASON_K,
    shrink_n: n,
    shrink_w: +s.w.toFixed(3),
    shrink_minutes: +prof.mean.toFixed(1),
    shrink_opp_mean: +oppMean.toFixed(3),
    shrink_mean: +s.mean.toFixed(3),
    shrink_p_over: pOver,
    shrink_dir_prob: direction === "UNDER" ? +(1 - pOver).toFixed(4) : pOver,
    shrink_pipe_prob: v ? +v.prob.toFixed(4) : null,
    shrink_pipe_tier: v ? v.tier : null,
    shrink_pipe_edge: v ? +v.edge.toFixed(4) : null,
  };
}

// Shadow known-lineup fields (see logVerdict). Mean = the early-season shrink
// with minutes moved from the player's recency minutes (m0) to the
// lineup-adjusted minutes: w·calibrated·(minutes/m0) + (1−w)·opp rate·minutes.
// NBA only; all null without a rotation (artifact predates it), the player
// outside the rotation, or a missing calibrated mean / opponent rate / line.
export function lineupFields(groundTruth, distMean, line, direction, oddsType, pMarketOver) {
  const lp = lineupPriced(groundTruth, distMean, line, direction, oddsType, pMarketOver);
  if (!lp) return { lineup_m0: null, lineup_minutes: null, lineup_scale: null, lineup_out_n: null, lineup_out: null, lineup_mean: null, lineup_p_over: null, lineup_dir_prob: null, lineup_pipe_prob: null, lineup_pipe_tier: null, lineup_pipe_edge: null };
  const { lu, s, pOver, v } = lp;
  return {
    lineup_m0: +lu.m0.toFixed(1),
    lineup_minutes: +lu.minutes.toFixed(1),
    lineup_scale: +lu.scale.toFixed(3),
    lineup_out_n: lu.out.length,
    lineup_out: lu.out.length ? lu.out.join(", ") : null,
    lineup_mean: +s.mean.toFixed(3),
    lineup_p_over: pOver,
    lineup_dir_prob: direction === "UNDER" ? +(1 - pOver).toFixed(4) : pOver,
    lineup_pipe_prob: v ? +v.prob.toFixed(4) : null,
    lineup_pipe_tier: v ? v.tier : null,
    lineup_pipe_edge: v ? +v.edge.toFixed(4) : null,
  };
}

// Shadow damped-lineup fields: lineupFields with LINEUP_DAMPED (dist.js);
// m0 and the out list are the same as lineup_*, so not repeated.
export function lineupDampedFields(groundTruth, distMean, line, direction, oddsType, pMarketOver) {
  const lp = lineupPriced(groundTruth, distMean, line, direction, oddsType, pMarketOver, LINEUP_DAMPED);
  if (!lp) return { lineup_damped_minutes: null, lineup_damped_scale: null, lineup_damped_mean: null, lineup_damped_p_over: null, lineup_damped_dir_prob: null, lineup_damped_pipe_prob: null, lineup_damped_pipe_tier: null, lineup_damped_pipe_edge: null };
  const { lu, s, pOver, v } = lp;
  return {
    lineup_damped_minutes: +lu.minutes.toFixed(1),
    lineup_damped_scale: +lu.scale.toFixed(3),
    lineup_damped_mean: +s.mean.toFixed(3),
    lineup_damped_p_over: pOver,
    lineup_damped_dir_prob: direction === "UNDER" ? +(1 - pOver).toFixed(4) : pOver,
    lineup_damped_pipe_prob: v ? +v.prob.toFixed(4) : null,
    lineup_damped_pipe_tier: v ? v.tier : null,
    lineup_damped_pipe_edge: v ? +v.edge.toFixed(4) : null,
  };
}

// Lineup minutes → shrunk mean → P(over) → pipeline, shared by the two
// lineup field sets; opts = lineupMinutes alpha/beta. Null when NBA-only,
// rotation, player, calibrated mean, opponent rate or line is missing.
function lineupPriced(groundTruth, distMean, line, direction, oddsType, pMarketOver, opts = {}) {
  if (groundTruth?.league !== "NBA") return null;
  const opp = groundTruth?.opp_factor;
  const r = opp?.dist?.r, perMin = opp?.opp_per_min, target = typeof line === "number" ? line : Number(line);
  if (typeof distMean !== "number" || typeof perMin !== "number" || !(r > 0) || !Number.isFinite(target)) return null;
  const lu = lineupMinutes({ rotation: opp?.team_rotation, playerId: groundTruth?.opp_ctx?.playerId, injuries: groundTruth?.injuries?.player_team ?? [], ...opts });
  if (!lu || !(lu.m0 > 0)) return null;
  const season = groundTruth?.season;
  const n = season?.is_prior_season ? 0 : Number(season?.averages?.games ?? 0);
  const s = shrinkMean({ mean: distMean * (lu.minutes / lu.m0), oppMean: perMin * lu.minutes, n });
  if (!s) return null;
  const pOver = +lineProbs(target, s.mean, r).over.toFixed(4);
  const v = pipelineVerdict({ pModelOver: pOver, pMarketOver: typeof pMarketOver === "number" ? pMarketOver : null, direction, oddsType: oddsType || "standard" });
  return { lu, s, pOver, v };
}

// Shadow calibrated-distribution fields (see logVerdict). All null when the
// verdict has no projection mean, no line, or no fitted parameters.
function distFields(opp, mean, line, direction) {
  const d = opp?.dist;
  const res = d ? calibratedProbOver({
    params: { r: { [d.key]: d.r }, c: { [d.key]: d.c } }, key: d.key, mean,
    factor: (opp.opp_factor ?? 1) * (opp.pace_factor ?? 1), line: typeof line === "number" ? line : Number(line),
  }) : null;
  if (!res) return { dist_p_over: null, dist_dir_prob: null, dist_mean: null, dist_season: null };
  const p = +res.p_over.toFixed(4);
  return {
    dist_p_over: p,
    dist_dir_prob: direction === "UNDER" ? +(1 - p).toFixed(4) : p,
    dist_mean: +res.mean.toFixed(3),
    dist_season: d.season ?? null,
  };
}

function canonicalStat(propType) {
  if (!propType) return null;
  return String(propType).replace(/\s+(OVER|UNDER)\s*$/i, "").trim();
}

function directionOf(propType) {
  if (!propType) return null;
  if (/\sUNDER\s*$/i.test(propType)) return "UNDER";
  if (/\sOVER\s*$/i.test(propType)) return "OVER";
  return null;
}

function pickAvg(averages, propType) {
  if (!averages || !propType) return null;
  const field = PROP_TO_FIELD[canonicalStat(propType)];
  return field ? (averages[field] ?? null) : null;
}
