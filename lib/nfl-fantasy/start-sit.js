// Rule-based Start/Sit: no AI. Every number traces to our own data, so the same inputs always
// give the same verdict and it can be graded after the games.
//   points per game = preseason projection blended with this season's actual scoring
//                     (the projection counts as SHRINK_GAMES games of evidence)
//   x matchup       = prop model's projection of the player's main stat vs this opponent and
//                     team total, over the same vs an average one (lib/nfl-props/live.js)
//   x injury        = out/doubtful -> 0, questionable -> QUESTIONABLE_MULT
// No game this week (bye) -> 0.
export const SHRINK_GAMES = 4, FACTOR_RANGE = [0.75, 1.25], QUESTIONABLE_MULT = 0.85;
const nick = (team) => (team || "").split(" ").pop();
const clamp = (x, [lo, hi]) => Math.min(hi, Math.max(lo, x));

export function weeklyProjection({ name, row, matchup, hasGame }) {
  const proj = row?.projected_ppg != null ? +row.projected_ppg : null, act = row?.actual_ppg != null ? +row.actual_ppg : null, g = row?.games_played_actual ?? 0;
  const ppg = proj == null ? act : act == null || !g ? proj : (SHRINK_GAMES * proj + g * act) / (SHRINK_GAMES + g);
  if (ppg == null) return { name, points: null, notes: [`${name}: not in our rankings, so there's nothing to project.`] };

  const status = (row?.injury_status || "").toLowerCase();
  const out = /\b(out|ir|pup|nfi|susp|doubtful)\b/.test(status), questionable = /questionable/.test(status);
  const factor = matchup ? clamp(matchup.factor, FACTOR_RANGE) : 1;
  const points = !hasGame || out ? 0 : ppg * factor * (questionable ? QUESTIONABLE_MULT : 1);

  const parts = [`${ppg.toFixed(1)}/g`];
  if (g && act != null) parts.push(`${act.toFixed(1)} actual over ${g} games`);
  if (matchup) parts.push(`${factor >= 1 ? "+" : ""}${Math.round((factor - 1) * 100)}% matchup vs ${nick(matchup.opponent)}${matchup.teamTotal != null ? `, team total ${matchup.teamTotal.toFixed(1)}` : ""}`);
  const notes = [!hasGame ? `${name}: no game this week (bye or not on the board).`
    : out ? `${name}: listed ${row.injury_status}. Don't start.`
    : `${name}: ${points.toFixed(1)} projected (${parts.join(", ")})${questionable ? `, cut ${Math.round((1 - QUESTIONABLE_MULT) * 100)}% for questionable` : ""}.`];
  return { name, points, notes };
}

export function startSitVerdict(a, b) {
  if (a.points == null && b.points == null) {
    return { verdict: "Not enough data", bullets: [...a.notes, ...b.notes], marketNote: "", confidence: "Neither player is in our rankings yet." };
  }
  if (!a.points && !b.points) return { verdict: "Neither can play this week", bullets: [...a.notes, ...b.notes], marketNote: "", confidence: "Pick someone else off your bench or waivers." };
  const [win, lose] = (a.points ?? -1) >= (b.points ?? -1) ? [a, b] : [b, a];
  const gap = win.points - (lose.points ?? 0);
  const confidence = lose.points == null ? "Only one player has a projection."
    : gap < 1 ? `Coin flip: ${gap.toFixed(1)} points apart, well inside a normal week's swing. Go with the safer floor.`
    : gap < 3 ? `Lean: ${gap.toFixed(1)} points apart.`
    : `Clear: ${gap.toFixed(1)} points apart.`;
  return { verdict: `START ${win.name}`, bullets: [...win.notes, ...lose.notes], marketNote: "", confidence };
}
