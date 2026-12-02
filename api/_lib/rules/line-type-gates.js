// Line-type gates — hard SKIPs that depend on the PrizePicks odds type, applied
// by the engine finalizer after every rule has run. Pure; also imported by the
// board backtest so the replay uses the exact same decision.
//
// Source: engine win/loss pattern analysis 2026-11-28 (scripts/_tmp-engine-patterns.mjs,
// 10-29 → 11-27, held in both date halves):
//   • goblin UNDER — PrizePicks goblins are OVER-only; the verdict is unplayable.
//   • standard + Rule 5h (elite defense / FT-leak suppressor) — 41% hit.
//   • standard PR OVER — 40% hit.
//   • standard OVER with a pure game-script headwind (low team total and/or
//     blowout risk, no supporting game-script signal) — 39% hit.

// rule-game-script emits "⚠️ Game-script headwind" exactly when it fired as a
// suppressor with no signal (see rule-game-script.js).
const HEADWIND = "⚠️ Game-script headwind";

/**
 * @returns {string|null} SKIP flag, or null when no gate applies
 *   (unknown oddsType → no gate).
 */
export function lineTypeGate({ oddsType, direction, statType, rulesFired = [], flags = [] }) {
  if (oddsType === "goblin" && direction === "UNDER") {
    return "⛔ Line-type gate — goblin UNDER (goblins are OVER-only) — SKIP";
  }
  if (oddsType !== "standard") return null;
  if (rulesFired.includes("5h")) {
    return "⛔ Line-type gate — Rule 5h on a standard line (41% historical) — SKIP";
  }
  if (direction === "OVER" && statType === "PR") {
    return "⛔ Line-type gate — standard PR OVER (40% historical) — SKIP";
  }
  if (direction === "OVER" && flags.some((f) => f.startsWith(HEADWIND))) {
    return "⛔ Line-type gate — standard OVER with game-script headwind (39% historical) — SKIP";
  }
  return null;
}
