// app/api/cron/nfl-prop-edges/route.js
//
// Prices every posted O/U prop line (receptions, rec/rush/pass yards) for NFL games in the
// next 3 days and logs each one (lib/nfl-props/model-store.js), which feeds both the Picks
// tab's prop edges and the model's graded record. Props come through the shared 3h DB cache,
// so this costs Odds API credits only when the cache is stale: ~5 credits per game per run.
import { timingSafeEqual } from "../../../../lib/auth.js";
import { fetchNFLOdds } from "../../../../lib/nfl-odds.js";
import { fetchNFLEventPlayerProps } from "../../../../lib/nfl-odds-props.js";
import { ODDS_MARKET } from "../../../../lib/nfl-props/project.js";
import { priceAndLogPropLine } from "../../../../lib/nfl-props/model-store.js";

const WINDOW_MS = 3 * 86_400_000;

export async function GET(request) {
  const authHeader = request.headers.get("authorization")?.replace("Bearer ", "");
  if (!timingSafeEqual(authHeader, process.env.CRON_SECRET)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const now = Date.now();
  try {
    const games = (await fetchNFLOdds()).filter((g) => { const t = Date.parse(g.commenceTime); return t > now && t - now < WINDOW_MS; });
    let lines = 0, priced = 0;
    for (const event of games) {
      const props = await fetchNFLEventPlayerProps(event.id).catch((e) => (console.warn("[nfl-prop-edges]", event.id, e.message), {}));
      for (const market of Object.keys(ODDS_MARKET)) {
        for (const row of props[market] ?? []) {
          lines++;
          const prop = { market, line: row.line, overOdds: row.overOdds, underOdds: row.underOdds, bookmaker: row.bookmaker };
          // Props only name the player: try him on each side of the game (findPlayer matches name within team first).
          const m = (await priceAndLogPropLine({ name: row.player, team: event.homeTeam }, prop, event))
            ?? (await priceAndLogPropLine({ name: row.player, team: event.awayTeam }, prop, event));
          if (m) priced++;
        }
      }
    }
    return Response.json({ ok: true, games: games.length, lines, priced, ms: Date.now() - now });
  } catch (e) {
    console.error("[nfl-prop-edges]", e);
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
