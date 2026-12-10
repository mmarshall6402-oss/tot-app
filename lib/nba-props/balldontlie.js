// balldontlie NBA API client (https://docs.balldontlie.io). Used instead of nba_api because
// stats.nba.com blocks cloud IPs (Vercel included). Needs BALLDONTLIE_API_KEY on the
// ALL-STAR tier or higher for /v1/stats and /v1/player_injuries (free tier gets 401).
// Auth is the raw key in Authorization, no "Bearer".
import { parseMinutes, posBucket } from "./engine.js";

const BASE = "https://api.balldontlie.io";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GET every page of a cursor-paginated endpoint. minIntervalMs keeps us under the tier's
// rate limit (60/min on ALL-STAR); maxPages bounds one call so a cron can resume next run.
// Returns { data, done } where done = false means maxPages stopped it early.
export async function bdlAll(path, params = {}, { key = process.env.BALLDONTLIE_API_KEY, minIntervalMs = 1050, maxPages = Infinity, onPage } = {}) {
  if (!key) throw new Error("BALLDONTLIE_API_KEY is not set");
  const data = [];
  let cursor, pages = 0;
  while (pages < maxPages) {
    const qs = new URLSearchParams({ per_page: "100" });
    for (const [k, v] of Object.entries(params)) for (const x of [].concat(v)) qs.append(k, String(x));
    if (cursor != null) qs.set("cursor", String(cursor));
    const started = Date.now();
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${BASE}${path}?${qs}`, { headers: { Authorization: key }, signal: AbortSignal.timeout(30000) });
      if (res.status !== 429 || attempt >= 4) break;
      await sleep(15000 * (attempt + 1)); // rate limited: back off, then retry the same page
    }
    if (res.status === 401) throw new Error(`balldontlie 401 on ${path}: missing key, or the key's tier doesn't include this endpoint`);
    if (!res.ok) throw new Error(`balldontlie ${res.status} on ${path}`);
    const json = await res.json();
    data.push(...(json.data ?? []));
    pages++;
    onPage?.(pages, data.length);
    cursor = json.meta?.next_cursor;
    if (cursor == null) return { data, done: true };
    await sleep(Math.max(0, minIntervalMs - (Date.now() - started)));
  }
  return { data, done: false };
}

// One /v1/stats row -> the flat shape the engine and nba_player_games use.
export function normalizeStat(s) {
  const g = s.game, teamId = s.team?.id ?? s.player?.team_id, isHome = teamId === g.home_team_id;
  const pts = s.pts ?? 0, reb = s.reb ?? 0, ast = s.ast ?? 0;
  return {
    player_id: s.player.id, player_name: `${s.player.first_name} ${s.player.last_name}`.trim(), pos: posBucket(s.player.position),
    game_id: g.id, date: String(g.date).slice(0, 10), season: g.season, postseason: !!g.postseason,
    team_id: teamId, opp_id: isHome ? g.visitor_team_id : g.home_team_id, is_home: isHome,
    min: +parseMinutes(s.min).toFixed(2), pts, reb, ast, pra: pts + reb + ast,
  };
}
// Box scores exist for games in progress too; only finished games feed the model.
export const isFinal = (s) => /final/i.test(s.game?.status ?? "");
