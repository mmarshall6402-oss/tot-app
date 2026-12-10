// Team EPA aggregator. Two stages, both pure:
//  1. aggregatePbp(csvText): nflverse play-by-play -> one row per team per game
//     (offensive pass/run plays, EPA sums, successes) plus one row per game
//     (closing spread, result, venue). Small enough to cache as JSON.
//  2. buildRatings(teamGames, games, opts): walk-forward pre-game ratings.
//     Each team's prior games in the season are weighted decay^gamesAgo, then
//     shrunk toward a prior worth n0 plays. The prior is league average,
//     nudged `carry` of the way toward the team's last-season rating.
//     Defense = what opponents' offenses did against the team (EPA allowed).
import { parseCsvColumns } from "../nfl-fantasy/csv-columns.js";

export const TEAM_COLS = ["game_id", "season", "week", "season_type", "home_team", "away_team", "location",
  "posteam", "defteam", "play_type", "epa", "success", "spread_line", "result", "total_line"];
export const STATS = ["offPass", "offRush", "offSR", "defPass", "defRush", "defSR"];
const FALLBACK = { pass: 0.05, rush: -0.08, sr: 0.44 }; // used only before any data exists

export function aggregatePbp(csvText) {
  const { rows, missingColumns } = parseCsvColumns(csvText, TEAM_COLS);
  if (missingColumns.length) throw new Error(`pbp missing columns: ${missingColumns.join(", ")}`);
  return aggregateTeams(rows);
}

// rows: parsed pbp rows carrying at least TEAM_COLS (lets callers parse once for several aggregators).
export function aggregateTeams(rows) {
  const games = new Map(), teamGames = new Map();
  for (const r of rows) {
    if (!r.game_id) continue;
    if (!games.has(r.game_id) && r.spread_line !== "NA" && r.result !== "NA") games.set(r.game_id, {
      gameId: r.game_id, season: +r.season, week: +r.week, type: r.season_type,
      home: r.home_team, away: r.away_team, neutral: r.location === "Neutral",
      spread: +r.spread_line, result: +r.result, total: r.total_line === "NA" ? null : +r.total_line,
    });
    // Real scrimmage plays only: play_type pass/run already excludes kneels, spikes, penalties-only.
    if ((r.play_type !== "pass" && r.play_type !== "run") || r.epa === "NA" || r.epa === "" || !r.posteam) continue;
    const key = `${r.game_id}|${r.posteam}`;
    let t = teamGames.get(key);
    if (!t) teamGames.set(key, t = { gameId: r.game_id, season: +r.season, week: +r.week, team: r.posteam, opp: r.defteam,
      passN: 0, passEpa: 0, passSucc: 0, rushN: 0, rushEpa: 0, rushSucc: 0 });
    const k = r.play_type === "pass" ? "pass" : "rush";
    t[`${k}N`]++; t[`${k}Epa`] += +r.epa; t[`${k}Succ`] += r.success === "1" ? 1 : 0;
  }
  return { games: [...games.values()], teamGames: [...teamGames.values()].map(round) };
}

const round = (t) => ({ ...t, passEpa: +t.passEpa.toFixed(3), rushEpa: +t.rushEpa.toFixed(3) });

// Sums for one side of the ball from a list of {row, w} entries.
function sums(entries) {
  const s = { passN: 0, passEpa: 0, rushN: 0, rushEpa: 0, succ: 0, n: 0 };
  for (const { row: r, w } of entries) {
    s.passN += w * r.passN; s.passEpa += w * r.passEpa; s.rushN += w * r.rushN; s.rushEpa += w * r.rushEpa;
    s.succ += w * (r.passSucc + r.rushSucc); s.n += w * (r.passN + r.rushN);
  }
  return s;
}
const rate = (s) => ({ pass: s.passN ? s.passEpa / s.passN : null, rush: s.rushN ? s.rushEpa / s.rushN : null, sr: s.n ? s.succ / s.n : null });
const shrink = (sum, n, prior, n0) => (sum + n0 * prior) / (n + n0);

// Returns Map("gameId|team" -> {offPass, offRush, offSR, defPass, defRush, defSR}) of PRE-game ratings.
export function buildRatings(teamGames, games, { decay = 0.9, n0 = 200, carry = 0.3 } = {}) {
  const byGame = new Map();
  for (const t of teamGames) byGame.set(`${t.gameId}|${t.team}`, t);
  const seasons = [...new Set(games.map((g) => g.season))].sort();
  const out = new Map();
  let lastLeague = FALLBACK, lastTeam = new Map(); // previous season's full-season, unweighted rates

  for (const season of seasons) {
    const sGames = games.filter((g) => g.season === season).sort((a, b) => a.week - b.week);
    const hist = new Map(); // team -> [{off, def}] in game order
    const league = { all: [] };
    for (const week of [...new Set(sGames.map((g) => g.week))]) {
      const lg = league.all.length ? rate(sums(league.all.map((row) => ({ row, w: 1 })))) : lastLeague;
      for (const g of sGames.filter((x) => x.week === week)) {
        for (const team of [g.home, g.away]) {
          const h = hist.get(team) ?? [];
          const w = (i) => decay ** (h.length - 1 - i);
          const off = sums(h.map((x, i) => ({ row: x.off, w: w(i) })));
          const def = sums(h.map((x, i) => ({ row: x.def, w: w(i) })));
          const last = lastTeam.get(team);
          const prior = (side, stat) => lg[stat] + carry * ((last?.[side][stat] ?? lastLeague[stat]) - lastLeague[stat]);
          out.set(`${g.gameId}|${team}`, {
            offPass: shrink(off.passEpa, off.passN, prior("off", "pass"), n0),
            offRush: shrink(off.rushEpa, off.rushN, prior("off", "rush"), n0),
            offSR: shrink(off.succ, off.n, prior("off", "sr"), n0),
            defPass: shrink(def.passEpa, def.passN, prior("def", "pass"), n0),
            defRush: shrink(def.rushEpa, def.rushN, prior("def", "rush"), n0),
            defSR: shrink(def.succ, def.n, prior("def", "sr"), n0),
          });
        }
      }
      // Ratings for the whole week are computed before any of its games feed history (no same-week leakage).
      for (const g of sGames.filter((x) => x.week === week)) {
        const hRow = byGame.get(`${g.gameId}|${g.home}`), aRow = byGame.get(`${g.gameId}|${g.away}`);
        if (!hRow || !aRow) continue;
        hist.set(g.home, [...(hist.get(g.home) ?? []), { off: hRow, def: aRow }]);
        hist.set(g.away, [...(hist.get(g.away) ?? []), { off: aRow, def: hRow }]);
        league.all.push(hRow, aRow);
      }
    }
    lastLeague = rate(sums(league.all.map((row) => ({ row, w: 1 }))));
    lastTeam = new Map([...hist].map(([team, h]) => [team, {
      off: rate(sums(h.map((x) => ({ row: x.off, w: 1 })))), def: rate(sums(h.map((x) => ({ row: x.def, w: 1 })))),
    }]));
  }
  return out;
}
