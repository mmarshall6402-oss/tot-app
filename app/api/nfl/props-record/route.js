// Public live record of the weekly prop model (lib/nfl-props/record.js), shown on the
// NFL Record tab under the ATS card. Reads only the log; scoring lives in the lib.
import { createClient } from "@supabase/supabase-js";
import { summarizePropLog } from "../../../../lib/nfl-props/record.js";

const getSupabase = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const COLS = "event_id, gsis_id, market, line, over_odds, under_odds, p_over, market_p_over, actual, logged_at, commence_time";
const PAGE = 1000;

export async function GET() {
  try {
    const supabase = getSupabase(), rows = [];
    // PostgREST caps each response at 1000 rows, so page through the log.
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase.from("nfl_prop_projection_log").select(COLS).order("id").range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) break;
    }
    return Response.json(summarizePropLog(rows), { headers: { "Cache-Control": "s-maxage=600, stale-while-revalidate=3600" } });
  } catch (e) {
    console.error("[props-record]", e);
    return Response.json({ error: "Could not load prop record" }, { status: 500 });
  }
}
