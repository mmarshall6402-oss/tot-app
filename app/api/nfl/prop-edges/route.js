// Public: this week's prop lines the model priced (lib/nfl-props/record.js currentEdges),
// biggest model-vs-book gaps first. Shown at the top of the NFL Picks tab. Free on purpose:
// the model has no proven edge yet, so it's a tracked lean, not something to sell.
import { createClient } from "@supabase/supabase-js";
import { currentEdges } from "../../../../lib/nfl-props/record.js";

const getSupabase = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const COLS = "event_id, gsis_id, player_name, team, opponent, commence_time, market, line, over_odds, under_odds, bookmaker, projection, p_over, market_p_over, logged_at";

export async function GET() {
  try {
    const { data, error } = await getSupabase().from("nfl_prop_projection_log").select(COLS)
      .gt("commence_time", new Date().toISOString()).order("logged_at", { ascending: false }).limit(5000);
    if (error) throw error;
    const edges = currentEdges(data);
    return Response.json({ edges, leans: edges.filter((e) => e.lean).length }, { headers: { "Cache-Control": "s-maxage=300, stale-while-revalidate=900" } });
  } catch (e) {
    console.error("[prop-edges]", e);
    return Response.json({ error: "Could not load prop edges" }, { status: 500 });
  }
}
