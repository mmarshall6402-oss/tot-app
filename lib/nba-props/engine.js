// NBA PRA (points + rebounds + assists) prop engine. Pure: no I/O, shared by the backtest
// (scripts/nba-props/backtest.js) and the live cron, so the two can't drift.
//
// Projection: PRA per minute (recency-weighted) x projected minutes x the opponent's
// defense-vs-position factor. Per-minute, not per-game, so minutes aren't counted twice.
// P(over) = normal tail; sd from the player's own game-to-game spread, shrunk toward a
// league prior and scaled by a factor the backtest fits (models like this run overconfident).
// Betting math shrinks the model toward the market before computing edge and EV.
import { normCdf } from "../nfl-epa/spread-model.js";

// ── Odds math ─────────────────────────────────────────────────────────────────
export const impliedProb = (o) => (o < 0 ? -o / (-o + 100) : 100 / (o + 100));
export const decimal = (o) => (o < 0 ? 1 + 100 / -o : 1 + o / 100);
export const ev = (p, odds) => p * (decimal(odds) - 1) - (1 - p); // per $1 staked
// Fair (no-vig) P(over) when both sides are posted; alt lines usually post only the over, so
// fall back to the raw implied probability (vig included), which errs on the safe side.
export const marketPOver = (overOdds, underOdds) => {
  const o = impliedProb(overOdds);
  return underOdds == null ? o : o / (o + impliedProb(underOdds));
};

// P(the over cashes), PRA being a whole number. Which bar that is depends on the market type,
// which comes from the market key (e.g. The Odds API's *_alternate keys), never from the number:
//   standard O/U: 24.5 -> PRA >= 25 (cut 24.5). A whole line 25 pushes on 25, so the over
//                 needs 26+ (cut 25.5).
//   alt / milestone "25+": PRA >= 25 (cut 24.5). Books and feeds report that either as 25 or as
//                 "Over 24.5"; both land on the same cut, so the feed's format can't flip it.
export function pOver(mu, sd, line, { alt = false } = {}) {
  const cut = !Number.isInteger(line) ? line : alt ? line - 0.5 : line + 0.5;
  return 1 - normCdf((cut - mu) / sd);
}
export const isAltMarket = (key) => /_alternate$|milestone/i.test(key ?? "");

// ── Data normalization ────────────────────────────────────────────────────────
export const parseMinutes = (m) => {
  if (m == null || m === "") return 0;
  const [mm, ss = 0] = String(m).split(":").map(Number);
  return (mm || 0) + (ss || 0) / 60;
};
// balldontlie positions are "G", "F", "C", "G-F", "F-C"... Bucket by the primary one.
export const posBucket = (pos) => (/^[GFC]/.test(pos ?? "") ? pos[0] : null);

// ── Defense vs position ───────────────────────────────────────────────────────
// Walk-forward: add() games in date order, and factor() only ever sees games already added.
// factor = PRA per minute that position scores vs this defense / league PRA per minute for
// that position, shrunk toward 1 with a prior worth n0 minutes.
export function createDvp({ n0 = 1500 } = {}) {
  const team = new Map(), league = new Map();
  const bump = (m, k, g) => { const s = m.get(k) ?? { pra: 0, min: 0 }; s.pra += g.pra; s.min += g.min; m.set(k, s); };
  return {
    add(g) { if (g.pos && g.min > 0) { bump(team, `${g.oppId}|${g.pos}`, g); bump(league, g.pos, g); } },
    factor(oppId, pos) {
      const l = league.get(pos), t = team.get(`${oppId}|${pos}`) ?? { pra: 0, min: 0 };
      if (!l?.min) return 1;
      const rate = l.pra / l.min;
      return (t.pra + n0 * rate) / ((t.min + n0) * rate);
    },
    table() {
      return [...team].map(([k, t]) => { const [oppId, pos] = k.split("|"); return { oppId: +oppId, pos, minutes: +t.min.toFixed(1), factor: +this.factor(+oppId, pos).toFixed(4) }; });
    },
  };
}

// ── Projection ────────────────────────────────────────────────────────────────
// hist: the player's prior games, any order, {date, min, pra}. Games under 1 minute (DNP) are
// dropped. Returns null without enough recent games to say anything.
export const DEFAULTS = { decay: 0.9, window: 20, minGames: 5, sdPriorCv: 0.32, sdPriorN: 5, sdFloorCv: 0.15, sdScale: 1 };
export function projectPRA(hist, { dvpFactor = 1, ...opts } = {}) {
  const o = { ...DEFAULTS, ...opts };
  const games = hist.filter((g) => g.min >= 1).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, o.window);
  if (games.length < o.minGames) return null;
  let w = 0, wMin = 0, wPra = 0;
  games.forEach((g, i) => { const k = o.decay ** i; w += k; wMin += k * g.min; wPra += k * g.pra; });
  const minutes = wMin / w, rate = wPra / wMin, mu = rate * minutes * dvpFactor;
  // Game-to-game spread, shrunk toward cv * mu so a few quiet games don't make him look certain.
  const mean = games.reduce((s, g) => s + g.pra, 0) / games.length;
  const s2 = games.reduce((s, g) => s + (g.pra - mean) ** 2, 0) / (games.length - 1);
  // Floor: a run of steady games still shouldn't make him look near-certain.
  const sd = o.sdScale * Math.max(o.sdFloorCv * mu, Math.sqrt((games.length * s2 + o.sdPriorN * (o.sdPriorCv * mu) ** 2) / (games.length + o.sdPriorN)));
  return { mu, sd, minutes, rate, games: games.length };
}

// ── Bet evaluation ────────────────────────────────────────────────────────────
// shrink: how much of the model's disagreement with the market to keep (0 = trust the market
// fully, 1 = trust the model fully). Default 0.5 until the live log has enough closes to fit it.
export const RULES = { minEdge: 0.03, blowoutSpread: 10, shrink: 0.5 };
export function evaluateProp({ proj, line, alt = false, overOdds, underOdds = null, spread = null, injury = null, rules = RULES }) {
  if (!proj) return null;
  const r = { ...RULES, ...rules };
  const pModel = pOver(proj.mu, proj.sd, line, { alt }), anchor = marketPOver(overOdds, underOdds);
  const p = anchor + r.shrink * (pModel - anchor);
  const sides = [{ side: "over", p, odds: overOdds }];
  if (underOdds != null) sides.push({ side: "under", p: 1 - p, odds: underOdds });
  const best = sides.map((s) => ({ ...s, edge: s.p - impliedProb(s.odds), ev: ev(s.p, s.odds) })).sort((a, b) => b.edge - a.edge)[0];
  const flags = {
    blowout: spread != null && Math.abs(spread) >= r.blowoutSpread,
    injury: injury?.self ? `player ${injury.self}` : injury?.teammatesOut?.length ? `teammate out: ${injury.teammatesOut.join(", ")}` : null,
  };
  // A teammate being out is a reason to look harder (usage goes up), not a reason to skip.
  const bet = best.edge >= r.minEdge && !flags.blowout && !injury?.self;
  return { projection: +proj.mu.toFixed(1), sd: +proj.sd.toFixed(1), pModel: +pModel.toFixed(3), pMarket: +anchor.toFixed(3), p: +p.toFixed(3),
    side: best.side, edge: +best.edge.toFixed(3), ev: +best.ev.toFixed(3), flags, bet };
}
