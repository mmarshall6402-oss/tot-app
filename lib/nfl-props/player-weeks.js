// Player-game stat lines from nflverse play-by-play, with the volume fields the
// aggregated player_stats file doesn't carry (targets, air yards, carries, pass
// attempts) plus each player's share of team volume. Feeds lib/nfl-props/project.js.
// Kneels count as carries (official stats, and the books, include them).
export const PLAYER_COLS = ["game_id", "season", "week", "posteam", "defteam", "play_type", "two_point_attempt",
  "pass_attempt", "sack", "complete_pass", "air_yards", "passer_player_id", "passer_player_name", "passing_yards",
  "receiver_player_id", "receiver_player_name", "receiving_yards", "rusher_player_id", "rusher_player_name", "rushing_yards"];

const num = (v) => (v === "NA" || v === "" || v == null ? 0 : +v);

export function aggregatePlayers(rows) {
  const players = new Map(), teams = new Map();
  const get = (r, id, name) => {
    const key = `${r.game_id}|${id}`;
    let p = players.get(key);
    if (!p) players.set(key, p = { gameId: r.game_id, season: +r.season, week: +r.week, team: r.posteam, opp: r.defteam,
      playerId: id, name, targets: 0, rec: 0, recYds: 0, airYds: 0, carries: 0, rushYds: 0, passAtt: 0, cmp: 0, passYds: 0 });
    return p;
  };
  for (const r of rows) {
    if (!["pass", "run", "qb_kneel"].includes(r.play_type) || r.two_point_attempt === "1" || !r.posteam) continue;
    const tk = `${r.game_id}|${r.posteam}`;
    let t = teams.get(tk);
    if (!t) teams.set(tk, t = { targets: 0, airYds: 0, carries: 0, passAtt: 0 });
    if (r.play_type === "pass" && r.pass_attempt === "1" && r.sack !== "1") {
      const air = num(r.air_yards), done = r.complete_pass === "1";
      t.passAtt++;
      if (r.passer_player_id && r.passer_player_id !== "NA") {
        const q = get(r, r.passer_player_id, r.passer_player_name);
        q.passAtt++; if (done) { q.cmp++; q.passYds += num(r.passing_yards); }
      }
      if (r.receiver_player_id && r.receiver_player_id !== "NA") {
        const p = get(r, r.receiver_player_id, r.receiver_player_name);
        p.targets++; p.airYds += air; t.targets++; t.airYds += air;
        if (done) { p.rec++; p.recYds += num(r.receiving_yards); }
      }
    } else if (r.play_type !== "pass" && r.rusher_player_id && r.rusher_player_id !== "NA") {
      const p = get(r, r.rusher_player_id, r.rusher_player_name);
      p.carries++; p.rushYds += num(r.rushing_yards); t.carries++;
    }
  }
  return [...players.values()].map((p) => {
    const t = teams.get(`${p.gameId}|${p.team}`);
    return { ...p, teamTargets: t.targets, teamAirYds: t.airYds, teamCarries: t.carries, teamPassAtt: t.passAtt };
  });
}
