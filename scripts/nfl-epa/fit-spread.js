#!/usr/bin/env node
// Fits the EPA spread model and walk-forward backtests it.
//   node scripts/nfl-epa/fit-spread.js [firstSeason=2019] [lastSeason=2025] [--refresh]
// Raw pbp (.csv.gz, ~19MB/season) is cached in data/nflverse/raw/ (gitignored); the per-team-game
// aggregate is cached in data/nfl-epa/team-games.json so reruns skip download + parse.
// For each test season S: pick hyperparameters and weights using seasons < S only, then score S.
// Writes data/nfl-epa/spread-model.json (final fit on all seasons + backtest summary).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { gunzipSync } from "zlib";
import { aggregatePbp, buildRatings } from "../../lib/nfl-epa/team-epa.js";
import { FEATURES, features, fitSpreadModel, priceGame, dot, rmse } from "../../lib/nfl-epa/spread-model.js";
import { brierScore, logLoss, calibrationBuckets, defaultBuckets, wilsonInterval } from "../../lib/backtest/metrics.js";

const args = process.argv.slice(2), refresh = args.includes("--refresh");
const [first = 2019, last = 2025] = args.filter((a) => !a.startsWith("--")).map(Number);
const RELEASE_BASE = "https://github.com/nflverse/nflverse-data/releases/download";
const RAW = "data/nflverse/raw", OUT = "data/nfl-epa", CACHE = `${OUT}/team-games.json`;
mkdirSync(RAW, { recursive: true }); mkdirSync(OUT, { recursive: true });

async function loadSeason(season) {
  const file = `${RAW}/pbp_${season}.csv.gz`;
  if (!existsSync(file)) {
    const res = await fetch(`${RELEASE_BASE}/pbp/play_by_play_${season}.csv.gz`);
    if (!res.ok) throw new Error(`pbp ${season}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return aggregatePbp(gunzipSync(readFileSync(file)).toString("utf8"));
}

const cache = !refresh && existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : { games: [], teamGames: [] };
for (let s = first; s <= last; s++) {
  if (cache.games.some((g) => g.season === s)) continue;
  console.log(`[epa] aggregating ${s}...`);
  const { games, teamGames } = await loadSeason(s);
  cache.games.push(...games); cache.teamGames.push(...teamGames);
}
writeFileSync(CACHE, JSON.stringify(cache));
const games = cache.games.filter((g) => g.season >= first && g.season <= last);
const seasons = [...new Set(games.map((g) => g.season))].sort();
console.log(`[epa] ${games.length} games, seasons ${seasons.join(", ")}`);

// Hyperparameter grid: ratings are pre-game (no leakage), so build every combo once.
const GRID = [];
for (const decay of [1, 0.95, 0.9, 0.85, 0.8]) for (const n0 of [50, 150, 300, 500]) for (const carry of [0, 0.25, 0.5, 0.75, 1])
  GRID.push({ decay, n0, carry });
const rowsByCombo = GRID.map((hp) => {
  const ratings = buildRatings(cache.teamGames, games, hp);
  return games.map((g) => ({ ...g, x: features(g, ratings) })).filter((r) => r.x);
});

// Choose hyperparams by in-sample RMSE vs the close on training seasons only.
function fitOn(trainSeasons) {
  let best;
  GRID.forEach((hp, i) => {
    const train = rowsByCombo[i].filter((r) => trainSeasons.includes(r.season));
    const model = fitSpreadModel(train);
    if (!best || model.err < best.model.err) best = { hp, i, model };
  });
  return best;
}

const fmt = (v, d = 3) => (v == null ? "—" : v.toFixed(d));
const betStats = (bets) => {
  const wins = bets.filter((b) => b.won).length, n = bets.length, ci = wilsonInterval(wins, n);
  return { n, wins, winPct: n ? wins / n : null, ciLo: ci.lo, ciHi: ci.hi, roi110: n ? (wins * (100 / 110) - (n - wins)) / n : null };
};

const folds = [], allTest = [];
for (const test of seasons.slice(2)) {
  const { hp, i, model } = fitOn(seasons.filter((s) => s < test));
  const rows = rowsByCombo[i].filter((r) => r.season === test).map((r) => ({ ...r, ...priceGame(model, r.x, r.spread) }));
  for (const r of rows) {
    r.push = r.result === r.spread;
    r.homeCovered = r.result > r.spread ? 1 : 0;
    r.won = (r.gap > 0) === (r.homeCovered === 1);
  }
  allTest.push(...rows);
  const decided = rows.filter((r) => !r.push);
  folds.push({
    season: test, hp, model, games: rows.length,
    modelVsClose: rmse(rows.map((r) => r.modelSpread - r.spread)),
    closeVsResult: rmse(rows.map((r) => r.result - r.spread)),
    modelVsResult: rmse(rows.map((r) => r.result - r.modelSpread)),
    blendVsResult: rmse(rows.map((r) => r.result - r.pred)),
    brier: brierScore(decided.map((r) => ({ p: r.pHomeCover, outcome: r.homeCovered }))),
    flagged: betStats(decided.filter((r) => r.flag)),
  });
}

console.log("\nWalk-forward (train = all prior seasons, hyperparams chosen on train only)");
console.log("season  hp(decay/n0/carry)  k      err   RMSE model~close  close~result  model~result  blend~result  Brier   flagged W-L (win%)");
for (const f of folds) console.log(`${f.season}    ${f.hp.decay}/${f.hp.n0}/${f.hp.carry}`.padEnd(28) +
  `${fmt(f.model.k)}  ${fmt(f.model.err, 2)}  ${fmt(f.modelVsClose, 2).padEnd(16)}  ${fmt(f.closeVsResult, 2).padEnd(12)}  ${fmt(f.modelVsResult, 2).padEnd(12)}  ${fmt(f.blendVsResult, 2).padEnd(12)}  ${fmt(f.brier, 4)}  ${f.flagged.wins}-${f.flagged.n - f.flagged.wins} (${fmt(f.flagged.winPct * 100, 1)}%)`);

const decided = allTest.filter((r) => !r.push);
const preds = decided.map((r) => ({ p: r.pHomeCover, outcome: r.homeCovered }));
const thresholds = [1, 1.5, 2].map((m) => {
  const errBy = new Map(folds.map((f) => [f.season, f.model.err]));
  return { multipleOfErr: m, ...betStats(decided.filter((r) => Math.abs(r.gap) > m * errBy.get(r.season))) };
});
const pooled = {
  games: allTest.length, brier: brierScore(preds), coinFlipBrier: 0.25, logLoss: logLoss(preds),
  closeVsResult: rmse(allTest.map((r) => r.result - r.spread)), blendVsResult: rmse(allTest.map((r) => r.result - r.pred)),
  calibration: calibrationBuckets(preds, defaultBuckets(0.4, 0.6, 8)), thresholds,
};
console.log(`\nPooled ${pooled.games} games: Brier ${fmt(pooled.brier, 4)} (coin flip 0.2500), log loss ${fmt(pooled.logLoss, 4)}`);
console.log(`RMSE vs result: close ${fmt(pooled.closeVsResult, 3)}  blend ${fmt(pooled.blendVsResult, 3)}`);
console.log("Flag threshold   bets   W-L        win%    95% CI          ROI @-110   (break-even 52.4%)");
for (const t of thresholds) console.log(`>${t.multipleOfErr}x err`.padEnd(17) + `${String(t.n).padEnd(6)} ${`${t.wins}-${t.n - t.wins}`.padEnd(10)} ${fmt(t.winPct * 100, 1)}%   ${fmt(t.ciLo * 100, 1)}-${fmt(t.ciHi * 100, 1)}%     ${fmt(t.roi110 * 100, 1)}%`);
console.log("\nCalibration (P home covers)");
for (const b of pooled.calibration) if (b.n) console.log(`${b.label.padEnd(8)} n=${String(b.n).padEnd(5)} actual ${fmt(b.actual * 100, 1)}%`);

// Production fit: every season.
const final = fitOn(seasons);
const out = {
  fittedAt: new Date().toISOString(), seasons, hyperparams: final.hp, features: FEATURES,
  weights: Object.fromEntries(FEATURES.map((f, i) => [f, +final.model.weights[i].toFixed(4)])),
  err: final.model.err, k: final.model.k, sigma: final.model.sigma,
  backtest: { folds: folds.map(({ model, ...f }) => ({ ...f, k: model.k, err: model.err })), pooled },
};
writeFileSync(`${OUT}/spread-model.json`, JSON.stringify(out, null, 2));
console.log(`\nFinal fit (${seasons[0]}-${seasons.at(-1)}): hp ${JSON.stringify(final.hp)}, k ${fmt(final.model.k)}, err ${fmt(final.model.err, 2)}`);
console.log(Object.entries(out.weights).map(([f, w]) => `  ${f.padEnd(12)} ${w}`).join("\n"));
console.log(`wrote ${OUT}/spread-model.json`);
