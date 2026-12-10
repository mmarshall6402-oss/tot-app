// Weekly player prop projection — one pure module shared by the backtest
// (scripts/nfl-props/backtest.js) and the live projection cron, so the two can't drift.
//
// mean = linear model over: volume x efficiency (both recency-weighted, efficiency shrunk
// toward league average), opponent defense EPA, the team's Vegas implied total, and
// Next Gen Stats skill signals. Effects are interacted with `base` because they scale a
// player's output rather than add a fixed number of yards.
// P(over line) comes from the empirical distribution of actual/projected in training.

export const MARKETS = {
  rec:     { vol: "targets", num: "rec",     n0: 30,  min: 3,  def: "defPass", ngs: ["receiving", ["avg_separation", "avg_cushion"]] },
  recYds:  { vol: "targets", num: "recYds",  n0: 40,  min: 3,  def: "defPass", ngs: ["receiving", ["avg_separation", "avg_yac_above_expectation", "avg_intended_air_yards"]] },
  rushYds: { vol: "carries", num: "rushYds", n0: 60,  min: 6,  def: "defRush", ngs: ["rushing", ["rush_yards_over_expected_per_att", "percent_attempts_gte_eight_defenders"]] },
  passYds: { vol: "passAtt", num: "passYds", n0: 100, min: 20, def: "defPass", ngs: ["passing", ["avg_time_to_throw", "completion_percentage_above_expectation", "aggressiveness"]] },
};
// Odds API market key -> our market (lib/nfl-odds-props.js naming).
export const ODDS_MARKET = { player_receptions: "rec", player_reception_yds: "recYds", player_rush_yds: "rushYds", player_pass_yds: "passYds" };
// Column subsets for the three model variants the backtest compares.
export const VARIANTS = { base: 3, context: 5, full: Infinity };
const NGS_VOL = { receiving: "targets", rushing: "rush_attempts", passing: "attempts" };

// games: the player's prior games (any order), each {season, week, targets, rec, ...}.
// Weight = decay^gamesAgo, and games from earlier seasons are further scaled by prevW.
export function playerState(games, season, { decay = 0.85, prevW = 0.5 } = {}) {
  const sorted = [...games].sort((a, b) => b.season - a.season || b.week - a.week);
  const w = sorted.map((g, i) => decay ** i * (g.season === season ? 1 : prevW));
  const W = w.reduce((a, b) => a + b, 0);
  const wsum = (f) => sorted.reduce((s, g, i) => s + w[i] * g[f], 0);
  const fields = ["targets", "rec", "recYds", "carries", "rushYds", "passAtt", "passYds"];
  return { games: sorted.length, current: sorted.filter((g) => g.season === season).length,
    perGame: Object.fromEntries(fields.map((f) => [f, W ? wsum(f) / W : 0])), totals: Object.fromEntries(fields.map((f) => [f, wsum(f)])) };
}

// ngsRows: the player's prior weekly NGS rows for one stat type. Volume- and recency-weighted
// mean of each metric, shrunk toward the league mean; returned as deviations from it.
export function ngsDeviation(ngsRows, statType, metrics, league, n0) {
  const sorted = [...ngsRows].sort((a, b) => b.season - a.season || b.week - a.week);
  return metrics.map((m) => {
    let s = 0, n = 0;
    sorted.forEach((r, i) => { const v = +r[m], vol = +r[NGS_VOL[statType]] || 0; if (Number.isFinite(v) && vol) { s += 0.85 ** i * vol * v; n += 0.85 ** i * vol; } });
    return league[m] == null ? 0 : (s + n0 * league[m]) / (n + n0) - league[m];
  });
}

// Everything about the player for one market, from prior games/NGS rows only (caller filters).
// Null when the player's volume is below the market's floor. league: {eff, ngs} priors.
export function marketInputs(market, hist, ngsRows, season, hp, league) {
  const m = MARKETS[market], state = playerState(hist, season, hp), vol = state.perGame[m.vol];
  if (hist.length < 3 || vol < m.min) return null;
  const eff = (state.totals[m.num] + m.n0 * league.eff[market]) / (state.totals[m.vol] + m.n0);
  const [type, metrics] = m.ngs;
  const ngsDev = ngsDeviation(ngsRows, type, metrics, Object.fromEntries(metrics.map((k) => [k, league.ngs[`${type}.${k}`]])), 20);
  return { base: vol * eff, vol, ngsDev };
}

// ctx: {oppDef: opponent's pre-game defensive EPA/play allowed (pass or rush per market),
//       impliedDev: team implied total minus league-average team total}.
export const featureVector = ({ base, vol, ngsDev }, ctx) =>
  [1, base, vol, base * (ctx.oppDef ?? 0), base * (ctx.impliedDev ?? 0), ...ngsDev.map((d) => base * d)];

export const predict = (weights, x) => Math.max(0, weights.reduce((s, w, i) => s + w * x[i], 0));

// ratios: sorted actual/projected from training -> 101 quantiles per projection bucket.
export function fitDistribution(pairs, buckets = 3) {
  const sorted = [...pairs].sort((a, b) => a.mu - b.mu);
  const cuts = Array.from({ length: buckets - 1 }, (_, i) => sorted[Math.floor(((i + 1) * sorted.length) / buckets)].mu);
  const groups = Array.from({ length: buckets }, () => []);
  for (const p of sorted) groups[cuts.filter((c) => p.mu >= c).length].push(p.actual / p.mu);
  return { cuts, quantiles: groups.map((g) => { g.sort((a, b) => a - b); return Array.from({ length: 101 }, (_, q) => +g[Math.round((q / 100) * (g.length - 1))].toFixed(4)); }) };
}

// P(actual > line) for a projection mu.
export function pOver(dist, mu, line) {
  if (!(mu > 0)) return 0;
  const q = dist.quantiles[dist.cuts.filter((c) => mu >= c).length], t = line / mu;
  if (t <= q[0]) return 1;
  if (t >= q[100]) return 0;
  let i = 0;
  while (q[i + 1] <= t) i++;
  const frac = q[i + 1] === q[i] ? 0 : (t - q[i]) / (q[i + 1] - q[i]);
  return 1 - (i + frac) / 100;
}

// Map.groupBy needs Node 21+; package.json still allows Node 20.
export const groupBy = (arr, key) => arr.reduce((m, x) => { const k = key(x); (m.get(k) ?? m.set(k, []).get(k)).push(x); return m; }, new Map());
