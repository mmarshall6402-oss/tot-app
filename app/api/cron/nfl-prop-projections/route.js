// app/api/cron/nfl-prop-projections/route.js
//
// Daily: rebuilds the weekly prop model's inputs (lib/nfl-props/live.js) from last season's
// and this season's nflverse play-by-play + Next Gen Stats, stores them in nfl_prop_inputs,
// then fills in the actual stat on every logged projection whose game has been played.
// Same aggregation code as the backtest (scripts/nfl-props/backtest.js), so live can't drift.
import { readFileSync } from "fs";
import { join } from "path";
import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "../../../../lib/auth.js";
import { RELEASE_BASE, fetchText } from "../../../../lib/nfl-fantasy/nflverse-client.js";
import { parseCsvColumns } from "../../../../lib/nfl-fantasy/csv-columns.js";
import { TEAM_COLS } from "../../../../lib/nfl-epa/team-epa.js";
import { PLAYER_COLS } from "../../../../lib/nfl-props/player-weeks.js";
import { MARKETS, groupBy } from "../../../../lib/nfl-props/project.js";
import { aggregateSeason, buildLiveInputs } from "../../../../lib/nfl-props/live.js";
import { loadPropModel } from "../../../../lib/nfl-props/model-store.js";
import { nflTeamFullName } from "../../../../lib/nfl-team-names.js";

const getSupabase = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const PBP_COLS = [...new Set([...TEAM_COLS, ...PLAYER_COLS])];
const NGS_COLS = ["season", "week", "player_gsis_id", "targets", "rush_attempts", "attempts", ...new Set(Object.values(MARKETS).flatMap((m) => m.ngs[1]))];
// NFL season runs Sept-Feb; before March it's still last season (same rule as nflverse-ingest).
const currentNflSeason = (now = new Date()) => (now.getMonth() >= 2 ? now.getFullYear() : now.getFullYear() - 1);

// Logged projections whose game is over: take the player's first game after the logged week
// against the logged opponent. Players with no touches that week have no row and stay unresolved.
async function resolveLog(supabase, season, playerWeeks) {
  const { data: open, error } = await supabase.from("nfl_prop_projection_log").select("id, gsis_id, opponent, last_week, market")
    .eq("season", season).is("actual", null).lt("commence_time", new Date(Date.now() - 6 * 3600 * 1000).toISOString());
  if (error) throw new Error(error.message);
  const byPlayer = groupBy(playerWeeks.filter((r) => r.season === season), (r) => r.playerId);
  let resolved = 0;
  for (const row of open ?? []) {
    const game = (byPlayer.get(row.gsis_id) ?? []).sort((a, b) => a.week - b.week)
      .find((g) => g.week > row.last_week && nflTeamFullName(g.opp) === row.opponent);
    if (!game) continue;
    const { error: e } = await supabase.from("nfl_prop_projection_log").update({ actual: game[MARKETS[row.market].num], resolved_at: new Date().toISOString() }).eq("id", row.id);
    if (!e) resolved++;
  }
  return { open: open?.length ?? 0, resolved };
}

export async function GET(request) {
  const authHeader = request.headers.get("authorization")?.replace("Bearer ", "");
  if (!timingSafeEqual(authHeader, process.env.CRON_SECRET)) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const season = currentNflSeason(), supabase = getSupabase();
  try {
    // One season at a time so each raw CSV (~100MB unzipped) can be released before the next.
    const seasons = [];
    for (const s of [season - 1, season]) {
      seasons.push(aggregateSeason(parseCsvColumns(await fetchText(`${RELEASE_BASE}/pbp/play_by_play_${s}.csv.gz`), PBP_COLS).rows));
    }
    const ngsRows = {};
    for (const t of ["receiving", "rushing", "passing"]) ngsRows[t] = parseCsvColumns(await fetchText(`${RELEASE_BASE}/nextgen_stats/ngs_${t}.csv.gz`), NGS_COLS).rows;
    const { data: crosswalk, error: cwErr } = await supabase.from("nfl_fantasy_players").select("gsis_id, espn_id, name");
    if (cwErr) console.warn("[nfl-prop-projections] crosswalk unavailable:", cwErr.message);

    const epaHp = JSON.parse(readFileSync(join(process.cwd(), "data/nfl-epa/spread-model.json"), "utf8")).hyperparams;
    const inputs = buildLiveInputs({ season, seasons, ngsRows, crosswalk, model: loadPropModel(), epaHp });
    if (!Object.keys(inputs.players).length) throw new Error(`no ${season} players built — refusing to overwrite inputs`);
    const { error } = await supabase.from("nfl_prop_inputs").upsert({ season, data: inputs, computed_at: inputs.computedAt }, { onConflict: "season" });
    if (error) throw new Error(error.message);

    const log = await resolveLog(supabase, season, seasons.flatMap((s) => s.playerWeeks));
    return Response.json({ ok: true, season, players: Object.keys(inputs.players).length, teams: Object.keys(inputs.teams).length, log });
  } catch (e) {
    console.error("[nfl-prop-projections]", e);
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
