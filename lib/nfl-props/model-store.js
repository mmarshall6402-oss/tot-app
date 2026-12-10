// Server-side glue for the prop model: loads model.json, reads the cron-built inputs from
// Supabase (cached per instance), prices a posted line, and logs it for the track record.
import { readFileSync } from "fs";
import { join } from "path";
import { createClient } from "@supabase/supabase-js";
import { priceProp, matchupFactor } from "./live.js";

const INPUTS_TTL = 10 * 60 * 1000;
let _model, _inputs = { data: null, ts: 0 };
const getSupabase = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

export function loadPropModel() {
  return (_model ??= JSON.parse(readFileSync(join(process.cwd(), "data/nfl-props/model.json"), "utf8")));
}

async function loadInputs() {
  if (_inputs.data && Date.now() - _inputs.ts < INPUTS_TTL) return _inputs.data;
  const { data, error } = await getSupabase().from("nfl_prop_inputs").select("data").order("season", { ascending: false }).limit(1);
  if (error) throw new Error(error.message);
  _inputs = { data: data?.[0]?.data ?? null, ts: Date.now() };
  return _inputs.data;
}

// Returns {projection, pOver, marketPOver} for the propLine, or null when the model has no
// read on this player/market. Never throws: Start/Sit must still answer without it.
export async function priceAndLogPropLine(player, prop, event) {
  try {
    const inputs = await loadInputs(), model = loadPropModel();
    if (!inputs) return null;
    const priced = priceProp({ inputs, model, player, oddsMarket: prop.market, line: prop.line, overOdds: prop.overOdds, underOdds: prop.underOdds, event });
    if (!priced) return null;
    const p = inputs.players[priced.gsisId];
    // A name match on a team that isn't in this game is the wrong player (or a stale team): skip it.
    if (event && p.team !== event.homeTeam && p.team !== event.awayTeam) return null;
    const opponent = event ? (event.homeTeam === p.team ? event.awayTeam : event.homeTeam) : null;
    if (event?.id && opponent) {
      const { error } = await getSupabase().from("nfl_prop_projection_log").upsert({
        season: inputs.season, event_id: event.id, commence_time: event.commenceTime ?? null, gsis_id: priced.gsisId,
        player_name: p.name, team: p.team, opponent, last_week: p.lastWeek, market: priced.market, line: prop.line,
        over_odds: prop.overOdds ?? null, under_odds: prop.underOdds ?? null, bookmaker: prop.bookmaker ?? "",
        projection: priced.projection, p_over: priced.pOver, market_p_over: priced.marketPOver,
      }, { onConflict: "event_id,gsis_id,market,line,bookmaker", ignoreDuplicates: true });
      if (error) console.warn("[nfl-props] log failed:", error.message);
    }
    return { projection: priced.projection, pOver: priced.pOver, marketPOver: priced.marketPOver };
  } catch (e) {
    console.warn("[nfl-props] pricing failed:", e.message);
    return null;
  }
}

// {market, opponent, factor, teamTotal} for this week's game, or null. Never throws.
export async function weeklyMatchup(player, event) {
  try {
    const inputs = await loadInputs();
    return inputs ? matchupFactor({ inputs, model: loadPropModel(), player, event }) : null;
  } catch (e) {
    console.warn("[nfl-props] matchup failed:", e.message);
    return null;
  }
}
