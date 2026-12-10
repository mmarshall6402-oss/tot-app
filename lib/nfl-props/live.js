// Live side of the prop model. Two pure halves, same math as scripts/nfl-props/backtest.js:
//  buildLiveInputs(): run by /api/cron/nfl-prop-projections. Turns this season's and last
//    season's pbp + NGS into per-player market inputs and current team defensive ratings.
//  priceProp(): run per request in Start/Sit, once the opponent and game total are known
//    from the live odds event. Returns the projection, P(over), and the book's no-vig P(over).
import { aggregateTeams, buildRatings } from "../nfl-epa/team-epa.js";
import { aggregatePlayers } from "./player-weeks.js";
import { MARKETS, ODDS_MARKET, marketInputs, featureVector, predict, pOver, groupBy } from "./project.js";
import { nflTeamFullName } from "../nfl-team-names.js";
import { normalizeName } from "../nfl-fantasy/id-map.js";

// Parsed pbp rows (TEAM_COLS + PLAYER_COLS) for one season -> the aggregates buildLiveInputs needs.
// Called per season so the caller can drop each season's raw text before loading the next.
export const aggregateSeason = (rows) => ({ playerWeeks: aggregatePlayers(rows), ...aggregateTeams(rows) });

// This season's role, for the Start/Sit breakdown: per-game targets, catches and carries, shares
// of the team's targets and carries, and touches over the last 3 games vs the games before them.
export function usageSummary(games) {
  if (!games.length) return null;
  const sum = (gs, f) => gs.reduce((s, g) => s + g[f], 0), per = (gs, f) => sum(gs, f) / gs.length;
  const sorted = [...games].sort((a, b) => a.week - b.week), last3 = sorted.slice(-3), before = sorted.slice(0, -3);
  const touches = (gs) => per(gs, "targets") + per(gs, "carries"), r = (x) => +x.toFixed(2);
  return { games: games.length, tgt: r(per(games, "targets")), rec: r(per(games, "rec")), car: r(per(games, "carries")),
    tgtShare: r(sum(games, "targets") / (sum(games, "teamTargets") || 1)), carShare: r(sum(games, "carries") / (sum(games, "teamCarries") || 1)),
    last3Touches: r(touches(last3)), priorTouches: before.length >= 2 ? r(touches(before)) : null };
}

// seasons: aggregateSeason() output for last season and this one.
// ngsRows: {receiving|rushing|passing: rows}. crosswalk: [{gsis_id, espn_id, name}].
export function buildLiveInputs({ season, seasons, ngsRows, crosswalk, model, epaHp }) {
  const players = seasons.flatMap((s) => s.playerWeeks).filter((r) => r.season >= season - 1);
  const games = seasons.flatMap((s) => s.games), teamGames = seasons.flatMap((s) => s.teamGames);
  // Current ratings = pre-game ratings for a placeholder game after everything played so far.
  const next = [...new Set(teamGames.filter((t) => t.season === season).map((t) => t.team))]
    .map((team) => ({ gameId: `next-${team}`, season, week: 99, home: team, away: "_", neutral: false }));
  const ratings = buildRatings(teamGames, [...games, ...next], epaHp);
  const teams = Object.fromEntries(next.map((g) => [nflTeamFullName(g.home), ratings.get(`next-${g.home}|${g.home}`)]));

  const people = new Map((crosswalk ?? []).map((p) => [p.gsis_id, p]));
  const ngsBy = Object.fromEntries(Object.entries(ngsRows).map(([t, rows]) => [t, groupBy(
    rows.filter((r) => +r.week > 0 && +r.season >= season - 1).map((r) => ({ ...r, season: +r.season, week: +r.week })), (r) => r.player_gsis_id)]));
  const out = {};
  for (const [id, hist] of groupBy(players, (r) => r.playerId)) {
    const latest = hist.reduce((a, b) => (b.season > a.season || (b.season === a.season && b.week > a.week) ? b : a));
    if (latest.season !== season) continue; // only players active this season
    const markets = {};
    for (const [market, m] of Object.entries(MARKETS)) {
      const inp = marketInputs(market, hist, ngsBy[m.ngs[0]].get(id) ?? [], season, model.markets[market].hp, model.priors);
      if (inp) markets[market] = { ...inp, base: +inp.base.toFixed(3), vol: +inp.vol.toFixed(3), ngsDev: inp.ngsDev.map((d) => +d.toFixed(4)) };
    }
    if (Object.keys(markets).length) out[id] = { name: people.get(id)?.name ?? latest.name, espnId: people.get(id)?.espn_id ?? null,
      team: nflTeamFullName(latest.team), lastWeek: latest.week, markets, usage: usageSummary(hist.filter((g) => g.season === season)) };
  }
  return { season, computedAt: new Date().toISOString(), teams, players: out };
}

// player: {id (ESPN), name, team}. Matches by ESPN id, then by name within the team, then by name alone.
export function findPlayer(inputs, player) {
  const all = Object.entries(inputs?.players ?? {});
  const n = normalizeName(player.name), team = nflTeamFullName(player.team);
  const hit = (player.id && all.find(([, p]) => p.espnId && String(p.espnId) === String(player.id)))
    || all.find(([, p]) => normalizeName(p.name) === n && p.team === team)
    || (all.filter(([, p]) => normalizeName(p.name) === n).length === 1 && all.find(([, p]) => normalizeName(p.name) === n));
  return hit ? { gsisId: hit[0], ...hit[1] } : null;
}

const implied = (american) => (american == null ? null : american > 0 ? 100 / (american + 100) : -american / (-american + 100));

// event: live odds game {homeTeam, awayTeam, spread (home, sportsbook sign), total}.
export function priceProp({ inputs, model, player, oddsMarket, line, overOdds, underOdds, event }) {
  const market = ODDS_MARKET[oddsMarket], p = market && findPlayer(inputs, player), inp = p?.markets[market];
  if (!inp || line == null) return null;
  const isHome = event?.homeTeam === p.team, opp = event && (isHome ? event.awayTeam : event.homeTeam);
  // Sportsbook spread is the home handicap (negative = home favored): home total = (total - spread) / 2.
  const teamTotal = event?.total != null && event?.spread != null ? (event.total + (isHome ? -1 : 1) * event.spread) / 2 : null;
  const ctx = { oppDef: inputs.teams[opp]?.[MARKETS[market].def], impliedDev: teamTotal == null ? 0 : teamTotal - model.leagueTeamTotal };
  const projection = predict(model.markets[market].weights, featureVector(inp, ctx));
  const io = implied(overOdds), iu = implied(underOdds);
  return { gsisId: p.gsisId, market, projection: +projection.toFixed(1), pOver: +pOver(model.markets[market].dist, projection, line).toFixed(3),
    marketPOver: io && iu ? +(io / (io + iu)).toFixed(3) : null };
}

// Weekly matchup multiplier for a player's main stat: the prop model's projection vs this
// opponent and team total, over the same projection vs a league-average defense and team total.
// Needs no posted prop line, only the game. Used by the rule-based Start/Sit.
export const PRIMARY_MARKET = { QB: "passYds", RB: "rushYds", WR: "recYds", TE: "recYds" };
export function matchupFactor({ inputs, model, player, event }) {
  const p = event && findPlayer(inputs, player);
  if (!p || (p.team !== event.homeTeam && p.team !== event.awayTeam)) return null;
  const market = [PRIMARY_MARKET[player.position?.toUpperCase()], ...Object.keys(p.markets)].find((m) => m && p.markets[m]);
  if (!market) return null;
  const isHome = event.homeTeam === p.team, opp = isHome ? event.awayTeam : event.homeTeam, def = MARKETS[market].def;
  const defs = Object.values(inputs.teams).map((t) => t?.[def]).filter(Number.isFinite), avgDef = defs.reduce((s, x) => s + x, 0) / (defs.length || 1);
  const teamTotal = event.total != null && event.spread != null ? (event.total + (isHome ? -1 : 1) * event.spread) / 2 : null;
  const w = model.markets[market].weights, inp = p.markets[market];
  const neutral = predict(w, featureVector(inp, { oppDef: avgDef, impliedDev: 0 }));
  const proj = predict(w, featureVector(inp, { oppDef: inputs.teams[opp]?.[def] ?? avgDef, impliedDev: teamTotal == null ? 0 : teamTotal - model.leagueTeamTotal }));
  // Defense rank, 1 = toughest (lowest EPA/play allowed) for this stat.
  const oppDef = inputs.teams[opp]?.[def], defRank = Number.isFinite(oppDef) ? 1 + defs.filter((d) => d < oppDef).length : null;
  const teamSpread = event.spread == null ? null : (isHome ? 1 : -1) * event.spread; // negative = this team favored
  return neutral > 0 ? { market, opponent: opp, factor: +(proj / neutral).toFixed(3), teamTotal, teamSpread, defRank, defTeams: defs.length, usage: p.usage ?? null } : null;
}
