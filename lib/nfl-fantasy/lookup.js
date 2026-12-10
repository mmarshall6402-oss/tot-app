// Resolves an ESPN-shaped player (from lib/nfl-roster.js's lookupNFLPlayer/
// findMentionedNFLPlayers) to its nfl_fantasy_rankings row, so
// app/api/nfl/fantasy/route.js can ground Start/Sit/Trade/Ask answers in the
// real VORP/projection data instead of Claude's own training knowledge. A
// miss here (rookie not yet ranked, name mismatch) returns null — callers
// fall back to the plain ESPN roster/injury line, same graceful-degrade
// posture as the rest of this feature.
import { createClient } from "@supabase/supabase-js";

const getSupabase = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const COLUMNS = "name, position, team, season, projected_points, ceiling_points, floor_points, vorp, rank_overall, rank_position, tier, injury_status, projected_ppg, actual_ppg, games_played_actual, regression_delta, change_note";

function normalizeFormat(scoringFormat) {
  const s = (scoringFormat || "ppr").toLowerCase();
  if (s.includes("half")) return "half_ppr";
  if (s.includes("standard")) return "standard";
  return "ppr";
}

function fmt(n) {
  return typeof n === "number" ? n.toFixed(1) : "?";
}

function formatRankingLine(row) {
  const vorpSign = row.vorp >= 0 ? "+" : "";
  return `${row.name} (${row.position}, ${row.team || "?"}) — proj ${fmt(row.projected_points)} pts, ` +
    `VORP ${vorpSign}${fmt(row.vorp)} (Tier ${row.tier}, ${row.position}${row.rank_position} overall #${row.rank_overall}) — ` +
    `ceiling ${fmt(row.ceiling_points)} / floor ${fmt(row.floor_points)} — injury: ${row.injury_status || "none listed"}`;
}

// The player's nfl_fantasy_rankings row for this scoring format, or null.
export async function rankingsRow(espnPlayer, scoringFormat) {
  if (!espnPlayer) return null;
  const format = normalizeFormat(scoringFormat);
  try {
    const supabase = getSupabase();
    let row = null;

    if (espnPlayer.id) {
      const { data } = await supabase.from("nfl_fantasy_rankings").select(COLUMNS)
        .eq("scoring_format", format).eq("espn_id", String(espnPlayer.id)).order("season", { ascending: false }).limit(1);
      row = data?.[0] || null;
    }
    if (!row && espnPlayer.name) {
      const { data } = await supabase.from("nfl_fantasy_rankings").select(COLUMNS)
        .eq("scoring_format", format).ilike("name", espnPlayer.name).order("season", { ascending: false }).limit(1);
      row = data?.[0] || null;
    }
    return row;
  } catch (e) {
    console.warn("[nfl-fantasy] rankings lookup failed:", e.message);
    return null;
  }
}

export async function rankingsContextLine(espnPlayer, scoringFormat) {
  const row = await rankingsRow(espnPlayer, scoringFormat);
  return row ? formatRankingLine(row) : null;
}

// Every ranked player on a team (same format), for teammate-injury effects in Start/Sit.
export async function teamRankingRows(team, scoringFormat) {
  if (!team) return [];
  try {
    const { data } = await getSupabase().from("nfl_fantasy_rankings")
      .select("name, position, season, projected_ppg, games_played_actual, injury_status")
      .eq("scoring_format", normalizeFormat(scoringFormat)).eq("team", team);
    const latest = Math.max(...(data ?? []).map((r) => r.season));
    return (data ?? []).filter((r) => r.season === latest);
  } catch (e) {
    console.warn("[nfl-fantasy] team lookup failed:", e.message);
    return [];
  }
}
