import { requireAuth, requireFantasyCallAllowance } from "../../../../lib/auth.js";
import { lookupNFLPlayer, formatNFLPlayerContext, findMentionedNFLPlayers } from "../../../../lib/nfl-roster.js";
import { rankingsContextLine, rankingsRow, seasonGameLog, normalizeFormat } from "../../../../lib/nfl-fantasy/lookup.js";
import { playerOutlook, startSitVerdict, tradeVerdict } from "../../../../lib/nfl-fantasy/outlook.js";
import { propLineForPlayer, formatPropLine } from "../../../../lib/nfl-fantasy/prop-line.js";
import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Resolves one player to { text, propLine, name }: text is what Claude reads
// (VORP/projection grounding + a formatted prop line, or an explicit
// "not posted yet" note — never silence, since an absent field reads as
// "nothing to say" and gets filled from the model's priors); propLine is
// the structured market-prop object (or null) that the API response hands
// straight to the client, so the actual digits the user sees always come
// from our own data, never from anything Claude wrote.
async function playerContextAndProp(p, scoring) {
  if (!p) return { text: null, propLine: null, name: null };
  const [rankingLine, propLine] = await Promise.all([
    rankingsContextLine(p, scoring).catch(() => null),
    propLineForPlayer(p).catch(() => null),
  ]);
  const base = rankingLine || formatNFLPlayerContext(p);
  const propText = formatPropLine(propLine) ||
    "Market prop: NOT POSTED — books have not released this line yet for this player.";
  return { text: base ? `${base}\n${propText}` : null, propLine, name: p.name || null };
}

// A player picked from the /api/search-backed typeahead (components/NFLSection.js's
// PlayerSearchInput) arrives as the exact {id, name, team, position} row instead of
// free text — skip the fuzzy roster-name match entirely and go straight to
// grounding, since there's no ambiguity left to resolve.
function isResolvedPlayer(info) {
  return !!(info && typeof info.name === "string" && info.name.trim());
}

// No-AI path for Start/Sit + Trade: resolve → rankings row + game log + prop
// line → deterministic outlook (lib/nfl-fantasy/outlook.js).
async function resolveOutlook(nameField, info, scoring) {
  const p = isResolvedPlayer(info) ? info : await lookupNFLPlayer((nameField || "").split(",")[0].trim()).catch(() => null);
  const name = p?.name || nameField;
  if (!p) return { o: playerOutlook({ name, row: null, games: [], propLine: null }), row: null, propLine: null };
  const [row, propLine] = await Promise.all([rankingsRow(p, scoring), propLineForPlayer(p).catch(() => null)]);
  const games = await seasonGameLog(row).catch(() => []);
  return { o: playerOutlook({ name, row, games, propLine, format: normalizeFormat(scoring) }), row, propLine };
}

const GROUNDING_RULES = `If current roster/injury data is provided in the message, treat it as more reliable than your own training knowledge (rosters and injury designations change constantly) — lead with it when it's decisive. If a line includes VORP/projection/tier numbers, treat those as ground truth over your own training-knowledge point estimates — reserve your own knowledge for qualitative narrative (matchup, scheme fit, recent news) rather than re-deriving a point total.

Never write a specific sportsbook prop number anywhere in your output, even if the data below gives you one — that number is rendered directly from our own data elsewhere in the app, so restating it yourself only risks transcribing it wrong. When comparing to the market, describe the DIRECTION only: whether the market's number reads higher than, lower than, or in line with our own projection. If a player's line says "NOT POSTED," do not mention a market prop for that player at all — not from memory, not an estimate, not a typical range. Books frequently haven't posted player props yet early in the week (most Start/Sit traffic happens Tuesday-Thursday, before lines go up) — that's the default state, not an edge case, so lean on VORP, matchup, and usage data to make the case instead. This overrides your own training knowledge of typical prop lines entirely.`;

const SYSTEM_ASK = `You are a sharp fantasy football analyst. You give direct, confident answers — no hedging, no "it depends on your league."

Format your response for mobile: 2-4 short sentences or bullets, no more.

${GROUNDING_RULES}

Keep responses under 120 words. Be decisive.`;

// Belt-and-suspenders (Layer 3): if NEITHER player in the request has a real
// posted market line, any sentence that pairs a decimal number with a
// prop-ish keyword is definitionally fabricated — the model had no real
// number to draw from. Strip it and log rather than trust prompt compliance
// alone. Left alone whenever at least one real line exists, since at that
// point a false positive (dropping a legitimate VORP/projection number) is
// more likely than a real catch.
const PROP_MENTION_RE = /(\breception|\breceiving|\brushing|\bpassing|\byard|\bprop\b|\bo\/u\b|\bover.under|\bline\b|\bbook\b|\bvegas\b|\bmarket\b)[^.?!]{0,40}?\d+(\.\d+)?|\d+(\.\d+)?[^.?!]{0,40}?(\breception|\breceiving|\brushing|\bpassing|\byard|\bprop\b|\bo\/u\b|\bover.under|\bline\b|\bbook\b|\bvegas\b|\bmarket\b)/i;

function stripInvented(text, tag) {
  if (!text) return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter(s => {
    const bad = PROP_MENTION_RE.test(s);
    if (bad) console.warn(`[nfl-fantasy] stripped invented prop mention (${tag}):`, s);
    return !bad;
  });
  return kept.join(" ").trim();
}

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { mode, playerA, playerB, playerAInfo, playerBInfo, scoring, tradeGiveInfos, tradeGetInfos, question } = body;

  // Start/Sit is the free tier's rate-limited feature (3/week, see
  // lib/auth.js) — Trade, Ask, and the cheat sheet stay unmetered.
  const { error: authError } = mode === "startSit"
    ? await requireFantasyCallAllowance(request)
    : await requireAuth(request);
  if (authError) return authError;

  try {
    if (mode === "startSit") {
      if (!playerA || !playerB) return Response.json({ error: "playerA and playerB required" }, { status: 400 });
      const [a, b] = await Promise.all([resolveOutlook(playerA, playerAInfo, scoring), resolveOutlook(playerB, playerBInfo, scoring)]);
      return Response.json({
        result: {
          ...startSitVerdict(a.o, b.o),
          players: [a, b].map((x) => ({ name: x.o.name, propLine: x.propLine })),
        },
      });
    }

    if (mode === "trade") {
      const giveInfos = Array.isArray(tradeGiveInfos) ? tradeGiveInfos.filter(isResolvedPlayer) : [];
      const getInfos = Array.isArray(tradeGetInfos) ? tradeGetInfos.filter(isResolvedPlayer) : [];
      if (!giveInfos.length || !getInfos.length) return Response.json({ error: "At least one player is required on each side" }, { status: 400 });
      const [give, get] = await Promise.all([giveInfos, getInfos].map((side) => Promise.all(side.map((p) => resolveOutlook(p.name, p, scoring)))));
      return Response.json({
        result: {
          ...tradeVerdict(give, get),
          players: [...give, ...get].map((x) => ({ name: x.o.name, propLine: x.propLine })),
        },
      });
    }

    if (mode === "ask") {
      if (!question) return Response.json({ error: "question required" }, { status: 400 });
      const mentioned = await findMentionedNFLPlayers(question).catch(() => []);
      const bundles = await Promise.all(mentioned.map(p => playerContextAndProp(p, scoring)));
      const context = bundles.map(b => b.text).filter(Boolean).join("\n");
      const anyRealLine = bundles.some(b => b.propLine);
      const userMessage = `Scoring format: ${scoring || "PPR"}\n\n` +
        (context ? `Current roster/injury/projection data for players mentioned below:\n${context}\n\n` : "") +
        question;

      const msg = await anthropic.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 300,
        system: SYSTEM_ASK,
        messages: [{ role: "user", content: userMessage }],
      });
      const text = msg.content[0]?.text || "";
      return Response.json({ result: anyRealLine ? text : stripInvented(text, "ask") });
    }

    return Response.json({ error: "mode must be startSit, trade, or ask" }, { status: 400 });
  } catch (e) {
    console.error("NFL fantasy API error", e);
    return Response.json({ error: "Fantasy service error" }, { status: 500 });
  }
}
