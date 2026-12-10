// Scores the prop model's live log (nfl_prop_projection_log) for the Record tab. Pure.
// One "pick" per (event, player, market): the last line logged before kickoff, which is the
// closest thing to the closing line this log has. The honest test is the model's Brier vs
// the book's own no-vig probability on the same lines, not a win rate on its own.
import { brierScore, wilsonInterval } from "../backtest/metrics.js";
import { groupBy } from "./project.js";

export const LEAN_THRESHOLD = 0.05; // must match the LEAN tag in components/NFLSection.js
const payout = (american) => (american > 0 ? american / 100 : 100 / -american);

export function summarizePropLog(rows) {
  const groups = [...groupBy(rows, (r) => `${r.event_id}|${r.gsis_id}|${r.market}`).values()].map((g) => {
    const pre = g.filter((r) => !r.commence_time || r.logged_at < r.commence_time).sort((a, b) => (a.logged_at < b.logged_at ? -1 : 1));
    return pre.length ? { first: pre[0], last: pre.at(-1) } : null;
  }).filter(Boolean);

  const settled = groups.filter(({ last }) => last.actual != null && +last.actual !== +last.line)
    .map((g) => ({ ...g, over: +g.last.actual > +g.last.line ? 1 : 0 }));
  const withBook = settled.filter(({ last }) => last.market_p_over != null);

  const leans = settled.flatMap(({ last, over }) => {
    const gap = last.market_p_over == null ? 0 : last.p_over - last.market_p_over;
    if (Math.abs(gap) < LEAN_THRESHOLD) return [];
    const side = gap > 0 ? "over" : "under", odds = side === "over" ? last.over_odds : last.under_odds, won = (side === "over") === (over === 1);
    return [{ won, units: odds == null ? null : won ? payout(odds) : -1 }];
  });
  const wins = leans.filter((l) => l.won).length, ci = wilsonInterval(wins, leans.length);

  // Did the line move toward the model's first read? (only groups whose line changed)
  const moved = groups.filter(({ first, last }) => +first.line !== +last.line && first.market_p_over != null && Math.abs(first.p_over - first.market_p_over) >= LEAN_THRESHOLD)
    .map(({ first, last }) => (first.p_over > first.market_p_over) === (+last.line > +first.line));

  return {
    logged: groups.length, settled: settled.length,
    modelBrier: brierScore(withBook.map(({ last, over }) => ({ p: +last.p_over, outcome: over }))),
    bookBrier: brierScore(withBook.map(({ last, over }) => ({ p: +last.market_p_over, outcome: over }))),
    leans: { n: leans.length, wins, winPct: leans.length ? wins / leans.length : null, ciLo: ci.lo, ciHi: ci.hi,
      units: leans.some((l) => l.units != null) ? +leans.reduce((s, l) => s + (l.units ?? 0), 0).toFixed(2) : null },
    lineMove: { n: moved.length, ourWay: moved.filter(Boolean).length },
  };
}
