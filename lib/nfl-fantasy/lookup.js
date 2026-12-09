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

const COLUMNS = "player_id, season, name, position, team, projected_points, projected_ppg, replacement_pts, ceiling_points, floor_points, vorp, rank_overall, rank_position, tier, injury_status";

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

// Latest-season rankings row for a player (espn_id first, name fallback).
export { normalizeFormat };

export async function rankingsRow(espnPlayer, scoringFormat) {
  if (!espnPlayer) return null;
  const format = normalizeFormat(scoringFormat);
  try {
    const supabase = getSupabase();
    const q = () => supabase.from("nfl_fantasy_rankings").select(COLUMNS)
      .eq("scoring_format", format).order("season", { ascending: false }).limit(1);
    let row = null;
    if (espnPlayer.id) row = (await q().eq("espn_id", String(espnPlayer.id))).data?.[0] || null;
    if (!row && espnPlayer.name) row = (await q().ilike("name", espnPlayer.name)).data?.[0] || null;
    return row;
  } catch (e) {
    console.warn("[nfl-fantasy] rankings lookup failed:", e.message);
    return null;
  }
}

// This season's weekly stat lines, oldest → newest.
export async function seasonGameLog(row) {
  if (!row?.player_id) return [];
  const { data, error } = await getSupabase().from("nfl_fantasy_stats_player")
    .select("week, passing_yards, passing_tds, interceptions, rushing_yards, rushing_tds, receptions, targets, receiving_yards, receiving_tds")
    .eq("player_id", row.player_id).eq("season", row.season).order("week");
  if (error) console.warn("[nfl-fantasy] game log lookup failed:", error.message);
  return data || [];
}

export async function rankingsContextLine(espnPlayer, scoringFormat) {
  const row = await rankingsRow(espnPlayer, scoringFormat);
  return row ? formatRankingLine(row) : null;
}
