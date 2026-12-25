// Did a refresh:all step really update its data? Exit codes miss some cases:
// the board import exits 0 when a league was refused, and an odds scrape can
// succeed with one book blocked. Pure except for the injected `read`.
//
//   "failed"   the step errored, or its file is older than the run / has no props
//   "partial"  the file is new but something is missing (one sportsbook)
//   "ok"

import fs from "node:fs";
import path from "node:path";

const ALL_BOOKS = ["draftkings", "fanduel"];
const nfl = (n) => `data/nfl-${n}.json`, epl = (n) => `data/epl-${n}.json`, nba = (n) => `data/nba-${n}.json`;

// Which sportsbooks actually priced something in each odds file.
const booksIn = {
  nfl: (j) => new Set([...Object.values(j.by_player ?? {}).flat().flatMap((r) => (r.quotes ?? []).map((q) => q.book)), ...Object.values(j.anytime_td ?? {}).flat().map((q) => q.book)]),
  nba: (j) => new Set(Object.values(j.by_player ?? {}).flat().filter((r) => r.league === "NBA").flatMap((r) => (r.sources ?? []).map((s) => s.book))),
  epl: (j) => new Set(Object.values(j.players ?? {}).flatMap((p) => Object.values(p.props ?? {}).flatMap((s) => ALL_BOOKS.filter((b) => s[b])))),
};

// Steps with no entry (append-only or "no new games" steps) are judged by exit
// code alone: not writing is normal for them.
export const STEP_CHECKS = {
  "basketball odds": { files: ["data/odds.json"], books: booksIn.nba },
  "NFL odds": { files: [nfl("odds")], books: booksIn.nfl },
  "EPL odds": { files: [epl("odds")], books: booksIn.epl },
  "NBA players": { files: ["data/players.json"] },
  "NBA opponent model": { files: [nba("opp-model")] },
  "WNBA opponent model": { files: ["data/wnba-opp-model.json"] },
  "NBA team defense": { files: ["data/team-defense.json"] },
  "WNBA team defense": { files: ["data/team-defense-wnba.json"] },
  "NBA team tracker": { files: [nba("team-tracker")] },
  "NBA player signals": { files: [nba("player-signals")] },
  "NBA player profiles": { files: [nba("player-profiles")] },
  "bbref splits": { files: ["data/bbref-splits.json"] },
  "NFL data": { files: [nfl("games"), nfl("player-games"), nfl("injuries"), nfl("players")] },
  "NFL model": { files: [nfl("model")] },
  "NFL profiles": { files: [nfl("profiles")] },
  "EPL data": { files: [epl("matches"), epl("players")] },
  "EPL model": { files: [epl("model")] },
  "EPL profiles": { files: [epl("team-tracker"), epl("player-profiles")] },
  "NBA board": { files: ["data/prizepicks-lines.json"], props: (j) => j.leagues?.NBA?.total_props },
  "WNBA board": { files: ["data/prizepicks-lines.json"], props: (j) => j.leagues?.WNBA?.total_props },
  "NFL board": { files: [nfl("pp-lines")], props: (j) => j.total_props },
  "EPL board": { files: [epl("pp-lines")], props: (j) => j.total_props },
};

/** { json, mtimeMs } for a repo-relative file, or null when missing/unreadable. */
export function fileReader(root) {
  return (file) => {
    try {
      const f = path.join(root, file);
      return { json: JSON.parse(fs.readFileSync(f, "utf8")), mtimeMs: fs.statSync(f).mtimeMs };
    } catch {
      return null;
    }
  };
}

// The timestamp inside the file wins: a guarded step that fails validation
// restores the old file with `git checkout`, which makes its mtime look new.
function updatedAt({ json, mtimeMs }) {
  const t = Date.parse(json?.fetched_at ?? json?.built_at ?? json?.fitted_at);
  return Number.isFinite(t) ? t : mtimeMs;
}

const age = (ms) => (ms < 3600000 ? `${Math.round(ms / 60000)} min` : ms < 48 * 3600000 ? `${Math.round(ms / 3600000)}h` : `${Math.round(ms / 86400000)} days`);

/**
 * @param {string} name       step name (STEP_CHECKS key)
 * @param {{ exit:number|null, startedAt:number, now?:number, read:(file:string)=>({json:Object, mtimeMs:number}|null) }} a
 * @returns {{ name:string, state:"ok"|"partial"|"failed", detail:string }}
 */
export function checkStep(name, { exit, startedAt, now = Date.now(), read }) {
  const spec = STEP_CHECKS[name];
  const why = exit === 0 ? [] : [exit == null ? "did not finish" : `error (exit ${exit})`];
  const missing = [];
  for (const file of spec?.files ?? []) {
    const f = read(file);
    if (!f) { why.push(`${file} is missing or unreadable`); continue; }
    const t = updatedAt(f);
    if (t < startedAt - 2000) { why.push(`${file} still has data from ${age(now - t)} ago`); continue; }
    if (spec.props && !(spec.props(f.json) > 0)) why.push(`${file} has no props for this league`);
    if (spec.books) {
      const have = spec.books(f.json);
      if (!have.size) why.push(`${file} has no player prices`);
      else for (const b of ALL_BOOKS) if (!have.has(b)) missing.push(`no ${b === "draftkings" ? "DraftKings" : "FanDuel"} prices`);
    }
  }
  if (why.length) return { name, state: "failed", detail: why.join("; ") };
  return missing.length ? { name, state: "partial", detail: missing.join("; ") } : { name, state: "ok", detail: "" };
}

/** Closing alert, printed last so it can't scroll away. */
export function alertText(results) {
  const failed = results.filter((r) => r.state === "failed"), partial = results.filter((r) => r.state === "partial");
  if (!failed.length && !partial.length) return `ALL UPDATED: ${results.length} of ${results.length} steps`;
  const L = [];
  if (failed.length) L.push(`!!!!! NOT UPDATED (${failed.length} of ${results.length}) !!!!!`, ...failed.map((r) => `  X ${r.name}: ${r.detail}`));
  if (partial.length) L.push(`!!!!! PARTLY UPDATED (${partial.length}) !!!!!`, ...partial.map((r) => `  ! ${r.name}: ${r.detail}`));
  return L.join("\n");
}
