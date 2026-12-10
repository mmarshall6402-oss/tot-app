#!/usr/bin/env node
// Walk-forward backtest + fit of the weekly prop projection (lib/nfl-props/project.js).
//   node scripts/nfl-props/backtest.js [firstSeason=2019] [lastSeason=2025]
// Needs data/nflverse/raw/pbp_<season>.csv.gz + ngs_<type>.csv.gz (downloaded if missing) and
// data/nfl-epa/team-games.json (run scripts/nfl-epa/fit-spread.js first).
// For each test season S, everything (hyperparams, weights, distribution) is fit on seasons < S.
// No historical prop lines exist in this repo, so P(over) calibration is checked against a
// proxy line (season average rounded to x.5) — that tests the distribution, not an edge.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { gunzipSync } from "zlib";
import { parseCsvColumns } from "../../lib/nfl-fantasy/csv-columns.js";
import { buildRatings } from "../../lib/nfl-epa/team-epa.js";
import { fitLinear } from "../../lib/nfl-epa/spread-model.js";
import { PLAYER_COLS, aggregatePlayers } from "../../lib/nfl-props/player-weeks.js";
import { MARKETS, VARIANTS, marketInputs, featureVector, predict, fitDistribution, pOver, groupBy } from "../../lib/nfl-props/project.js";
import { brierScore, calibrationBuckets, defaultBuckets } from "../../lib/backtest/metrics.js";

const [first = 2019, last = 2025] = process.argv.slice(2).map(Number);
const RAW = "data/nflverse/raw", OUT = "data/nfl-props", BASE = "https://github.com/nflverse/nflverse-data/releases/download";
export const LEAGUE_TEAM_TOTAL = 22.5;
mkdirSync(RAW, { recursive: true }); mkdirSync(OUT, { recursive: true });

async function gz(file, url) {
  if (!existsSync(file)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return gunzipSync(readFileSync(file)).toString("utf8");
}

// ── Data ────────────────────────────────────────────────────────────────────
const PW_CACHE = `${RAW}/player-weeks.json`;
const pw = existsSync(PW_CACHE) ? JSON.parse(readFileSync(PW_CACHE, "utf8")) : [];
for (let s = first; s <= last; s++) {
  if (pw.some((r) => r.season === s)) continue;
  console.log(`[props] aggregating players ${s}...`);
  pw.push(...aggregatePlayers(parseCsvColumns(await gz(`${RAW}/pbp_${s}.csv.gz`, `${BASE}/pbp/play_by_play_${s}.csv.gz`), PLAYER_COLS).rows));
}
writeFileSync(PW_CACHE, JSON.stringify(pw));
const playerWeeks = pw.filter((r) => r.season >= first && r.season <= last);

const ngs = {};
for (const type of ["receiving", "rushing", "passing"]) {
  const text = await gz(`${RAW}/ngs_${type}.csv.gz`, `${BASE}/nextgen_stats/ngs_${type}.csv.gz`);
  const cols = ["season", "week", "player_gsis_id", "targets", "rush_attempts", "attempts", ...new Set(Object.values(MARKETS).filter((m) => m.ngs[0] === type).flatMap((m) => m.ngs[1]))];
  ngs[type] = groupBy(parseCsvColumns(text, cols).rows.filter((r) => +r.week > 0).map((r) => ({ ...r, season: +r.season, week: +r.week })), (r) => r.player_gsis_id);
}

const epaCache = JSON.parse(readFileSync("data/nfl-epa/team-games.json", "utf8"));
const epaModel = JSON.parse(readFileSync("data/nfl-epa/spread-model.json", "utf8"));
const ratings = buildRatings(epaCache.teamGames, epaCache.games, epaModel.hyperparams);
const gameById = new Map(epaCache.games.map((g) => [g.gameId, g]));

// League priors for season S come from season S-1 (S itself for the first season, which is train-only).
function leaguePriors(season) {
  const src = playerWeeks.filter((r) => r.season === (season === first ? first : season - 1));
  const sum = (f) => src.reduce((s, r) => s + r[f], 0);
  const eff = Object.fromEntries(Object.entries(MARKETS).map(([k, m]) => [k, sum(m.num) / sum(m.vol)]));
  const ngsMean = {};
  for (const [type, byPlayer] of Object.entries(ngs)) for (const rows of byPlayer.values()) for (const r of rows) {
    if (r.season !== (season === first ? first : season - 1)) continue;
    for (const [k, v] of Object.entries(r)) if (!["season", "week", "player_gsis_id"].includes(k) && Number.isFinite(+v) && v !== "") {
      (ngsMean[`${type}.${k}`] ??= []).push(+v);
    }
  }
  return { eff, ngs: Object.fromEntries(Object.entries(ngsMean).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length])) };
}
const priors = new Map([...new Set(playerWeeks.map((r) => r.season))].map((s) => [s, leaguePriors(s)]));

// ── Samples: one per (player-game, market), features built from prior games only ──
const GRID = [];
for (const decay of [0.75, 0.85, 0.95]) for (const prevW of [0.3, 0.6]) GRID.push({ decay, prevW });
const byPlayer = groupBy(playerWeeks, (r) => r.playerId);

function buildSamples(hp) {
  const out = Object.fromEntries(Object.keys(MARKETS).map((k) => [k, []]));
  for (const games of byPlayer.values()) {
    games.sort((a, b) => a.season - b.season || a.week - b.week);
    games.forEach((g, i) => {
      const hist = games.slice(0, i).filter((h) => h.season >= g.season - 1);
      const pri = priors.get(g.season), game = gameById.get(g.gameId), r = ratings.get(`${g.gameId}|${g.opp}`);
      const teamTotal = game?.total == null ? null : (game.total + (game.home === g.team ? 1 : -1) * game.spread) / 2;
      const cur = hist.filter((h) => h.season === g.season), avgSrc = cur.length ? cur : hist;
      for (const [market, m] of Object.entries(MARKETS)) {
        const ngsPrior = (ngs[m.ngs[0]].get(g.playerId) ?? []).filter((n) => n.season >= g.season - 1 && (n.season < g.season || n.week < g.week));
        const inp = marketInputs(market, hist, ngsPrior, g.season, hp, pri);
        if (!inp) continue;
        out[market].push({ season: g.season, actual: g[m.num], lastWeek: hist.at(-1)[m.num],
          seasonAvg: avgSrc.reduce((s, h) => s + h[m.num], 0) / avgSrc.length,
          x: featureVector(inp, { oppDef: r?.[m.def], impliedDev: teamTotal == null ? 0 : teamTotal - LEAGUE_TEAM_TOTAL }) });
      }
    });
  }
  return out;
}
console.log(`[props] building samples for ${GRID.length} hyperparameter combos...`);
const samplesByCombo = GRID.map(buildSamples);

// ── Fit / evaluate ───────────────────────────────────────────────────────────
const mae = (rows, f) => rows.reduce((s, r) => s + Math.abs(r.actual - f(r)), 0) / rows.length;
const fitVariant = (rows, cols) => fitLinear(rows.map((r) => r.x.slice(0, cols)), rows.map((r) => r.actual), 1);

function fitMarket(market, trainSeasons) {
  let best;
  GRID.forEach((hp, i) => {
    const train = samplesByCombo[i][market].filter((r) => trainSeasons.includes(r.season));
    const w = fitVariant(train, VARIANTS.full), err = mae(train, (r) => predict(w, r.x));
    if (!best || err < best.err) best = { hp, i, err };
  });
  const train = samplesByCombo[best.i][market].filter((r) => trainSeasons.includes(r.season));
  const weights = Object.fromEntries(Object.entries(VARIANTS).map(([v, cols]) => [v, fitVariant(train, cols)]));
  const dist = fitDistribution(train.map((r) => ({ mu: predict(weights.full, r.x), actual: r.actual })).filter((p) => p.mu > 0.5));
  return { hp: best.hp, i: best.i, weights, dist };
}

const seasons = [...new Set(playerWeeks.map((r) => r.season))].sort();
const report = {};
for (const market of Object.keys(MARKETS)) {
  const folds = [], pooledPreds = [];
  for (const test of seasons.slice(2)) {
    const fit = fitMarket(market, seasons.filter((s) => s < test));
    const rows = samplesByCombo[fit.i][market].filter((r) => r.season === test);
    const preds = rows.map((r) => { const mu = predict(fit.weights.full, r.x), line = Math.floor(r.seasonAvg) + 0.5;
      return { p: pOver(fit.dist, mu, line), outcome: r.actual > line ? 1 : 0 }; });
    pooledPreds.push(...preds);
    const baseRate = preds.reduce((s, p) => s + p.outcome, 0) / preds.length;
    folds.push({ season: test, n: rows.length, hp: fit.hp,
      mae: { lastWeek: mae(rows, (r) => r.lastWeek), seasonAvg: mae(rows, (r) => r.seasonAvg),
        ...Object.fromEntries(Object.keys(VARIANTS).map((v) => [v, mae(rows, (r) => predict(fit.weights[v], r.x))])) },
      brier: brierScore(preds), brierBaseRate: brierScore(preds.map((p) => ({ ...p, p: baseRate }))) });
  }
  report[market] = { folds, brier: brierScore(pooledPreds), calibration: calibrationBuckets(pooledPreds, defaultBuckets(0.05, 0.95, 9)) };
}

// ── Print ────────────────────────────────────────────────────────────────────
const f2 = (v) => v.toFixed(2);
for (const [market, r] of Object.entries(report)) {
  console.log(`\n${market}  (MAE, lower is better; Brier on P(over season-avg line))`);
  console.log("season  n      lastWk  seasAvg  base   +ctx   +NGS    Brier   (base-rate Brier)");
  for (const f of r.folds) console.log(`${f.season}    ${String(f.n).padEnd(6)} ${f2(f.mae.lastWeek).padEnd(7)} ${f2(f.mae.seasonAvg).padEnd(8)} ${f2(f.mae.base).padEnd(6)} ${f2(f.mae.context).padEnd(6)} ${f2(f.mae.full).padEnd(7)} ${f.brier.toFixed(4)}  (${f.brierBaseRate.toFixed(4)})`);
  const n = r.folds.reduce((s, f) => s + f.n, 0), pool = (k) => r.folds.reduce((s, f) => s + f.mae[k] * f.n, 0) / n;
  r.pooledMae = Object.fromEntries(["lastWeek", "seasonAvg", ...Object.keys(VARIANTS)].map((k) => [k, pool(k)]));
  console.log(`pooled  ${String(n).padEnd(6)} ${["lastWeek", "seasonAvg", "base", "context", "full"].map((k) => f2(r.pooledMae[k]).padEnd(k === "seasonAvg" ? 8 : 6)).join(" ")}  ${r.brier.toFixed(4)}`);
  console.log("calibration: " + r.calibration.filter((b) => b.n).map((b) => `${b.label} ${(b.actual * 100).toFixed(0)}% (n=${b.n})`).join(" | "));
}

// ── Production fit on every season ───────────────────────────────────────────
// Live priors for the next season come from the last full season (leaguePriors lags by one).
const model = { fittedAt: new Date().toISOString(), seasons, leagueTeamTotal: LEAGUE_TEAM_TOTAL, priors: leaguePriors(seasons.at(-1) + 1), markets: {} };
for (const market of Object.keys(MARKETS)) {
  const fit = fitMarket(market, seasons);
  model.markets[market] = { hp: fit.hp, weights: fit.weights.full.map((w) => +w.toFixed(5)), dist: fit.dist, backtest: { pooledMae: report[market].pooledMae, brier: report[market].brier } };
}
writeFileSync(`${OUT}/model.json`, JSON.stringify(model));
console.log(`\nwrote ${OUT}/model.json`);
