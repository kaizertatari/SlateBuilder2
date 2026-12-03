// Line-type gates — hard SKIPs that depend on the PrizePicks odds type, applied
// by the engine finalizer after every rule has run. Pure; also imported by the
// board backtest so the replay uses the exact same decision.
//
//   • goblin UNDER — PrizePicks goblins are OVER-only; the verdict is unplayable.
//
// The three standard-line gates added 2026-11-28 (Rule 5h, PR OVER, game-script
// headwind) were removed at the 2026-12-03 joint review: out of sample
// (11-28 → 12-02) the picks they blocked hit 47-35 (57.3%) vs ~51% for the
// standard picks they kept — an in-sample fit (scripts/_tmp-gates-forward.mjs).

/**
 * @returns {string|null} SKIP flag, or null when no gate applies
 *   (unknown oddsType → no gate).
 */
export function lineTypeGate({ oddsType, direction }) {
  if (oddsType === "goblin" && direction === "UNDER") {
    return "⛔ Line-type gate — goblin UNDER (goblins are OVER-only) — SKIP";
  }
  return null;
}
