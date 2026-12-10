// app/api/cron/nba-ingest/route.js
//
// Daily: pulls finished NBA box scores from balldontlie into nba_player_games, rebuilds this
// season's defense-vs-position table (nba_dvp) and replaces the injury report. Fetches in
// 7-day windows from the last stored date, so a first run (empty table) backfills the season
// across a few runs without gaps: it stops between windows when the time budget runs out.
import { readFileSync } from "fs";
import { join } from "path";
import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "../../../../lib/auth.js";
import { bdlAll, normalizeStat, isFinal } from "../../../../lib/nba-props/balldontlie.js";
import { createDvp } from "../../../../lib/nba-props/engine.js";

const getSupabase = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const BUDGET_MS = 240_000, WINDOW_DAYS = 7, DAY = 86_400_000;
const iso = (d) => d.toISOString().slice(0, 10);
// NBA season runs Oct-June and is named by its start year.
const currentNbaSeason = (now = new Date()) => (now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1);
// Same DvP shrinkage the backtest fit, once someone has run it (scripts/nba-props/backtest.js).
const dvpN0 = () => { try { return JSON.parse(readFileSync(join(process.cwd(), "data/nba-props/model.json"), "utf8")).hp.dvpN0 ?? undefined; } catch { return undefined; } };

async function upsertChunks(supabase, table, rows, onConflict) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from(table).upsert(rows.slice(i, i + 500), { onConflict });
    if (error) throw new Error(`${table}: ${error.message}`);
  }
}

async function ingestGames(supabase, season, started) {
  const { data: last, error } = await supabase.from("nba_player_games").select("date").eq("season", season).order("date", { ascending: false }).limit(1);
  if (error) throw new Error(error.message);
  // Re-pull 2 days back: late-finishing games and stat corrections land after the fact.
  let from = last?.[0] ? new Date(Date.parse(last[0].date) - 2 * DAY) : new Date(Date.UTC(season, 9, 1));
  const today = new Date(iso(new Date()));
  let rows = 0, windows = 0;
  while (from <= today && Date.now() - started < BUDGET_MS) {
    const to = new Date(Math.min(from.getTime() + (WINDOW_DAYS - 1) * DAY, today.getTime()));
    const { data } = await bdlAll("/v1/stats", { "seasons[]": season, start_date: iso(from), end_date: iso(to) });
    const games = data.filter(isFinal).map(normalizeStat).filter((g) => g.opp_id && g.team_id);
    await upsertChunks(supabase, "nba_player_games", games, "player_id,game_id");
    rows += games.length; windows++;
    from = new Date(to.getTime() + DAY);
  }
  return { rows, windows, caughtUp: from > today };
}

async function rebuildDvp(supabase, season) {
  const dvp = createDvp({ n0: dvpN0() });
  for (let page = 0; ; page++) {
    const { data, error } = await supabase.from("nba_player_games").select("opp_id, pos, min, pra")
      .eq("season", season).eq("postseason", false).order("player_id").order("game_id").range(page * 1000, page * 1000 + 999);
    if (error) throw new Error(error.message);
    for (const g of data) dvp.add({ oppId: g.opp_id, pos: g.pos, min: +g.min, pra: g.pra });
    if (data.length < 1000) break;
  }
  const now = new Date().toISOString(), table = dvp.table().map((t) => ({ season, team_id: t.oppId, pos: t.pos, minutes: t.minutes, factor: t.factor, updated_at: now }));
  await upsertChunks(supabase, "nba_dvp", table, "season,team_id,pos");
  return table.length;
}

async function replaceInjuries(supabase) {
  const { data } = await bdlAll("/v1/player_injuries");
  const now = new Date().toISOString();
  const rows = [...new Map(data.filter((i) => i.player?.id).map((i) => [i.player.id, {
    player_id: i.player.id, player_name: `${i.player.first_name} ${i.player.last_name}`.trim(), team_id: i.player.team_id ?? null,
    status: i.status ?? null, return_date: i.return_date ?? null, description: i.description ?? null, updated_at: now,
  }])).values()];
  await upsertChunks(supabase, "nba_player_injuries", rows, "player_id");
  // Anyone not on today's report is healthy again.
  const { error } = await supabase.from("nba_player_injuries").delete().lt("updated_at", now);
  if (error) throw new Error(error.message);
  return rows.length;
}

export async function GET(request) {
  const authHeader = request.headers.get("authorization")?.replace("Bearer ", "");
  if (!timingSafeEqual(authHeader, process.env.CRON_SECRET)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const started = Date.now(), season = currentNbaSeason(), supabase = getSupabase();
  try {
    const games = await ingestGames(supabase, season, started);
    const dvp = await rebuildDvp(supabase, season);
    const injuries = await replaceInjuries(supabase);
    return Response.json({ ok: true, season, games, dvp, injuries, ms: Date.now() - started });
  } catch (e) {
    console.error("[nba-ingest]", e);
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
