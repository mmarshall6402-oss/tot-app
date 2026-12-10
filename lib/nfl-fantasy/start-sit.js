// Rule-based Start/Sit: no AI. Every number traces to our own data, so the same inputs always
// give the same verdict and it can be graded after the games.
//   points per game = preseason projection blended with this season's actual scoring
//                     (the projection counts as SHRINK_GAMES games of evidence)
//   x matchup       = prop model's projection of the player's main stat vs this opponent and
//                     team total, over the same vs an average one (lib/nfl-props/live.js). Fitted.
//   x injury, teammates, weather = RULES below. Rules of thumb, NOT fitted: tune them once
//                     graded verdicts exist.
// No game this week (bye) or out/doubtful -> 0.
export const SHRINK_GAMES = 4, FACTOR_RANGE = [0.75, 1.25];
export const RULES = {
  questionable: 0.85,
  backupQb: 0.88,          // QB1 newly out: every pass catcher on the team
  teammateOut: 1.10,       // a higher-ranked teammate at the same position newly out
  wr1OutTe: 1.05,          // WR1 newly out: the TE soaks up some targets
  windMph: 15, wind: 0.93, // sustained wind: QB/WR/TE
  rainMm: 1, rain: 0.96,   // mm per hour: QB/WR/TE
};

// The 9 checks, in order of weight. desc is shown in the UI.
export const FACTORS = [
  { key: "volume", label: "Volume", desc: "Role beats talent. Targets, carries and team share drive points: a mid player with 25 touches beats a star with 12." },
  { key: "vegas", label: "Vegas", desc: "Implied team total says who scores (27+ good, under 18 risky). The spread predicts game script: big favorites run late, underdogs throw." },
  { key: "injury", label: "Injuries", desc: "The player's status, plus teammates newly out. Usage shifts to whoever is left; a backup QB drags down every pass catcher." },
  { key: "matchup", label: "Matchup", desc: "Tiebreaker only. Opponent's defense vs the pass or run from play-by-play EPA (rank 1 = toughest), with the team total folded in." },
  { key: "trend", label: "Trend", desc: "Touches over the last 3 games vs earlier, plus snap-share swings. A climbing role is real; one big game is noise." },
  { key: "weather", label: "Weather", desc: "Wind 15+ mph hurts passing and kickers. Rain or snow means more runs and fewer deep shots. Indoors: no effect." },
  { key: "range", label: "Floor / ceiling", desc: "Expected range per game. Favored in your matchup? Take the higher floor. Underdog? Chase the ceiling." },
  { key: "rest", label: "Late-season rest", desc: "Weeks 17 and 18: teams that clinched or are eliminated may rest starters. Check team news." },
  { key: "scoring", label: "Scoring", desc: "PPR rewards catches: pass-catching backs and slot WRs gain, TD-dependent grinders lose." },
];

const nick = (team) => (team || "").split(" ").pop();
const clamp = (x, [lo, hi]) => Math.min(hi, Math.max(lo, x));
const pct = (x) => `${Math.round(x * 100)}%`, f1 = (x) => (+x).toFixed(1);
const signed = (x) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`;
const isOut = (s) => /\b(out|ir|pup|nfi|susp|doubtful)\b/i.test(s || "");
const PASS_GAME = new Set(["QB", "WR", "TE"]);

// Teammates newly out: out this week but played most of the season, so their absence isn't
// already baked into this player's own numbers.
function teammateEffects(row, teammates) {
  const pos = row.position, games = Math.max(1, row.games_played_actual ?? 0), effects = [];
  const fresh = (t) => t.name !== row.name && isOut(t.injury_status) && (t.games_played_actual ?? 0) >= 0.6 * games;
  const top = (p) => teammates.filter((t) => t.position === p).sort((a, b) => (b.projected_ppg ?? 0) - (a.projected_ppg ?? 0))[0];
  const qb1 = top("QB"), wr1 = top("WR");
  if (pos !== "QB" && qb1 && fresh(qb1)) effects.push({ mult: RULES.backupQb, note: `QB ${qb1.name} out: backup QB`, tone: "bad" });
  const ahead = teammates.find((t) => t.position === pos && (t.projected_ppg ?? 0) > (row.projected_ppg ?? 0) && fresh(t));
  if (ahead) effects.push({ mult: RULES.teammateOut, note: `${ahead.name} out: more work`, tone: "good" });
  if (pos === "TE" && wr1 && fresh(wr1)) effects.push({ mult: RULES.wr1OutTe, note: `WR1 ${wr1.name} out`, tone: "good" });
  return effects;
}

function weatherEffect(pos, w) {
  if (!w) return { mult: 1, value: "No forecast yet", tone: null };
  if (w.roof) return { mult: 1, value: "Indoors", tone: null };
  const windy = w.wind >= RULES.windMph, wet = w.precipMm >= RULES.rainMm, pass = PASS_GAME.has(pos);
  const mult = pass ? (windy ? RULES.wind : 1) * (wet ? RULES.rain : 1) : 1;
  return { mult, value: `${Math.round(w.wind)} mph wind, ${w.precipMm} mm/h, ${w.tempF}°F`, tone: windy || wet ? (pass ? "bad" : "good") : null };
}

// Weeks 17-18 land from Dec 29 through mid-January.
const lateSeason = (iso) => { const d = new Date(iso); return d.getUTCMonth() === 0 || (d.getUTCMonth() === 11 && d.getUTCDate() >= 29); };

export function weeklyProjection({ name, row, matchup, hasGame, weather = null, teammates = [], commenceTime = null, scoring = "PPR" }) {
  const proj = row?.projected_ppg != null ? +row.projected_ppg : null, act = row?.actual_ppg != null ? +row.actual_ppg : null, g = row?.games_played_actual ?? 0;
  const ppg = proj == null ? act : act == null || !g ? proj : (SHRINK_GAMES * proj + g * act) / (SHRINK_GAMES + g);
  if (ppg == null) return { name, points: null, notes: [`${name}: not in our rankings, so there's nothing to project.`], factors: {} };

  const pos = row.position, out = isOut(row.injury_status), questionable = /questionable/i.test(row.injury_status || "");
  const factor = matchup ? clamp(matchup.factor, FACTOR_RANGE) : 1;
  const mates = teammateEffects(row, teammates), wx = weatherEffect(pos, weather);
  const mult = factor * (questionable ? RULES.questionable : 1) * mates.reduce((m, e) => m * e.mult, 1) * wx.mult;
  const points = !hasGame || out ? 0 : ppg * mult;

  const u = matchup?.usage, tt = matchup?.teamTotal, sp = matchup?.teamSpread;
  const script = sp == null ? "" : pos === "RB" && sp <= -7 ? " · run-heavy script" : (pos === "WR" || pos === "TE") && sp >= 7 ? " · catch-up passing" : "";
  const trendPct = u?.priorTouches ? u.last3Touches / u.priorTouches - 1 : null;
  const scale = row.projected_points ? ppg / row.projected_points : null, late = !!commenceTime && lateSeason(commenceTime);
  const ppr = !/standard|std/i.test(scoring);
  const factors = {
    volume: { value: !u ? "—" : pos === "QB" ? `${f1(u.car)} rush att/g` : `${f1(u.tgt)} tgt, ${f1(u.car)} car/g · ${pos === "RB" ? `${pct(u.carShare)} of carries` : `${pct(u.tgtShare)} tgt share`}` },
    vegas: { value: tt == null ? "No line yet" : `${tt.toFixed(1)} team total${sp == null ? "" : sp < 0 ? `, fav by ${-sp}` : sp > 0 ? `, dog by ${sp}` : ", pick'em"}${script}`,
      tone: tt == null ? null : tt >= 27 ? "good" : tt < 18 ? "bad" : null },
    injury: { value: [row.injury_status || "Healthy", ...mates.map((e) => e.note)].join(" · "),
      tone: out || questionable || mates.some((e) => e.tone === "bad") ? "bad" : mates.length ? "good" : null },
    matchup: { value: !matchup ? "—" : `${signed(factor - 1)} vs ${nick(matchup.opponent)}${matchup.defRank ? ` (#${matchup.defRank}/${matchup.defTeams} vs ${pos === "RB" ? "run" : "pass"})` : ""}`,
      tone: factor >= 1.05 ? "good" : factor <= 0.95 ? "bad" : null },
    trend: { value: [trendPct == null ? null : `touches ${signed(trendPct)} last 3`, row.change_note].filter(Boolean).join(" · ") || "Steady",
      tone: trendPct >= 0.2 || /↑/.test(row.change_note || "") ? "good" : trendPct <= -0.2 || /↓/.test(row.change_note || "") ? "bad" : null },
    weather: { value: wx.value, tone: wx.tone },
    range: { value: scale && row.floor_points != null && row.ceiling_points != null ? `${(row.floor_points * scale).toFixed(1)}–${(row.ceiling_points * scale).toFixed(1)} pts/g` : "—" },
    rest: { value: late ? "Week 17-18: check rest news" : "Not a factor yet", tone: late ? "bad" : null },
    scoring: { value: `${scoring}${u && ppr ? ` · ${f1(u.rec)} rec/g` : ""}`, tone: ppr && u?.rec >= 5 ? "good" : null },
  };

  const adj = [matchup && `${signed(factor - 1)} matchup vs ${nick(matchup.opponent)}`, questionable && `${signed(RULES.questionable - 1)} questionable`,
    ...mates.map((e) => `${signed(e.mult - 1)} ${e.note}`), wx.mult !== 1 && `${signed(wx.mult - 1)} weather`].filter(Boolean);
  const notes = [!hasGame ? `${name}: no game this week (bye or not on the board).`
    : out ? `${name}: listed ${row.injury_status}. Don't start.`
    : `${name}: ${points.toFixed(1)} projected (${[`${ppg.toFixed(1)}/g`, g && act != null ? `${act.toFixed(1)} actual over ${g} games` : null, ...adj].filter(Boolean).join(", ")}).`];
  return { name, points, notes, factors };
}

export function startSitVerdict(a, b) {
  const breakdown = { list: FACTORS, names: [a.name, b.name], a: a.factors, b: b.factors };
  const base = { bullets: [...a.notes, ...b.notes], marketNote: "", breakdown };
  if (a.points == null && b.points == null) return { ...base, verdict: "Not enough data", confidence: "Neither player is in our rankings yet." };
  if (!a.points && !b.points) return { ...base, verdict: "Neither can play this week", confidence: "Pick someone else off your bench or waivers." };
  const [win, lose] = (a.points ?? -1) >= (b.points ?? -1) ? [a, b] : [b, a];
  const gap = win.points - (lose.points ?? 0);
  const confidence = lose.points == null ? "Only one player has a projection."
    : gap < 1 ? `Coin flip: ${gap.toFixed(1)} points apart, well inside a normal week's swing. Use floor vs ceiling below.`
    : gap < 3 ? `Lean: ${gap.toFixed(1)} points apart.`
    : `Clear: ${gap.toFixed(1)} points apart.`;
  return { ...base, bullets: [...win.notes, ...lose.notes], verdict: `START ${win.name}`, confidence };
}
