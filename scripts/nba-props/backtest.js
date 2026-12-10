// scripts/nba-props/backtest.js — `npm run nba-props-backtest [2021 2022 ...]`
//
// Walk-forward backtest of the NBA PRA engine (lib/nba-props/engine.js) on balldontlie box
// scores. Needs BALLDONTLIE_API_KEY (ALL-STAR tier or higher) in .env.local or the env; pulls
// are cached in data/nba/raw/ (gitignored), ~5 min per season at 60 req/min the first time.
//
// For each test season, hyperparameters (decay, window, DvP shrinkage) are picked by MAE on
// earlier seasons only, and sdScale by Brier on earlier seasons only, then scored on the test
// season. Every projection uses only games before that date (DvP included).
//
// No historical PRA lines here, so P(over) is scored against a proxy line: floor(last-10 avg)
// + 0.5. That tests whether the probabilities are calibrated, NOT whether there's an edge over
// the book. Edge needs real lines: balldontlie GOAT tier (/v2/odds/player_props) or the live
// log once the odds side is built. Writes data/nba-props/model.json.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { bdlAll, normalizeStat, isFinal } from "../../lib/nba-props/balldontlie.js";
import { DEFAULTS, createDvp, pOver, projectPRA } from "../../lib/nba-props/engine.js";
import { brierScore, calibrationBuckets, defaultBuckets } from "../../lib/backtest/metrics.js";

try { process.loadEnvFile(".env.local"); } catch {}
const RAW = "data/nba/raw", OUT = "data/nba-props/model.json";
const CURRENT = new Date().getMonth() >= 8 ? new Date().getFullYear() : new Date().getFullYear() - 1;
const SEASONS = process.argv.slice(2).map(Number).filter(Boolean);
if (!SEASONS.length) for (let s = CURRENT - 5; s <= CURRENT; s++) SEASONS.push(s);
const GRID = { decay: [0.8, 0.85, 0.9, 0.95, 1], window: [10, 20, 40], dvpN0: [null, 500, 1500, 5000] };
const SD_SCALES = Array.from({ length: 17 }, (_, i) => +(0.7 + i * 0.05).toFixed(2));
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

// Regular-season finished games with minutes, cached. The current season re-pulls after 12h.
async function loadSeason(season) {
  const file = `${RAW}/stats_${season}.json`;
  if (existsSync(file) && (season < CURRENT || Date.now() - statSync(file).mtimeMs < 12 * 3600e3)) return JSON.parse(readFileSync(file, "utf8"));
  console.log(`pulling ${season} from balldontlie...`);
  const { data } = await bdlAll("/v1/stats", { "seasons[]": season }, { onPage: (p, n) => p % 25 === 0 && console.log(`  page ${p}, ${n} rows`) });
  const rows = data.filter(isFinal).map(normalizeStat).filter((g) => !g.postseason && g.min >= 1 && g.opp_id);
  mkdirSync(RAW, { recursive: true });
  writeFileSync(file, JSON.stringify(rows));
  return rows;
}

// One pass over every season in date order. History carries across seasons (last N games),
// DvP resets each season. Players with fewer than minGames prior games are skipped.
function simulate(bySeason, { decay, window, dvpN0 }) {
  const hist = new Map(), out = [];
  for (const [season, rows] of bySeason) {
    const dvp = createDvp({ n0: dvpN0 ?? undefined }), seasonTot = new Map();
    const byDate = new Map();
    for (const r of rows) (byDate.get(r.date) ?? byDate.set(r.date, []).get(r.date)).push(r);
    for (const date of [...byDate.keys()].sort()) {
      const day = byDate.get(date);
      for (const g of day) {
        const h = hist.get(g.player_id) ?? [];
        const proj = projectPRA(h.slice(-window), { decay, window, sdScale: 1, dvpFactor: dvpN0 == null ? 1 : dvp.factor(g.opp_id, g.pos) });
        if (!proj) continue;
        const naive10 = mean(h.slice(-10).map((x) => x.pra)), st = seasonTot.get(g.player_id);
        out.push({ season, mu: proj.mu, sd: proj.sd, actual: g.pra, naive10, seasonAvg: st ? st.pra / st.n : naive10, line: Math.floor(naive10) + 0.5 });
      }
      // Only after the whole day is projected: same-day games can't leak into each other.
      for (const g of day) {
        if (!hist.has(g.player_id)) hist.set(g.player_id, []);
        hist.get(g.player_id).push({ date: g.date, min: g.min, pra: g.pra });
        const st = seasonTot.get(g.player_id) ?? { pra: 0, n: 0 }; st.pra += g.pra; st.n++; seasonTot.set(g.player_id, st);
        dvp.add({ oppId: g.opp_id, pos: g.pos, min: g.min, pra: g.pra });
      }
    }
  }
  return out;
}

const mae = (preds, k = "mu") => mean(preds.map((p) => Math.abs(p[k] - p.actual)));
const probs = (preds, sdScale) => preds.map((p) => ({ p: pOver(p.mu, p.sd * sdScale, p.line), outcome: p.actual > p.line ? 1 : 0 }));
const bestSdScale = (preds) => SD_SCALES.map((s) => [s, brierScore(probs(preds, s))]).sort((a, b) => a[1] - b[1])[0][0];

const bySeason = new Map();
for (const s of SEASONS) bySeason.set(s, await loadSeason(s));
console.log(`seasons ${SEASONS.join(", ")}: ${[...bySeason.values()].map((r) => r.length).join(" / ")} player-games`);

const configs = GRID.decay.flatMap((decay) => GRID.window.flatMap((window) => GRID.dvpN0.map((dvpN0) => ({ decay, window, dvpN0 }))));
const runs = configs.map((cfg, i) => { process.stdout.write(`\rsimulating ${i + 1}/${configs.length}`); return { cfg, preds: simulate(bySeason, cfg) }; });
console.log();

// Walk-forward: first season is warmup only; each later season is scored with params fit before it.
const folds = [], pooled = [];
for (const test of SEASONS.slice(1)) {
  const train = (r) => r.preds.filter((p) => p.season < test);
  const { cfg, preds } = runs.map((r) => ({ ...r, trainMae: mae(train(r)) })).sort((a, b) => a.trainMae - b.trainMae)[0];
  const sdScale = bestSdScale(preds.filter((p) => p.season < test));
  const testPreds = preds.filter((p) => p.season === test), pr = probs(testPreds, sdScale);
  const baseRate = mean(probs(preds.filter((p) => p.season < test), 1).map((x) => x.outcome));
  pooled.push(...pr);
  folds.push({ season: test, n: testPreds.length, hp: { ...cfg, sdScale }, mae: { model: mae(testPreds), last10: mae(testPreds, "naive10"), seasonAvg: mae(testPreds, "seasonAvg") },
    brier: brierScore(pr), brierBaseRate: brierScore(pr.map((x) => ({ ...x, p: baseRate }))) });
}

const f2 = (x) => x.toFixed(2).padEnd(7);
console.log("\nseason  n       model  last10 sznAvg  brier   (base rate)  hp");
for (const f of folds) console.log(`${f.season}    ${String(f.n).padEnd(7)} ${f2(f.mae.model)}${f2(f.mae.last10)}${f2(f.mae.seasonAvg)}${f.brier.toFixed(4)}  (${f.brierBaseRate.toFixed(4)})     decay ${f.hp.decay} window ${f.hp.window} dvpN0 ${f.hp.dvpN0 ?? "off"} sdScale ${f.hp.sdScale}`);
const calibration = calibrationBuckets(pooled, defaultBuckets(0.05, 0.95, 9));
console.log(`pooled Brier ${brierScore(pooled).toFixed(4)} on ${pooled.length} props (proxy line, not real lines)`);
console.log("calibration: " + calibration.filter((b) => b.n).map((b) => `${b.label} ${(b.actual * 100).toFixed(0)}% (n=${b.n})`).join(" | "));

// Final params: fit on every scored season (warmup excluded), for live use.
const final = runs.map((r) => ({ ...r, all: mae(r.preds.filter((p) => p.season > SEASONS[0])) })).sort((a, b) => a.all - b.all)[0];
const hp = { ...DEFAULTS, ...final.cfg, sdScale: bestSdScale(final.preds.filter((p) => p.season > SEASONS[0])) };
mkdirSync("data/nba-props", { recursive: true });
writeFileSync(OUT, JSON.stringify({ fitAt: new Date().toISOString(), seasons: SEASONS, hp, backtest: { folds, pooledBrier: brierScore(pooled), calibration } }, null, 2) + "\n");
console.log(`\nwrote ${OUT}: decay ${hp.decay} window ${hp.window} dvpN0 ${hp.dvpN0 ?? "off"} sdScale ${hp.sdScale}`);
