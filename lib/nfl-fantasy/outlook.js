// Deterministic player projection + prop outlook — replaces the Claude call
// behind Start/Sit and Trade. Every number comes from nfl_fantasy_rankings
// (preseason model) and nfl_fantasy_stats_player (this season's game logs),
// so output is free, instant, reproducible, and can't hallucinate a line.
import { weeklyFantasyPoints } from "./scoring.js";

const STAT_FOR_MARKET = {
  player_receptions: "receptions",
  player_reception_yds: "receiving_yards",
  player_rush_yds: "rushing_yards",
  player_pass_yds: "passing_yards",
};
const MIN_GAMES = 3;      // below this, recent form is noise — fall back to the preseason projection
const RECENT_N = 4;       // "recent form" window
const PROP_EDGE = 0.08;   // projected stat must clear the line by 8% to lean
const SEASON_WEEKS = 17;

const r1 = (n) => Math.round(n * 10) / 10;
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const pct = (n) => `${Math.round(n * 100)}%`;
const impliedProb = (o) => (o == null ? null : o < 0 ? -o / (-o + 100) : 100 / (o + 100));

function injuryMultiplier(status) {
  const s = (status || "").toLowerCase();
  if (/\b(out|ir|pup|nfi|susp)\b/.test(s)) return 0;
  if (/doubtful/.test(s)) return 0.25;
  if (/questionable/.test(s)) return 0.85;
  return 1;
}

// Weekly expected points: preseason PPG blended toward actual recent form as
// games accrue (40% recent once 4+ games are in), then injury-discounted.
export function projectWeek(row, games, format) {
  const base = Number(row?.projected_ppg) || (Number(row?.projected_points) || 0) / SEASON_WEEKS;
  const pts = (games || []).map((g) => weeklyFantasyPoints(g, format));
  const recent = avg(pts.slice(-RECENT_N));
  const w = pts.length >= MIN_GAMES ? Math.min(0.4, pts.length * 0.1) : 0;
  const blended = recent == null ? base : base * (1 - w) + recent * w;
  const mult = injuryMultiplier(row?.injury_status);
  return { expected: r1(blended * mult), base: r1(base), recent: recent == null ? null : r1(recent), games: pts.length, mult };
}

// Over/under lean on the posted prop: weighted recent avg vs line, sanity-
// checked against how often he actually cleared it and what the book implies.
export function propOutlook(propLine, games) {
  const field = propLine && STAT_FOR_MARKET[propLine.market];
  if (!field) return null;
  const vals = (games || []).map((g) => Number(g[field]) || 0);
  if (vals.length < MIN_GAMES) return { lean: "NO DATA", text: `Only ${vals.length} game(s) logged — not enough to grade the ${propLine.label} line.` };

  const season = avg(vals), recent = avg(vals.slice(-RECENT_N));
  const proj = 0.6 * recent + 0.4 * season;
  const hitRate = vals.filter((v) => v > propLine.line).length / vals.length;
  const bookOver = impliedProb(propLine.overOdds);
  const edge = (proj - propLine.line) / Math.max(propLine.line, 1);

  let lean = "NO EDGE";
  if (edge >= PROP_EDGE && hitRate >= 0.55) lean = "OVER";
  else if (edge <= -PROP_EDGE && hitRate <= 0.45) lean = "UNDER";

  const vsBook = bookOver == null ? "" : ` Book implies ${pct(bookOver)} over.`;
  return {
    lean, projected: r1(proj), line: propLine.line, hitRate, edge: r1(edge * 100),
    text: `${lean} ${propLine.line} ${propLine.label} — projects ${r1(proj)} (L${Math.min(RECENT_N, vals.length)} ${r1(recent)}, season ${r1(season)}), cleared it in ${pct(hitRate)} of ${vals.length} games.${vsBook}`,
  };
}

export function playerOutlook({ name, row, games, propLine, format }) {
  const proj = row ? projectWeek(row, games, format) : null;
  const prop = propOutlook(propLine, games);
  let projection = `${name}: not in our rankings — no projection.`;
  if (proj) {
    const form = proj.recent == null ? "no games logged yet" : `L${Math.min(RECENT_N, proj.games)} avg ${proj.recent}`;
    const inj = proj.mult < 1 ? ` (${row.injury_status} discount)` : "";
    projection = `${name} projects ${proj.expected} pts${inj} — preseason ${proj.base}/g, ${form}, ${row.position}${row.rank_position} Tier ${row.tier}.`;
  }
  return { name, proj, prop, projection };
}

function confidence(diff) {
  const d = Math.abs(diff);
  return d >= 4 ? "High confidence" : d >= 1.5 ? "Medium confidence" : "Low confidence — coin flip, go with your gut on matchup";
}

const marketNote = (outlooks) => outlooks.map((o) => o.prop && `${o.name}: ${o.prop.text}`).filter(Boolean).join("\n");

export function startSitVerdict(a, b) {
  const ea = a.proj?.expected ?? 0, eb = b.proj?.expected ?? 0;
  const [win, lose] = ea >= eb ? [a, b] : [b, a];
  const diff = ea - eb;
  return {
    verdict: `START ${win.name}`,
    bullets: [win.projection, lose.projection, `Edge: ${r1(Math.abs(diff))} projected pts.`],
    marketNote: marketNote([a, b]),
    confidence: confidence(diff),
  };
}

// Per-game value above replacement, floored at 0 — a waiver-level player adds
// nothing, so 2-for-1 trades can't win on raw point volume.
const vor = (o, row) => Math.max(0, (o.proj?.expected ?? 0) - (Number(row?.replacement_pts) || 0) / SEASON_WEEKS);

export function tradeVerdict(give, get) {
  const sum = (side) => r1(side.reduce((s, x) => s + vor(x.o, x.row), 0));
  const g = sum(give), r = sum(get), diff = r - g;
  const verdict = diff >= 1 ? "ACCEPT the trade" : diff <= -1 ? "DECLINE the trade" : "Even trade — only do it for roster fit";
  return {
    verdict,
    bullets: [
      `You give ${g} pts/week above replacement, get ${r}.`,
      ...[...give, ...get].map((x) => x.o.projection),
    ],
    marketNote: marketNote([...give, ...get].map((x) => x.o)),
    confidence: confidence(diff),
  };
}
