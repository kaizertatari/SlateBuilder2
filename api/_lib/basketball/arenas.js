// NBA arena locations + schedule load (rest, 3-in-4, 4-in-6, travel, time zones).
// Coordinates are the home arenas; `tz` is the standard-time UTC offset
// (Phoenix keeps -7 all year, so it matches Pacific during DST — the season is
// mostly standard time). Neutral-site games (NBA Cup Las Vegas, international)
// are treated as played in the home team's arena.

export const ARENAS = {
  ATL: [33.757, -84.396, -5], BOS: [42.366, -71.062, -5], BKN: [40.683, -73.975, -5], CHA: [35.225, -80.839, -5],
  CHI: [41.881, -87.674, -6], CLE: [41.497, -81.688, -5], DAL: [32.790, -96.810, -6], DEN: [39.749, -105.008, -7],
  DET: [42.341, -83.055, -5], GSW: [37.768, -122.388, -8], HOU: [29.751, -95.362, -6], IND: [39.764, -86.155, -5],
  LAC: [33.945, -118.343, -8], LAL: [34.043, -118.267, -8], MEM: [35.138, -90.051, -6], MIA: [25.781, -80.188, -5],
  MIL: [43.045, -87.917, -6], MIN: [44.979, -93.276, -6], NOP: [29.949, -90.082, -6], NYK: [40.751, -73.993, -5],
  OKC: [35.463, -97.515, -6], ORL: [28.539, -81.384, -5], PHI: [39.901, -75.172, -5], PHX: [33.446, -112.071, -7],
  POR: [45.532, -122.667, -8], SAC: [38.580, -121.500, -8], SAS: [29.427, -98.438, -6], TOR: [43.643, -79.379, -5],
  UTA: [40.768, -111.901, -7], WAS: [38.898, -77.021, -5],
};

/** Great-circle miles between two team arenas (0 if either is unknown). */
export function milesBetween(a, b) {
  const A = ARENAS[a], B = ARENAS[b];
  if (!A || !B || a === b) return 0;
  const rad = Math.PI / 180, dLat = (B[0] - A[0]) * rad, dLon = (B[1] - A[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(A[0] * rad) * Math.cos(B[0] * rad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 3958.8 * Math.asin(Math.sqrt(h)));
}
export const tzShift = (a, b) => (ARENAS[a] && ARENAS[b] ? ARENAS[b][2] - ARENAS[a][2] : 0);

const dayNum = (d) => Math.round(Date.parse(`${d}T12:00:00Z`) / 864e5);

/**
 * Schedule load for every game of one team, plus an optional next game.
 * games: [{ date: "YYYY-MM-DD", venue: "<home team abbr>", home: bool }] (any order).
 * Returns Map(date → load) with: rest (days off before, null for the first game), b2b,
 * three_in_four (this is ≥3rd game in 4 nights), four_in_six, miles (travel from the previous
 * game's venue; first game from home), tz_shift (hours, + = moved east), road_game_n (n-th
 * straight away game, 0 at home), games_last_7.
 */
export function scheduleLoad(teamAbbr, games, next = null) {
  const all = [...games, ...(next ? [{ ...next, _next: true }] : [])].sort((x, y) => x.date.localeCompare(y.date));
  const out = new Map();
  let road = 0;
  all.forEach((g, i) => {
    const d = dayNum(g.date), prev = all[i - 1];
    const inWindow = (span) => all.slice(0, i + 1).filter((x) => d - dayNum(x.date) < span).length;
    road = g.home ? 0 : road + 1;
    const from = prev ? prev.venue : teamAbbr;
    out.set(g.date, {
      rest: prev ? d - dayNum(prev.date) - 1 : null, b2b: !!prev && d - dayNum(prev.date) === 1,
      three_in_four: inWindow(4) >= 3, four_in_six: inWindow(6) >= 4, games_last_7: inWindow(7),
      miles: milesBetween(from, g.venue), tz_shift: tzShift(from, g.venue), road_game_n: road, next: !!g._next,
    });
  });
  return out;
}
