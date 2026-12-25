// Smoke for the refresh:all update checks (scripts/_refresh-checks.mjs).

import { checkStep, alertText } from "./_refresh-checks.mjs";

let pass = 0, fail = 0;
const check = (name, ok, info = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !info ? "" : ` — ${info}`}`); };

const T = Date.parse("2026-12-20T16:00:00Z");
const run = (name, json, { exit = 0, mtimeMs = T + 5000 } = {}) => checkStep(name, { exit, startedAt: T, now: T + 60000, read: () => (json ? { json, mtimeMs } : null) });
const NEW = "2026-12-20T16:00:05Z", OLD = "2026-12-06T16:00:00Z";
const nflOdds = (...books) => ({ fetched_at: NEW, by_player: { A: [{ quotes: books.map((book) => ({ book })) }] } });

check("fresh file, exit 0 → ok", run("NFL model", { fitted_at: NEW }).state === "ok");
const old = run("NFL odds", { ...nflOdds("draftkings", "fanduel"), fetched_at: OLD }, { exit: 1 });
check("failed step names the error and the data age", old.state === "failed" && /exit 1/.test(old.detail) && /14 days/.test(old.detail), old.detail);
check("exit 0 but old file → failed, even with a new mtime (git checkout restore)", run("NFL board", { fetched_at: OLD, total_props: 10 }).state === "failed");
check("file without a timestamp falls back to mtime", run("NBA players", {}).state === "ok" && run("NBA players", {}, { mtimeMs: T - 60000 }).state === "failed");
check("missing file → failed", run("NFL model", null).state === "failed");
const fdOnly = run("NFL odds", nflOdds("fanduel"));
check("one book blocked → partial, names the book", fdOnly.state === "partial" && fdOnly.detail === "no DraftKings prices", fdOnly.detail);
check("both books → ok; no prices → failed", run("NFL odds", nflOdds("fanduel", "draftkings")).state === "ok" && run("NFL odds", nflOdds()).state === "failed");
check("basketball odds: WNBA prices don't hide missing NBA", run("basketball odds", { fetched_at: NEW, by_player: { A: [{ league: "WNBA", sources: [{ book: "draftkings" }, { book: "fanduel" }] }] } }).state === "failed");
check("EPL odds: books read from the player ladders", run("EPL odds", { fetched_at: NEW, players: { 1: { props: { shots: { fanduel: {}, lambda_hat: 1 } } } } }).detail === "no DraftKings prices");
check("board with 0 props for the league → failed", run("NBA board", { fetched_at: NEW, leagues: { NBA: { total_props: 0 } } }).state === "failed" && run("NBA board", { fetched_at: NEW, leagues: { NBA: { total_props: 5 } } }).state === "ok");
check("step with no file check uses the exit code", run("NBA odds history", null).state === "ok" && run("NBA odds history", null, { exit: 1 }).state === "failed" && run("NBA odds history", null, { exit: null }).state === "failed");
const text = alertText([old, fdOnly, run("NFL model", { fitted_at: NEW })]);
check("alert lists failed and partial steps only", /NOT UPDATED \(1 of 3\)/.test(text) && /PARTLY UPDATED \(1\)/.test(text) && !/NFL model/.test(text), text);
check("alert: all good", alertText([run("NFL model", { fitted_at: NEW })]) === "ALL UPDATED: 1 of 1 steps");

console.log(`\nsmoke-refresh-checks: ${pass} PASS, ${fail} FAIL`);
if (fail) process.exit(1);
