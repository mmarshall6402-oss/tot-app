// EPA spread model. Linear: expected home margin = hfa*isHome + w · (home - away rating diffs).
// Fit by least squares against the CLOSING spread (a far less noisy target than final
// margins), then used only as a small adjustment on top of the market line:
//   pred = line + k * (model - line),  k fit on results.
// A bet is flagged only when |model - line| exceeds the model's typical miss vs the close.
import { STATS } from "./team-epa.js";

export const FEATURES = ["hfa", ...STATS.map((s) => `${s}Diff`)];

export function features(game, ratings) {
  const h = ratings.get(`${game.gameId}|${game.home}`), a = ratings.get(`${game.gameId}|${game.away}`);
  if (!h || !a) return null;
  return [game.neutral ? 0 : 1, ...STATS.map((s) => h[s] - a[s])];
}

// Ridge regression via normal equations + Gaussian elimination (d is tiny).
export function fitLinear(X, y, l2 = 1e-3) {
  const d = X[0].length, A = Array.from({ length: d }, (_, i) => Array(d + 1).fill(0).map((_, j) => (i === j ? l2 : 0)));
  X.forEach((x, n) => { for (let i = 0; i < d; i++) { for (let j = 0; j < d; j++) A[i][j] += x[i] * x[j]; A[i][d] += x[i] * y[n]; } });
  for (let c = 0; c < d; c++) {
    const p = A.reduce((best, row, r) => (r >= c && Math.abs(row[c]) > Math.abs(A[best][c]) ? r : best), c);
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < d; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let j = c; j <= d; j++) A[r][j] -= f * A[c][j]; }
  }
  return A.map((row, i) => row[d] / row[i]);
}

export const dot = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);
export const rmse = (errs) => Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length);

// Abramowitz & Stegun 26.2.17 (same approximation as lib/nfl-probability.js).
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

// rows: [{x, spread, result}] -> everything needed to price a game.
export function fitSpreadModel(rows) {
  const w = fitLinear(rows.map((r) => r.x), rows.map((r) => r.spread));
  const gap = rows.map((r) => dot(w, r.x) - r.spread);
  // k: how much of the model's disagreement with the close actually shows up in results (no intercept).
  const k = rows.reduce((s, r, i) => s + gap[i] * (r.result - r.spread), 0) / gap.reduce((s, g) => s + g * g, 0);
  const sigma = rmse(rows.map((r, i) => r.result - (r.spread + k * gap[i])));
  return { weights: w, err: rmse(gap), k, sigma };
}

// line = closing/current spread (expected home margin, nflverse sign convention).
export function priceGame(model, x, line) {
  const modelSpread = dot(model.weights, x), gap = modelSpread - line;
  const pred = line + model.k * gap;
  return { modelSpread, gap, pred, pHomeCover: normCdf((pred - line) / model.sigma), flag: Math.abs(gap) > model.err };
}
