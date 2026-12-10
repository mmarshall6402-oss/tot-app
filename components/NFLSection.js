"use client";

// Shared NFL UI — used by both app/page.js and app/app/page.js so future NFL UI
// changes (like the totals-market rendering added here) only need to happen once.
// Previously these were two independently-maintained copies that had already
// drifted (app/page.js had Fantasy/Picks/Record subtabs behind an odds-only teaser;
// app/app/page.js had a single Pro-gated real-picks view with no Fantasy/Record at
// all). This merges them: Fantasy and Record are available everywhere (their APIs
// aren't Pro-gated), and the Picks subtab shows real BET/PASS/TRAP/total cards for
// Pro users or an odds-only teaser + upgrade CTA otherwise.
//
// Host pages must pass their own `S` style-token object (card, cardTop, badge,
// center, spinner, saveBtn, expandBtn, pitchRow, pitchBox, pitchLabel, pitchName,
// pitchVs, expDivider, expSection, sortBtn) rather than this component guessing at
// values that could silently drift from the host's actual theme.

import { useState, useEffect, useRef, Fragment } from "react";
import WinPctRow from "./WinPctRow.js";
import { TeamMatchupLink } from "./TeamModal.js";
import TeamLogo from "./TeamLogo.js";
import { translateReasons } from "../lib/reason-labels.js";
import { shouldBetNow } from "../lib/fair-odds.js";
import { accentButtonStyle, tabButtonStyle, tokens, iconButtonStyle } from "../lib/ui-theme.js";
import { CheckIcon, RefreshIcon } from "./icons.js";
import { nflHeadshotUrl } from "../lib/nfl-roster.js";
import PlayerHeadshot from "./PlayerHeadshot.js";
import { computeRosterNeeds, rankAvailable, countByPosition, buildLineup } from "../lib/nfl-fantasy/draft-assistant.js";
import { computeVerdict } from "../lib/nfl-fantasy/verdict.js";

function pickOddsFor(pick) {
  if (pick.marketType === "spread") return pick.pick === pick.homeTeam ? pick.homeSpreadOdds : pick.awaySpreadOdds;
  if (pick.marketType === "total") return pick.pick === "Over" ? pick.overOdds : pick.underOdds;
  return pick.pick === pick.homeTeam ? pick.homeOdds : pick.awayOdds;
}

const NFL_ORANGE = "#D9754A";

const FANTASY_POSITIONS = ["QB", "RB", "WR", "TE"];

// Typeahead over the real player catalog (/api/search, sport=nfl) — replaces
// a plain free-text field so Start/Sit and Trade always ground on an exact
// roster player instead of the backend fuzzy-matching (or failing to match
// and silently falling back to Claude guessing) whatever the user typed.
// Selecting a suggestion hands the exact {id, name, team, position} object
// back via onSelectPlayer, which app/api/nfl/fantasy/route.js uses directly
// instead of re-resolving the name server-side.
function PlayerSearchInput({ value, onChangeText, onSelectPlayer, placeholder, getAuthHeaders, onEnter, style }) {
  const [results, setResults] = useState([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const boxRef = useRef(null);

  useEffect(() => {
    const q = (value || "").trim();
    // Below the search floor, just let render-time (showDropdown requires
    // length >= 2) hide whatever's left over — no state to reset here.
    if (q.length < 2) return;
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const headers = await getAuthHeaders();
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&sport=nfl`, { headers });
        const data = await res.json();
        if (!cancelled) {
          setResults((data.players || []).filter(p => FANTASY_POSITIONS.includes(p.position)));
          setHighlighted(0);
        }
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [value, getAuthHeaders]);

  useEffect(() => {
    const onDocMouseDown = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, []);

  const select = (p) => {
    onSelectPlayer(p);
    onChangeText(p.name);
    setOpen(false);
  };

  const showDropdown = open && value.trim().length >= 2 && (results.length > 0 || loading);

  return (
    <div ref={boxRef} style={{ position: "relative", flex: 1, minWidth: 0 }}>
      <input
        style={style}
        value={value}
        placeholder={placeholder}
        onChange={e => { onChangeText(e.target.value); onSelectPlayer(null); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={e => {
          if (e.key === "ArrowDown" && results.length) { e.preventDefault(); setHighlighted(h => Math.min(h + 1, results.length - 1)); }
          else if (e.key === "ArrowUp" && results.length) { e.preventDefault(); setHighlighted(h => Math.max(h - 1, 0)); }
          else if (e.key === "Enter") {
            if (open && results[highlighted]) { e.preventDefault(); select(results[highlighted]); }
            else onEnter?.();
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {showDropdown && (
        <div style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, background: "#15171d", border: "1px solid #242832", borderRadius: 10, zIndex: 50, maxHeight: 220, overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.4)" }}>
          {loading && !results.length && <div style={{ padding: "10px 12px", fontSize: 12, color: "#555" }}>Searching…</div>}
          {results.map((p, i) => (
            <div key={p.id} onMouseDown={() => select(p)}
              style={{ padding: "8px 12px", cursor: "pointer", display: "flex", alignItems: "center", gap: 10, background: i === highlighted ? "rgba(217,117,74,0.14)" : "transparent", borderTop: i === 0 ? "none" : "1px solid #1c1f26" }}>
              <PlayerHeadshot src={nflHeadshotUrl(p.id)} name={p.name} size={28} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "#eee" }}>{p.name}</div>
                <div style={{ fontSize: 11, color: "#666" }}>{p.position} · {p.team || "FA"}{p.injuryStatus ? ` · ${p.injuryStatus}` : ""}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Multi-select variant for Trade, where a side of the deal can hold more
// than one player. Reuses the same /api/search typeahead as
// PlayerSearchInput, but selecting a result adds it to a `players` array
// instead of overwriting a single value, and already-picked players are
// filtered out of the dropdown (and rendered as a removable list with
// headshots below the search box) so the same player can't be added twice.
function PlayerMultiSearch({ players, onChange, placeholder, getAuthHeaders, onEnter, style }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const boxRef = useRef(null);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const headers = await getAuthHeaders();
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&sport=nfl`, { headers });
        const data = await res.json();
        if (!cancelled) {
          const picked = new Set(players.map(p => p.id));
          setResults((data.players || []).filter(p => FANTASY_POSITIONS.includes(p.position) && !picked.has(p.id)));
          setHighlighted(0);
        }
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, players, getAuthHeaders]);

  useEffect(() => {
    const onDocMouseDown = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, []);

  const add = (p) => {
    onChange([...players, p]);
    setQuery("");
    setResults([]);
    setOpen(false);
  };
  const remove = (id) => onChange(players.filter(p => p.id !== id));

  const showDropdown = open && query.trim().length >= 2 && (results.length > 0 || loading);

  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      <input
        style={style}
        value={query}
        placeholder={placeholder}
        onChange={e => { setQuery(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={e => {
          if (e.key === "ArrowDown" && results.length) { e.preventDefault(); setHighlighted(h => Math.min(h + 1, results.length - 1)); }
          else if (e.key === "ArrowUp" && results.length) { e.preventDefault(); setHighlighted(h => Math.max(h - 1, 0)); }
          else if (e.key === "Enter") {
            if (open && results[highlighted]) { e.preventDefault(); add(results[highlighted]); }
            else onEnter?.();
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {showDropdown && (
        <div style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, background: "#15171d", border: "1px solid #242832", borderRadius: 10, zIndex: 50, maxHeight: 220, overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.4)" }}>
          {loading && !results.length && <div style={{ padding: "10px 12px", fontSize: 12, color: "#555" }}>Searching…</div>}
          {results.map((p, i) => (
            <div key={p.id} onMouseDown={() => add(p)}
              style={{ padding: "8px 12px", cursor: "pointer", display: "flex", alignItems: "center", gap: 10, background: i === highlighted ? "rgba(217,117,74,0.14)" : "transparent", borderTop: i === 0 ? "none" : "1px solid #1c1f26" }}>
              <PlayerHeadshot src={nflHeadshotUrl(p.id)} name={p.name} size={28} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "#eee" }}>{p.name}</div>
                <div style={{ fontSize: 11, color: "#666" }}>{p.position} · {p.team || "FA"}{p.injuryStatus ? ` · ${p.injuryStatus}` : ""}</div>
              </div>
            </div>
          ))}
        </div>
      )}
      {!!players.length && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
          {players.map(p => (
            <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, background: "#15171d", border: "1px solid #242832", borderRadius: 10, padding: "6px 8px 6px 6px" }}>
              <PlayerHeadshot src={nflHeadshotUrl(p.id)} name={p.name} size={32} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "#eee" }}>{p.name}</div>
                <div style={{ fontSize: 11, color: "#666" }}>{p.position} · {p.team || "FA"}</div>
              </div>
              <button onClick={() => remove(p.id)} aria-label={`Remove ${p.name}`}
                style={{ background: "transparent", border: "none", color: "#666", fontSize: 16, lineHeight: 1, cursor: "pointer", padding: "4px 8px", flexShrink: 0 }}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const fmtOdds = (o) => o == null ? "—" : (o > 0 ? `+${o}` : `${o}`);
function fmtGameTime(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function fmtDateLabel(dateStr) {
  if (!dateStr) return "";
  const d = new Date(`${dateStr}T12:00:00`);
  return d.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
}
const TIER = {
  High:   { color: "#2FBF71", bg: "rgba(47,191,113,0.08)", label: "Value Pick" },
  Medium: { color: "#D6B23D", bg: "rgba(214,178,61,0.08)",  label: "Solid Pick" },
  Low:    { color: "#888",    bg: "rgba(136,136,136,0.08)", label: "Lean" },
};

// Maps computed draft-cheat-sheet tiers (1, 2, 3…) onto the same three-color
// language already used for betting-pick tiers, so the fantasy feature reads
// as the same visual system rather than introducing a new one.
function draftTierStyle(tier) {
  if (tier <= 2) return TIER.High;
  if (tier <= 4) return TIER.Medium;
  return TIER.Low;
}
// Value-delta badge: adp_rank - rank_overall (see lib/nfl-fantasy/adp.js).
// Positive means the model likes the player more than the market drafts
// them (a value pick still around past where the model says they belong);
// negative means the market drafts them earlier than the model would (a
// reach). Only shown past a threshold — every player has *some* delta, and
// flagging all of them would bury the ones that actually matter for a
// draft-day decision.
const VALUE_DELTA_THRESHOLD = 8;

function ValueDeltaBadge({ delta, compact }) {
  if (delta == null || Math.abs(delta) < VALUE_DELTA_THRESHOLD) return null;
  const isValue = delta > 0;
  const color = isValue ? "#2FBF71" : "#D9645C";
  const bg = isValue ? "rgba(47,191,113,0.08)" : "rgba(217,100,92,0.08)";
  const border = isValue ? "rgba(47,191,113,0.3)" : "rgba(217,100,92,0.3)";
  const text = `${isValue ? "▲" : "▼"}${Math.abs(delta)}${compact ? "" : " vs ADP"}`;
  return (
    <span style={{ fontSize: compact ? 9 : 9.5, fontWeight: 800, padding: compact ? "1px 5px" : "2px 7px", borderRadius: 999, background: bg, color, border: `1px solid ${border}`, whiteSpace: "nowrap" }}>
      {text}
    </span>
  );
}

// Expected-vs-actual regression badge (see lib/nfl-fantasy/regression.js):
// actual_ppg - projected_ppg, season to date. Outperforming their preseason
// projection reads as "hot" (green, but a sell-high/regression-risk signal
// as much as a good one) — underperforming reads as "cold" (red, often the
// buy-low case). Same noise-threshold posture as ValueDeltaBadge above.
const REGRESSION_THRESHOLD = 3;

function RegressionBadge({ delta, gamesPlayed }) {
  if (delta == null || gamesPlayed == null || Math.abs(delta) < REGRESSION_THRESHOLD) return null;
  const isHot = delta > 0;
  const color = isHot ? "#2FBF71" : "#D9645C";
  const bg = isHot ? "rgba(47,191,113,0.08)" : "rgba(217,100,92,0.08)";
  const border = isHot ? "rgba(47,191,113,0.3)" : "rgba(217,100,92,0.3)";
  return (
    <span
      title={`${isHot ? "Outperforming" : "Underperforming"} preseason projection by ${Math.abs(delta).toFixed(1)} PPG over ${gamesPlayed} games`}
      style={{ fontSize: 9.5, fontWeight: 800, padding: "2px 7px", borderRadius: 999, background: bg, color, border: `1px solid ${border}`, whiteSpace: "nowrap" }}
    >
      {isHot ? "🔥" : "🥶"} {isHot ? "+" : ""}{delta.toFixed(1)} PPG vs proj
    </span>
  );
}

function scoringToFormat(scoring) {
  if (scoring === "Half-PPR") return "half_ppr";
  if (scoring === "Standard") return "standard";
  return "ppr";
}

// Accepts either a raw Sleeper draft id or a pasted draft URL
// (sleeper.com/draft/nfl/<id> or sleeper.app/draft/<id>) — Sleeper draft
// ids are long numeric strings, so grabbing the longest digit run out of
// whatever the user pasted works for both without needing real URL parsing.
function parseSleeperDraftId(input) {
  const trimmed = (input || "").trim();
  const digitRuns = trimmed.match(/\d{6,}/g);
  if (!digitRuns) return trimmed;
  return digitRuns.reduce((longest, run) => (run.length > longest.length ? run : longest), "");
}

// Live pick countdown — the same clock Sleeper's own draft room shows,
// ticking down from app/api/nfl/fantasy/draft's server-computed
// pickDeadline. Deliberately its own 1s interval independent of the poll
// cycle below: the poll's job is to catch new picks and resync the
// deadline, not to redraw a countdown only every couple of seconds in
// visible jumps. deadline is a plain ms epoch on the server's clock, not
// the viewer's, so this stays correct even if the viewer's system clock is
// off — it just isn't literally millisecond-exact against Sleeper's own
// timer between polls.
function DraftClock({ deadline }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [deadline]);
  if (!deadline) return null;

  const secondsLeft = Math.max(0, Math.round((deadline - now) / 1000));
  const mm = Math.floor(secondsLeft / 60);
  const ss = String(secondsLeft % 60).padStart(2, "0");
  const urgent = secondsLeft <= 10;
  const soon = secondsLeft <= 30;
  const color = urgent ? "#D9645C" : soon ? "#D6B23D" : "#eee";

  return (
    <div style={{ fontFamily: tokens.font.mono, fontSize: 26, fontWeight: 800, color, letterSpacing: 1 }}>
      {mm}:{ss}
    </div>
  );
}

// Programmatic two-tone chime for the on-the-clock alert — no bundled audio
// asset to manage, just loud enough over a TV/room noise to notice without
// being obnoxious. Safe to call even if the browser blocks autoplay-ish
// audio contexts (wrapped, silently no-ops).
function playOnClockChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [523.25, 659.25].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.15, now + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.18 + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.18);
      osc.stop(now + i * 0.18 + 0.4);
    });
  } catch {}
}

// Cheat Sheet "signal" filter — narrows the list to players carrying a
// specific ceilingVorp-adjustment badge (see lib/nfl-fantasy/*-adjustment.js)
// instead of scrolling the full board looking for them.
const SIGNAL_FILTERS = [
  { id: "ALL", label: "All", test: () => true },
  { id: "TRENDING", label: "Trending", test: (p) => p.trending_add_count > 0 },
  { id: "INJURY", label: "Injury Risk", test: (p) => !!p.injury_status },
  { id: "VALUE", label: "ADP Value", test: (p) => Math.abs(p.value_delta ?? 0) >= VALUE_DELTA_THRESHOLD },
  { id: "REGRESSION", label: "Regression", test: (p) => Math.abs(p.regression_delta ?? 0) >= REGRESSION_THRESHOLD && p.games_played_actual != null },
  { id: "CHANGE", label: "Usage Change", test: (p) => !!p.change_note },
  { id: "PERSONNEL", label: "Personnel", test: (p) => !!p.personnel_note },
  { id: "PACE", label: "Pace", test: (p) => !!p.pace_note },
  { id: "PLAYCALLER", label: "Playcaller", test: (p) => !!p.playcaller_note },
  { id: "BUY", label: "Buy Signal", test: (p) => computeVerdict(p).verdict === "BUY" },
  { id: "FADE", label: "Fade Risk", test: (p) => computeVerdict(p).verdict === "FADE" },
];

// ── Cheat Sheet "draft board" ────────────────────────────────────────────
// Two layouts sharing the same tier language as draftTierStyle above:
//   ALL positions -> a real draft-board grid, tiers as horizontal bands,
//   QB/RB/WR/TE as columns (scrolls horizontally on phones, same tradeoff a
//   printed cheat sheet has).
//   One position selected -> a single tier-sectioned column, grouped by
//   tier_position (see sql/024_nfl_fantasy_position_tier.sql) rather than
//   the cross-position `tier`, which leaves sparse, non-contiguous gaps
//   once every other position has been filtered out.
const BOARD_POSITIONS = ["QB", "RB", "WR", "TE"];

function BoardChip({ p }) {
  return (
    <div style={{ background: "#12141a", border: "1px solid #242832", borderRadius: 8, padding: "6px 8px" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 5 }}>
        <span style={{ fontSize: 9, color: "#3d424f", fontFamily: tokens.font.mono, flexShrink: 0 }}>{p.rank_overall}</span>
        <span style={{ fontSize: 11.5, fontWeight: 700, color: "#eee", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
      </div>
      <div style={{ fontSize: 9.5, color: "#666", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {p.team || "FA"}{p.injury_status ? ` · ${p.injury_status}` : ""}
      </div>
      {p.value_delta != null && Math.abs(p.value_delta) >= VALUE_DELTA_THRESHOLD && (
        <div style={{ marginTop: 3 }}>
          <ValueDeltaBadge delta={p.value_delta} compact />
        </div>
      )}
    </div>
  );
}

function DraftBoardGrid({ players }) {
  const grid = new Map();
  for (const p of players) {
    const t = p.tier ?? 0;
    if (!grid.has(t)) grid.set(t, { QB: [], RB: [], WR: [], TE: [] });
    const bucket = grid.get(t);
    if (bucket[p.position]) bucket[p.position].push(p);
  }
  const tiers = [...grid.entries()].sort((a, b) => a[0] - b[0]);

  return (
    // Below ~624px (BOARD_POSITIONS.length * 156) this scrolls horizontally
    // instead of squeezing columns — same tradeoff a printed cheat sheet
    // has, per the design note above. On a phone that's every viewport, and
    // with nothing marking the grid as scrollable it just read as content
    // cut off mid-card at the right edge. The edge-fade overlay is a
    // no-op sibling when the grid isn't actually overflowing (desktop) —
    // it just dims the last few px of whatever's already fully in view —
    // so it's safe to render unconditionally rather than needing a JS
    // overflow check.
    <div style={{ position: "relative" }}>
      <div style={{ overflowX: "auto", paddingBottom: 4 }}>
        <div style={{ display: "grid", gridTemplateColumns: `repeat(${BOARD_POSITIONS.length}, minmax(150px, 1fr))`, gap: 6, minWidth: BOARD_POSITIONS.length * 156 }}>
          {BOARD_POSITIONS.map(pos => (
            <div key={pos} style={{ fontSize: 11, fontWeight: 700, color: NFL_ORANGE, letterSpacing: 1, textAlign: "center", padding: "4px 0" }}>
              {pos}
            </div>
          ))}
          {tiers.map(([tierNum, byPos]) => {
            const t = draftTierStyle(tierNum);
            return (
              <Fragment key={tierNum}>
                <div style={{ gridColumn: "1 / -1", fontSize: 10, fontWeight: 700, letterSpacing: 1.5, color: t.color, background: t.bg, border: `1px solid ${t.color}33`, borderRadius: 6, padding: "4px 10px", marginTop: 6 }}>
                  TIER {tierNum}
                </div>
                {BOARD_POSITIONS.map(pos => (
                  <div key={pos} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {byPos[pos].length
                      ? byPos[pos].map(p => <BoardChip key={p.player_id} p={p} />)
                      : <div style={{ fontSize: 10, color: "#2b2f3a", textAlign: "center", padding: "8px 0" }}>—</div>}
                  </div>
                ))}
              </Fragment>
            );
          })}
        </div>
      </div>
      <div style={{ position: "absolute", top: 0, right: 0, bottom: 4, width: 28, background: `linear-gradient(90deg, transparent, ${tokens.color.bg})`, pointerEvents: "none" }} />
    </div>
  );
}

// Headline call on top of the other badges — see lib/nfl-fantasy/verdict.js
// for the scoring. Shown first in the stack since it's the synthesis of
// everything below it, not another individual signal.
const VERDICT_STYLE = {
  BUY:  { color: "#2FBF71", bg: "rgba(47,191,113,0.1)",  border: "rgba(47,191,113,0.35)" },
  HOLD: { color: "#9098A6", bg: "rgba(144,152,166,0.08)", border: "rgba(144,152,166,0.3)" },
  FADE: { color: "#D9645C", bg: "rgba(217,100,92,0.1)",  border: "rgba(217,100,92,0.35)" },
};

function VerdictBadge({ p }) {
  const { verdict, reasons } = computeVerdict(p);
  // No badge at all rather than a HOLD pill that isn't really saying
  // anything — most of the pool carries zero live signal before ADP data
  // is populated and before the season has 3 games in the books (see
  // computeVerdict's hasSignal comment). A wall of identical HOLD badges
  // reads as broken; no badge reads as "nothing to grade yet," which is
  // the true state.
  if (verdict === "NO_SIGNAL") return null;
  const s = VERDICT_STYLE[verdict];
  return (
    <span
      title={reasons.length ? reasons.join(" ") : "Balanced signals — no strong value or risk edge either way."}
      style={{ fontSize: 9.5, fontWeight: 800, padding: "2px 8px", borderRadius: 999, background: s.bg, color: s.color, border: `1px solid ${s.border}`, letterSpacing: 0.4, whiteSpace: "nowrap" }}
    >
      {verdict}
    </span>
  );
}

// Full signal-badge stack — value/regression deltas plus the free-text
// notes (change/personnel/pace/playcaller) and injury/trending flags that
// nfl_fantasy_rankings carries per player. Shared by DraftBoardRow (Cheat
// Sheet) and DraftAssistantRow (Draft tab) so on-the-clock decisions carry
// the same signals as the pre-draft board instead of a stripped-down view.
function SignalBadges({ p }) {
  return (
    <>
      <VerdictBadge p={p} />
      <ValueDeltaBadge delta={p.value_delta} />
      <RegressionBadge delta={p.regression_delta} gamesPlayed={p.games_played_actual} />
      {p.change_note && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(61,191,214,0.08)", color: "#3DBFD6", border: "1px solid rgba(61,191,214,0.25)" }}>
          {p.change_note}
        </span>
      )}
      {p.injury_status && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(217,100,92,0.1)", color: "#D9645C", border: "1px solid rgba(217,100,92,0.3)" }}>
          {p.injury_status}
        </span>
      )}
      {p.trending_add_count > 0 && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(47,191,113,0.08)", color: "#2FBF71", border: "1px solid rgba(47,191,113,0.25)" }}>
          {p.trending_add_count} adds/24h
        </span>
      )}
      {p.personnel_note && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(120,140,255,0.08)", color: "#7C8CFF", border: "1px solid rgba(120,140,255,0.25)" }}>
          {p.personnel_note}
        </span>
      )}
      {p.pace_note && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(240,180,60,0.08)", color: "#F0B43C", border: "1px solid rgba(240,180,60,0.25)" }}>
          {p.pace_note}
        </span>
      )}
      {p.playcaller_note && (
        <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: "rgba(200,120,220,0.08)", color: "#C878DC", border: "1px solid rgba(200,120,220,0.25)" }}>
          {p.playcaller_note}
        </span>
      )}
    </>
  );
}

function DraftBoardRow({ p }) {
  return (
    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{ fontFamily: tokens.font.mono, fontSize: 15, fontWeight: 700, color: "#3d424f", width: 24, textAlign: "center", flexShrink: 0 }}>{p.rank_overall}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, fontSize: 13.5 }}>{p.name}</span>
          <span style={{ fontSize: 11, color: "#666" }}>{p.position} · {p.team || "FA"}</span>
        </div>
        <div style={{ display: "flex", gap: 10, marginTop: 3, fontSize: 10.5, color: "#888", fontFamily: tokens.font.mono, flexWrap: "wrap" }}>
          <span>Proj {p.projected_points?.toFixed(1)}</span>
          <span>Ceil {p.ceiling_points?.toFixed(1)} / Floor {p.floor_points?.toFixed(1)}</span>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 3, alignItems: "flex-end", flexShrink: 0 }}>
        <SignalBadges p={p} />
      </div>
    </div>
  );
}

// Draft Assistant's available-players row — like DraftBoardRow but ordered
// by recommendScore (rank + roster-need weighting,
// lib/nfl-fantasy/draft-assistant.js) rather than raw rank_overall, with a
// tier-cliff flag and (manual-tracking mode only — Sleeper-synced mode has
// no "mark drafted" action of its own, the poll does that) buttons to log a
// pick. Already-drafted players never reach this row: rankAvailable()
// filters them out before this renders, so there's no drafted/available
// toggle state to juggle here — see DraftHistoryList below for undoing one.
function DraftAssistantRow({ p, mode, onMine, onTaken }) {
  return (
    <div style={{ background: "#15171d", border: `1px solid ${p.lastInTier ? "#D6B23D66" : "#242832"}`, borderRadius: 12, padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{ fontFamily: tokens.font.mono, fontSize: 15, fontWeight: 700, color: "#3d424f", width: 24, textAlign: "center", flexShrink: 0 }}>{p.rank_overall}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, fontSize: 13.5 }}>{p.name}</span>
          <span style={{ fontSize: 11, color: "#666" }}>{p.position} · {p.team || "FA"}</span>
          {p.lastInTier && (
            <span style={{ fontSize: 9, fontWeight: 800, letterSpacing: 0.5, padding: "2px 6px", borderRadius: 999, background: "rgba(214,178,61,0.12)", color: "#D6B23D", border: "1px solid rgba(214,178,61,0.4)" }}>
              LAST IN TIER
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 10, marginTop: 3, fontSize: 10.5, color: "#888", fontFamily: tokens.font.mono, flexWrap: "wrap" }}>
          <span>Proj {p.projected_points?.toFixed(1)}</span>
          <span>Ceil {p.ceiling_points?.toFixed(1)} / Floor {p.floor_points?.toFixed(1)}</span>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 3, alignItems: "flex-end", flexShrink: 0 }}>
        <SignalBadges p={p} />
        {mode === "manual" && (
          <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
            <button onClick={onMine} style={{ background: NFL_ORANGE, border: "none", borderRadius: 8, color: "#0b0c10", fontSize: 10.5, fontWeight: 700, padding: "6px 10px", cursor: "pointer" }}>Mine</button>
            <button onClick={onTaken} style={{ background: "#12141a", border: "1px solid #333", borderRadius: 8, color: "#888", fontSize: 10.5, padding: "6px 10px", cursor: "pointer" }}>Taken</button>
          </div>
        )}
      </div>
    </div>
  );
}

// Reverse-chronological pick log — Sets/arrays built by insertion order
// (manual mode) or Sleeper's own oldest-first picks array (sync mode) both
// already carry pick order, so this just reverses and slices rather than
// needing its own separate timestamp tracking. Doubles as the only way to
// undo a misclick in manual mode, since drafted players no longer appear in
// the main available board.
function DraftHistoryList({ drafted, mode, onUndo }) {
  if (!drafted.length) {
    return <div style={{ fontSize: 12, color: "#555", textAlign: "center", padding: "14px 0" }}>No picks logged yet.</div>;
  }
  const recent = [...drafted].reverse().slice(0, 12);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {recent.map((p) => (
        <div key={p.player_id} style={{ display: "flex", alignItems: "center", gap: 8, background: "#12141a", border: "1px solid #242832", borderRadius: 8, padding: "6px 10px" }}>
          <span style={{ fontSize: 9, fontFamily: tokens.font.mono, color: "#3d424f", width: 20, flexShrink: 0 }}>{p.rank_overall ?? "—"}</span>
          <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600, color: "#ddd", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
          <span style={{ fontSize: 10, color: "#666", flexShrink: 0 }}>{p.position}</span>
          <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 6px", borderRadius: 999, flexShrink: 0, background: p.isMine ? "rgba(47,191,113,0.1)" : "rgba(136,136,136,0.08)", color: p.isMine ? "#2FBF71" : "#888" }}>
            {p.isMine ? "Mine" : "Taken"}
          </span>
          {mode === "manual" && (
            <button onClick={() => onUndo(p.player_id)} style={{ background: "none", border: "1px solid #333", borderRadius: 6, color: "#888", fontSize: 9.5, padding: "3px 7px", cursor: "pointer", flexShrink: 0 }}>Undo</button>
          )}
        </div>
      ))}
    </div>
  );
}

// "My Drafts" — the account-scoped save/load layer on top of the
// localStorage snapshot, so a team survives a browser switch and more than
// one draft (e.g. two leagues) can be tracked at once. Save/Save New always
// show (there's always *something* on screen to snapshot, even zero picks
// logged) — Load/Share/Delete only apply to rows that already exist.
function SavedTeamsPanel({ teams, loading, activeTeamId, busyId, onSave, onSaveAsNew, onLoad, onDelete, onShare }) {
  return (
    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1 }}>MY DRAFTS</div>
        <div style={{ display: "flex", gap: 6 }}>
          {activeTeamId && (
            <button onClick={onSaveAsNew} disabled={busyId === "new"}
              style={{ background: "none", border: "1px solid #333", borderRadius: 8, color: "#888", fontSize: 10.5, padding: "6px 10px", cursor: busyId === "new" ? "default" : "pointer" }}>
              Save As New
            </button>
          )}
          <button onClick={onSave} disabled={busyId === (activeTeamId || "new")}
            style={{ background: NFL_ORANGE, border: "none", borderRadius: 8, color: "#0b0c10", fontSize: 10.5, fontWeight: 700, padding: "6px 10px", cursor: busyId === (activeTeamId || "new") ? "default" : "pointer" }}>
            {busyId === (activeTeamId || "new") ? "Saving…" : activeTeamId ? "Update Save" : "Save Team"}
          </button>
        </div>
      </div>

      {loading && teams == null && <div style={{ fontSize: 12, color: "#555" }}>Loading saved drafts…</div>}
      {!loading && teams?.length === 0 && (
        <div style={{ fontSize: 12, color: "#555" }}>No saved drafts yet — Save Team keeps this draft in your account so it follows you to any device.</div>
      )}
      {teams?.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {teams.map((t) => {
            const active = t.id === activeTeamId;
            const busy = busyId === t.id;
            return (
              <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 8, background: "#12141a", border: `1px solid ${active ? NFL_ORANGE : "#242832"}`, borderRadius: 8, padding: "8px 10px" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#ddd", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</div>
                  <div style={{ fontSize: 10, color: "#666", marginTop: 1 }}>{t.playerCount} player{t.playerCount === 1 ? "" : "s"} · {t.scoring_format?.toUpperCase().replace("_", " ")}</div>
                </div>
                {!active && (
                  <button onClick={() => onLoad(t.id)} disabled={busy} style={{ background: "none", border: "1px solid #333", borderRadius: 6, color: "#888", fontSize: 10, padding: "5px 8px", cursor: busy ? "default" : "pointer", flexShrink: 0 }}>
                    {busy ? "…" : "Load"}
                  </button>
                )}
                <button onClick={() => onShare(t.id)} disabled={busy} style={{ background: "none", border: "1px solid #333", borderRadius: 6, color: "#888", fontSize: 10, padding: "5px 8px", cursor: busy ? "default" : "pointer", flexShrink: 0 }}>
                  Share
                </button>
                <button onClick={() => onDelete(t.id)} disabled={busy} style={{ background: "none", border: "1px solid #333", borderRadius: 6, color: "#D9645C", fontSize: 10, padding: "5px 8px", cursor: busy ? "default" : "pointer", flexShrink: 0 }}>
                  Delete
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Position accent — same swatch family as the personnel/pace/playcaller
// note pills on DraftBoardRow, just remapped to QB/RB/WR/TE so the injury
// report reads at a glance instead of as a wall of identical rows.
const POSITION_ACCENT = {
  QB: "#7C8CFF",
  RB: "#2FBF71",
  WR: "#D9754A",
  TE: "#C878DC",
};

// Full team lineup card for the Draft Assistant — starters in slot order
// (buildLineup, lib/nfl-fantasy/draft-assistant.js) followed by bench,
// so "my team" reads like an actual roster instead of a pick log.
function MyTeamLineup({ starters, bench }) {
  const row = (label, position, player, key) => (
    <div key={key} style={{ display: "flex", alignItems: "center", gap: 10, background: "#12141a", border: "1px solid #242832", borderRadius: 8, padding: "8px 10px" }}>
      <div style={{ width: 42, flexShrink: 0, fontSize: 10.5, fontWeight: 800, color: POSITION_ACCENT[position] || "#888" }}>{label}</div>
      {player ? (
        <>
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: "#ddd", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{player.name}</div>
          <div style={{ fontSize: 10.5, color: "#666", flexShrink: 0 }}>{player.team || "FA"}</div>
        </>
      ) : (
        <div style={{ flex: 1, fontSize: 12, color: "#3d424f", fontStyle: "italic" }}>Empty</div>
      )}
    </div>
  );
  return (
    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 12 }}>
      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>MY TEAM LINEUP</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {starters.map(({ slot, position, player }) => row(slot, position, player, slot))}
      </div>
      {bench.length > 0 && (
        <>
          <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, margin: "14px 0 8px" }}>BENCH</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {bench.map(p => row(p.position, p.position, p, p.player_id))}
          </div>
        </>
      )}
    </div>
  );
}

// injury_status free text varies by source (ESPN vs Sleeper) — bucket it
// into the handful of designations that actually matter for a start/sit
// call, worst-case first, so the report reads as a triage list rather than
// an alphabetical dump.
// Doubtful previously reused NFL_ORANGE (#D9754A) — the app's own brand
// accent color, already meaning "active tab / selected / primary CTA"
// everywhere else on screen — which made it read as ordinary UI chrome
// rather than an injury-severity signal, and put it close enough to Out's
// red that the two were hard to tell apart at the a-glance triage read this
// list is designed for. #E0A23F sits clearly apart from both Out and
// Questionable (and from the unrelated pace_note gold, #F0B43C, elsewhere
// on this tab) while still reading as "between red and yellow."
const INJURY_SEVERITY = [
  { key: "out",         label: "OUT / IR",     color: "#D9645C", test: s => /\b(out|ir|pup|nfi|susp)\b/i.test(s) },
  { key: "doubtful",    label: "DOUBTFUL",     color: "#E0A23F", test: s => /doubtful/i.test(s) },
  { key: "questionable", label: "QUESTIONABLE", color: "#D6B23D", test: s => /questionable/i.test(s) },
];
function injurySeverity(status) {
  return INJURY_SEVERITY.find(s => s.test(status || "")) || { key: "other", label: "OTHER", color: "#888" };
}

function groupInjuryReport(list) {
  const groups = new Map();
  for (const p of list) {
    const sev = injurySeverity(p.injury_status);
    if (!groups.has(sev.key)) groups.set(sev.key, { sev, players: [] });
    groups.get(sev.key).players.push(p);
  }
  const order = [...INJURY_SEVERITY.map(s => s.key), "other"];
  return order.map(key => groups.get(key)).filter(Boolean);
}

function InjuryReportRow({ p }) {
  const posColor = POSITION_ACCENT[p.position] || "#888";
  const sev = injurySeverity(p.injury_status);
  return (
    <div style={{ background: "#15171d", border: "1px solid #242832", borderLeft: `3px solid ${posColor}`, borderRadius: 12, padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{
        width: 34, height: 34, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
        background: `${posColor}1a`, border: `1px solid ${posColor}55`, color: posColor, fontSize: 11, fontWeight: 800, fontFamily: tokens.font.mono,
      }}>
        {p.position}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, fontSize: 13.5 }}>{p.name}</span>
          <span style={{ fontSize: 11, color: "#666" }}>{p.team || "FA"}</span>
        </div>
        {p.injury_risk && (
          <div style={{ fontSize: 10.5, color: "#888", marginTop: 3 }}>Durability risk: {p.injury_risk}</div>
        )}
      </div>
      <span style={{ fontSize: 9.5, fontWeight: 700, padding: "2px 7px", borderRadius: 999, background: `${sev.color}1a`, color: sev.color, border: `1px solid ${sev.color}55`, flexShrink: 0, whiteSpace: "nowrap" }}>
        {p.injury_status}
      </span>
    </div>
  );
}

// "3h ago" / "2d ago" reads as a live wire feed; a full timestamp doesn't.
// Falls back to the absolute date once an article ages out of same-week
// relevance, matching fmtGameTime's format elsewhere in this file.
function timeAgo(iso) {
  if (!iso) return "";
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function NewsImage({ src, alt, style }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- hotlinked ESPN CDN asset, same posture as TeamLogo/PlayerHeadshot's unoptimized next/image usage but sized dynamically by its flex/absolute parent rather than fixed w/h.
    <img src={src} alt={alt || ""} onError={() => setBroken(true)} style={style} />
  );
}

// First headline renders as a full-bleed hero (background photo, gradient
// scrim, headline overlaid) so the tab opens on something with visual
// weight; the rest fall through to the compact thumbnail-row treatment.
function NewsHeroCard({ article }) {
  const inner = (
    <div style={{ position: "relative", borderRadius: 16, overflow: "hidden", border: `1px solid ${tokens.color.border}`, height: 200, background: "linear-gradient(135deg, #1a1d24, #12141a)" }}>
      <NewsImage src={article.image} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }} />
      <div style={{ position: "absolute", inset: 0, background: "linear-gradient(180deg, rgba(11,12,16,0.05) 35%, rgba(11,12,16,0.95) 100%)" }} />
      <div style={{ position: "absolute", left: 16, right: 16, bottom: 14 }}>
        <span style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 1.2, padding: "3px 8px", borderRadius: 999, background: NFL_ORANGE, color: "#0b0c10" }}>
          TOP STORY
        </span>
        <div style={{ fontWeight: 800, fontSize: 17, lineHeight: 1.35, color: "#fff", marginTop: 8, textShadow: "0 1px 4px rgba(0,0,0,0.5)" }}>
          {article.headline}
        </div>
        {article.published && (
          <div style={{ fontSize: 11, color: "#bbb", marginTop: 6, fontFamily: tokens.font.mono }}>{timeAgo(article.published)}</div>
        )}
      </div>
    </div>
  );
  if (!article.link) return inner;
  return (
    <a href={article.link} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none", color: "inherit", display: "block" }}>
      {inner}
    </a>
  );
}

function NewsHeadlineCard({ article }) {
  const body = (
    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 10, display: "flex", gap: 12, alignItems: "flex-start" }}>
      {article.image ? (
        <div style={{ width: 72, height: 72, borderRadius: 9, overflow: "hidden", flexShrink: 0, background: "#0f1116" }}>
          <NewsImage src={article.image} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
        </div>
      ) : (
        <div style={{ width: 72, height: 72, borderRadius: 9, flexShrink: 0, background: "#0f1116", border: "1px solid #242832", display: "flex", alignItems: "center", justifyContent: "center", color: "#333", fontSize: 20 }}>
          🏈
        </div>
      )}
      <div style={{ flex: 1, minWidth: 0, paddingTop: 1 }}>
        <div style={{ fontWeight: 700, fontSize: 13.5, lineHeight: 1.4 }}>{article.headline}</div>
        {article.description && (
          <div style={{ fontSize: 12, color: "#888", marginTop: 4, lineHeight: 1.5, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
            {article.description}
          </div>
        )}
        {article.published && (
          <div style={{ fontSize: 10.5, color: "#555", marginTop: 6, fontFamily: tokens.font.mono }}>{timeAgo(article.published)}</div>
        )}
      </div>
    </div>
  );
  if (!article.link) return body;
  return (
    <a href={article.link} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none", color: "inherit", display: "block" }}>
      {body}
    </a>
  );
}

function DraftBoardColumn({ players }) {
  const byTier = new Map();
  for (const p of players) {
    const t = p.tier_position ?? p.tier ?? 0;
    if (!byTier.has(t)) byTier.set(t, []);
    byTier.get(t).push(p);
  }
  const tiers = [...byTier.entries()].sort((a, b) => a[0] - b[0]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {tiers.map(([tierNum, list]) => {
        const t = draftTierStyle(tierNum);
        return (
          <div key={tierNum}>
            <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1.5, color: t.color, background: t.bg, border: `1px solid ${t.color}33`, borderRadius: 6, padding: "5px 10px", marginBottom: 6 }}>
              TIER {tierNum}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {list.map(p => <DraftBoardRow key={p.player_id} p={p} />)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Compact browsable team grid — shared by the Depth Chart and Schedule
// fantasy tools, both single-team views that need the same "pick a team"
// entry point. Fetches the team list once and caches it in module scope
// since it doesn't vary by user/session.
let _nflTeamListCache = null;
function TeamPicker({ getAuthHeaders, onSelect, accent }) {
  const [teams, setTeams] = useState(_nflTeamListCache);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (_nflTeamListCache) return;
    (async () => {
      try {
        const headers = await getAuthHeaders();
        const res = await fetch("/api/teams?sport=nfl", { headers });
        const data = await res.json();
        _nflTeamListCache = data.teams || [];
        setTeams(_nflTeamListCache);
      } catch { setTeams([]); }
    })();
  }, [getAuthHeaders]);

  const q = query.trim().toLowerCase();
  const filtered = (teams || []).filter(t => !q || t.name.toLowerCase().includes(q));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <input
        value={query} onChange={e => setQuery(e.target.value)}
        placeholder="Search teams…"
        style={{ background: "#12141a", border: "1px solid #2b2f3a", borderRadius: 10, padding: "10px 14px", color: "#fff", fontSize: 13, outline: "none" }}
      />
      {teams === null ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
          <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: accent, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
          Loading teams…
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 8 }}>
          {filtered.map(t => (
            <button key={t.name} onClick={() => onSelect(t.name)}
              style={{ display: "flex", alignItems: "center", gap: 8, background: "#15171d", border: "1px solid #242832", borderRadius: 10, padding: "8px 10px", cursor: "pointer", textAlign: "left" }}>
              <TeamLogo team={t.name} sport="nfl" size={22} />
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "#eee", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</span>
            </button>
          ))}
          {filtered.length === 0 && <div style={{ fontSize: 12, color: "#555", gridColumn: "1/-1", textAlign: "center", padding: 20 }}>No teams match.</div>}
        </div>
      )}
    </div>
  );
}

function TeamSwitchBar({ team, accent, onChange }) {
  return (
    <button onClick={onChange} style={{ display: "flex", alignItems: "center", gap: 8, background: "#15171d", border: `1px solid ${accent}`, borderRadius: 10, padding: "8px 12px", cursor: "pointer", width: "100%" }}>
      <TeamLogo team={team} sport="nfl" size={22} />
      <span style={{ fontSize: 13, fontWeight: 700, color: "#fff", flex: 1, textAlign: "left" }}>{team}</span>
      <span style={{ fontSize: 11, color: accent }}>Change ▾</span>
    </button>
  );
}

// ── Depth Chart formation field ──────────────────────────────────────────
// Lays the top of each position group out roughly where those players line
// up on the field (offense below the line of scrimmage, defense above it)
// instead of a flat list — closer to how a broadcast depth-chart graphic
// reads. Each slot tries its exact position code first, then falls back to
// more generic ones so this still lays out sensibly regardless of which
// naming convention a team's Sleeper depth chart entry uses. Sleeper splits
// several positions by side — "LWR"/"RWR"/"SWR", "LDE"/"RDE", "LOLB"/"ROLB",
// "LCB"/"RCB" — rather than one generic code per position, so those are
// tried first, with the generic code (and, for line spots, an even more
// generic one like "OL") as fallbacks for teams whose chart doesn't split
// them out. Slots sharing a fallback code claim it in the order they're
// defined (see layoutFormation), which is what makes e.g. the three "WR"
// fallback slots land the first three receivers on a non-split depth chart
// rather than all three showing the same one. x stays within [8,92] and
// chips are 78px wide (52px for the tightly-packed O-line slots, see
// FormationChip's `narrow`) so nothing clips the field's rounded edge.
// Every offense tier is spaced with enough margin for its chips at their
// TALLEST — label + name + one secondary line (FormationChip caps a chip to
// at most one of injury status or "next up" backup, never both, so 3 lines
// is the real worst case for any populated slot, not just showBackup ones).
// Splitting WR into LWR/RWR/SWR also means WR1 and WR2 can now EACH
// independently qualify as the last slot for their own code and show a
// backup, not just WR3 like when they all shared one generic "WR" pool —
// verified against a stress test where every skill slot carried both an
// injury tag and a backup (components render only one, but the spacing
// below assumes the taller of the two either way).
const OFFENSE_SLOTS = [
  { key: "WR1", label: "WR", x: 12, y: 53, codes: ["LWR", "WR"], showBackup: true },
  { key: "WR2", label: "WR", x: 88, y: 53, codes: ["RWR", "WR"], showBackup: true },
  { key: "LT", label: "LT", x: 18, y: 60, codes: ["LT", "OT", "OL"], narrow: true },
  { key: "LG", label: "LG", x: 34, y: 62, codes: ["LG", "OG", "OL"], narrow: true },
  { key: "C", label: "C", x: 50, y: 63, codes: ["C", "OL"], narrow: true },
  { key: "RG", label: "RG", x: 66, y: 62, codes: ["RG", "OG", "OL"], narrow: true },
  { key: "RT", label: "RT", x: 82, y: 60, codes: ["RT", "OT", "OL"], narrow: true },
  { key: "TE", label: "TE", x: 86, y: 67, codes: ["TE"], showBackup: true },
  { key: "WR3", label: "WR", x: 65, y: 72, codes: ["SWR", "WR"], showBackup: true },
  { key: "FB", label: "FB", x: 30, y: 72, codes: ["FB"] },
  { key: "QB", label: "QB", x: 50, y: 83, codes: ["QB"], showBackup: true, large: true },
  { key: "RB", label: "RB", x: 50, y: 94, codes: ["RB"], showBackup: true },
];

const DEFENSE_SLOTS = [
  { key: "DE1", label: "DE", x: 15, y: 39, codes: ["LDE", "DE", "DL"] },
  { key: "DT1", label: "DT", x: 36, y: 36, codes: ["DT", "NT", "DL"] },
  { key: "DT2", label: "DT", x: 64, y: 36, codes: ["DT", "NT", "DL"] },
  { key: "DE2", label: "DE", x: 85, y: 39, codes: ["RDE", "DE", "DL"] },
  { key: "OLB1", label: "LB", x: 22, y: 24, codes: ["LOLB", "OLB", "LB"] },
  { key: "MLB", label: "LB", x: 50, y: 21, codes: ["MLB", "ILB", "LB"] },
  { key: "OLB2", label: "LB", x: 78, y: 24, codes: ["ROLB", "OLB", "LB"] },
  { key: "CB1", label: "CB", x: 12, y: 9, codes: ["LCB", "CB", "DB"] },
  { key: "FS", label: "FS", x: 36, y: 6, codes: ["FS", "S", "DB"] },
  { key: "SS", label: "SS", x: 64, y: 6, codes: ["SS", "S", "DB"] },
  { key: "CB2", label: "CB", x: 88, y: 9, codes: ["RCB", "CB", "DB"] },
];

const ST_SLOTS = [
  { key: "K", label: "K", codes: ["K"] },
  { key: "P", label: "P", codes: ["P"] },
  { key: "LS", label: "LS", codes: ["LS"] },
];

// Only fantasy-relevant slots (QB/RB/FB/WR/TE) opt into showBackup — showing
// a "next up" line under every O-line/D-line/DB chip too just turned the
// field into visual noise nobody was reading. Two-pass: first assign each
// slot its starter and remember which position code it actually matched
// (post-fallback), then only the LAST slot to claim a given code shows that
// code's next player as its backup — otherwise, e.g., the WR1 slot would
// show WR2's own starter as WR1's "backup" (the same player rendered twice).
function layoutFormation(slots, byPosition) {
  const used = {};
  const placed = slots.map(slot => {
    let player = null, matchedCode = null;
    for (const code of slot.codes) {
      const list = byPosition[code];
      if (!list) continue;
      const idx = used[code] || 0;
      if (list[idx]) { player = list[idx]; matchedCode = code; used[code] = idx + 1; break; }
    }
    return { ...slot, player, matchedCode };
  });
  const lastSlotForCode = {};
  placed.forEach((s, i) => { if (s.matchedCode) lastSlotForCode[s.matchedCode] = i; });
  return placed.map((s, i) => {
    if (!s.showBackup || !s.matchedCode || lastSlotForCode[s.matchedCode] !== i) return { ...s, backup: null };
    return { ...s, backup: byPosition[s.matchedCode][used[s.matchedCode]] || null };
  });
}

const NAME_SUFFIXES = new Set(["jr.", "jr", "sr.", "sr", "ii", "iii", "iv", "v"]);

function lastName(name) {
  if (!name) return "";
  const parts = name.trim().split(" ");
  while (parts.length > 1 && NAME_SUFFIXES.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  return parts[parts.length - 1];
}

// hex "#rrggbb" -> "rgba(r,g,b,alpha)", used to tint a starter chip with its
// accent color instead of the flat dark box the first version used.
function tint(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// Injury status renders as a small dot badge on the box corner rather than
// a text line — it used to be a text line and, combined with a "next up"
// backup line, could push a chip to 4 lines tall, which is what kept
// colliding with neighboring tiers no matter how much they were spaced out.
// The large QB chip also never shows its backup line (still computed by
// layoutFormation for data purposes, just not rendered) since QB sits
// between two other backup-showing tiers and is already the visually
// prominent chip without one.
// The five O-line slots sit only ~11-16% of field width apart (see
// OFFENSE_SLOTS) — a fixed 78px chip, the same width every other slot uses,
// stopped fitting between them the moment this width was bumped up from an
// earlier, narrower version (they'd overlap at ANY field width, worse on a
// phone-width card where the field itself shrinks below its 480px max), so
// O-line slots opt into a dedicated narrower width via slot.narrow instead
// of shrinking every position's chip to accommodate the one row that's
// actually tight.
function FormationChip({ slot, accent }) {
  const { label, x, y, player, backup, large, narrow } = slot;
  const w = large ? 96 : narrow ? 52 : 78;
  return (
    <div style={{
      position: "absolute", left: `${x}%`, top: `${y}%`, transform: "translate(-50%, -50%)",
      display: "flex", flexDirection: "column", alignItems: "center", gap: 1, width: w, zIndex: large ? 2 : 1,
    }}>
      <div style={{ fontSize: large ? 11 : 10, fontWeight: 800, letterSpacing: 0.4, color: player ? accent : "#3d4453", marginBottom: 1 }}>{label}</div>
      <div style={{ position: "relative" }}>
        <div style={{
          background: player ? tint(accent, 0.16) : "rgba(255,255,255,0.03)",
          border: `1px solid ${player ? tint(accent, 0.65) : "rgba(255,255,255,0.08)"}`,
          boxShadow: player ? (large ? "0 2px 6px rgba(0,0,0,0.45)" : "0 1px 3px rgba(0,0,0,0.35)") : "none",
          borderRadius: large ? 11 : 9, padding: large ? "7px 8px" : "5px 6px", fontSize: large ? 14 : 11, fontWeight: 700,
          color: player ? "#fff" : "#3d4453", whiteSpace: "nowrap", overflow: "hidden",
          textOverflow: "ellipsis", maxWidth: w, textAlign: "center",
        }}>
          {player ? lastName(player.name) : "—"}
        </div>
        {player?.injuryStatus && (
          <div style={{ position: "absolute", top: -3, right: -3, width: 9, height: 9, borderRadius: "50%", background: "#D9645C", border: "1.5px solid #111318" }} />
        )}
      </div>
      {backup && !large && (
        <div style={{ fontSize: 10, color: "#525a68", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: w, marginTop: 1 }}>
          {lastName(backup.name)}
        </div>
      )}
    </div>
  );
}

const DEFENSE_ACCENT = "#5B8DEF";
const ST_ACCENT = "#B8862F";

// Special teams don't have a formation spot the way offense/defense do, so
// they get their own small chip row in the card footer rather than being
// forced onto the field.
function SpecialTeamsChip({ slot, accent }) {
  const { label, player } = slot;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1, width: 78 }}>
      <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.4, color: player ? accent : "#3d4453" }}>{label}</div>
      <div style={{
        background: player ? tint(accent, 0.14) : "transparent",
        border: `1px solid ${player ? tint(accent, 0.6) : "#242832"}`,
        borderRadius: 9, padding: "5px 6px", fontSize: 11, fontWeight: 700,
        color: player ? "#fff" : "#3d4453", whiteSpace: "nowrap", overflow: "hidden",
        textOverflow: "ellipsis", maxWidth: 78, textAlign: "center",
      }}>
        {player ? lastName(player.name) : "—"}
      </div>
    </div>
  );
}

function DepthChartField({ positions, accent }) {
  const byPosition = {};
  for (const { position, players } of positions) byPosition[position] = players;

  const offense = layoutFormation(OFFENSE_SLOTS, byPosition);
  const defense = layoutFormation(DEFENSE_SLOTS, byPosition);
  const specialTeams = layoutFormation(ST_SLOTS, byPosition);

  return (
    <div style={{ width: "100%", maxWidth: 480, margin: "0 auto", background: "#111318", border: "1px solid #1c1f26", borderRadius: 20, padding: 15, display: "flex", flexDirection: "column", gap: 13 }}>
      <div style={{
        position: "relative", width: "100%", aspectRatio: "1 / 1.72",
        background: "linear-gradient(180deg, #16301f 0%, #132c1c 50%, #0f2318 100%)",
        backgroundImage: "repeating-linear-gradient(0deg, rgba(255,255,255,0.03) 0, rgba(255,255,255,0.03) 1px, transparent 1px, transparent 12.5%)",
        border: "1px solid #21422b", borderRadius: 15, overflow: "hidden",
      }}>
        <div style={{ position: "absolute", left: 0, right: 0, top: "50%", borderTop: "2px dashed rgba(255,255,255,0.22)" }} />
        <div style={{ position: "absolute", left: 11, top: 9, fontSize: 9.5, fontWeight: 800, letterSpacing: 1.2, color: "rgba(255,255,255,0.22)" }}>DEF</div>
        <div style={{ position: "absolute", left: 11, bottom: 9, fontSize: 9.5, fontWeight: 800, letterSpacing: 1.2, color: "rgba(255,255,255,0.22)" }}>OFF</div>

        {defense.map(slot => <FormationChip key={slot.key} slot={slot} accent={DEFENSE_ACCENT} />)}
        {offense.map(slot => <FormationChip key={slot.key} slot={slot} accent={accent} />)}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 11, fontSize: 12, color: "#5a6270" }}>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 9, height: 9, borderRadius: 2, background: accent, display: "inline-block" }} /> Off
          </span>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 9, height: 9, borderRadius: 2, background: DEFENSE_ACCENT, display: "inline-block" }} /> Def
          </span>
          {specialTeams.some(s => s.player) && (
            <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: ST_ACCENT, display: "inline-block" }} /> ST
            </span>
          )}
        </div>
        {specialTeams.some(s => s.player) && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            {specialTeams.map(slot => <SpecialTeamsChip key={slot.key} slot={slot} accent={ST_ACCENT} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function fmtPropOdds(o) {
  return o == null ? "" : o > 0 ? `+${o}` : `${o}`;
}

// Renders the actual prop digits from our own propLine data, never from
// Claude's prose — see app/api/nfl/fantasy/route.js's playerContextAndProp
// for why. A player with no posted line gets an explicit "no line yet" chip
// instead of just not showing anything, so the gap reads as an honest
// answer rather than a missing feature.
//
// propLine.model (when present) is the weekly prop model's projection and P(over) for that
// exact line, next to the book's no-vig P(over), so the user sees our number and the
// market's in one place. Shown as a lean, not a pick: the model's live record is still
// being logged (nfl_prop_projection_log).
function PropLineRow({ name, propLine }) {
  const m = propLine?.model;
  const gap = m?.marketPOver != null ? m.pOver - m.marketPOver : null;
  const lean = gap == null || Math.abs(gap) < 0.05 ? null : gap > 0 ? "OVER" : "UNDER";
  return (
    <div style={{ padding: "6px 0", fontSize: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ color: "#888", fontWeight: 600 }}>{name}</span>
        {propLine ? (
          <span style={{ color: "#ccc", fontFamily: "monospace", fontSize: 11 }}>
            {propLine.line} {propLine.label} <span style={{ color: "#555" }}>({propLine.bookmaker} O {fmtPropOdds(propLine.overOdds)}/U {fmtPropOdds(propLine.underOdds)})</span>
          </span>
        ) : (
          <span style={{ color: "#555", fontSize: 10, fontWeight: 700, letterSpacing: 0.5, background: "#1c1f26", border: "1px solid #242832", borderRadius: 999, padding: "2px 7px" }}>
            NO LINE POSTED YET
          </span>
        )}
      </div>
      {m && (
        <div style={{ textAlign: "right", color: "#777", fontFamily: "monospace", fontSize: 10, marginTop: 2 }}>
          model {m.projection} · {Math.round(m.pOver * 100)}% over{m.marketPOver != null && ` (book ${Math.round(m.marketPOver * 100)}%)`}
          {lean && <span style={{ color: lean === "OVER" ? "#4ade80" : "#f87171", fontWeight: 700, marginLeft: 6 }}>LEAN {lean}</span>}
        </div>
      )}
    </div>
  );
}

// Live record of the weekly prop model: every line it priced in Start/Sit, graded after the
// game (lib/nfl-props/record.js). Leads with model-vs-book Brier because a win rate alone
// can't show whether the model knows anything the book's own price didn't.
function PropRecordCard({ record, loading }) {
  const pct = (v) => (v == null ? null : `${Math.round(v * 100)}%`);
  const settled = record?.settled ?? 0;
  const beatBook = record?.modelBrier != null && record?.bookBrier != null ? record.modelBrier < record.bookBrier : null;
  const tiles = [
    { label: "Model Brier", value: record?.modelBrier?.toFixed(3) ?? null, sub: record?.bookBrier != null ? `book ${record.bookBrier.toFixed(3)}` : null,
      color: beatBook == null ? "#fff" : beatBook ? "#4ade80" : "#f87171" },
    { label: "Leans W-L", value: record?.leans?.n ? `${record.leans.wins}-${record.leans.n - record.leans.wins}` : null, sub: pct(record?.leans?.winPct) },
    { label: "Line moved our way", value: record?.lineMove?.n ? `${record.lineMove.ourWay}/${record.lineMove.n}` : null },
  ];
  return (
    <div style={{ marginTop: 12, background: "#10131a", border: "1px solid rgba(217,117,74,0.2)", borderRadius: 16, padding: "20px 18px" }}>
      <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 2, marginBottom: 10 }}>PROP MODEL · LIVE</div>
      <div style={{ fontSize: 13, color: "#555", lineHeight: 1.65 }}>
        {loading ? "Loading…" : settled
          ? `Every prop line the model priced in Start/Sit, graded after the game. Lower Brier is better: the model only matters if it beats the book's own odds. ${settled} settled of ${record.logged} logged.`
          : "No settled props yet. Lines priced in Start/Sit are logged and graded here once their games finish."}
      </div>
      {!!settled && (
        <div style={{ marginTop: 16, display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
          {tiles.map(({ label, value, sub, color }) => (
            <div key={label} style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 10, padding: "14px 8px", textAlign: "center" }}>
              <div style={{ fontFamily: tokens.font.mono, fontSize: 18, fontWeight: 700, color: value != null ? (color ?? "#fff") : "#2b2f3a" }}>{value ?? "—"}</div>
              {sub && <div style={{ fontFamily: tokens.font.mono, fontSize: 11, color: "#777", marginTop: 2 }}>{sub}</div>}
              <div style={{ fontSize: 10, color: "#3d424f", marginTop: 4, letterSpacing: 1 }}>{label.toUpperCase()}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// This week's prop lines the model priced (/api/nfl/prop-edges), biggest model-vs-book gaps
// first. Free and labeled as a lean on purpose: the model is calibrated in backtests but has
// no proven edge over book prices yet, and every line here is graded on the Record tab.
function PropEdgesCard() {
  const [data, setData] = useState(null);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    fetch("/api/nfl/prop-edges").then(r => r.json()).then(d => setData(d.error ? { edges: [], error: d.error } : d)).catch(() => setData({ edges: [], error: "Could not load prop edges" }));
  }, []);
  const edges = data?.edges ?? [], list = showAll ? edges : edges.filter(e => e.lean).slice(0, 8);
  const pct = (v) => `${Math.round(v * 100)}%`, nick = (t) => (t || "").split(" ").pop();
  return (
    <div style={{ background: "#10131a", border: "1px solid rgba(217,117,74,0.2)", borderRadius: 16, padding: "18px 16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
        <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 2 }}>PROP EDGES · MODEL VS BOOK</div>
        {data && !data.error && <div style={{ fontSize: 10, color: "#555", fontFamily: tokens.font.mono }}>{data.leans} leans / {edges.length} lines</div>}
      </div>
      <div style={{ fontSize: 12, color: "#555", lineHeight: 1.6, marginBottom: 10 }}>
        Leans where our projection disagrees with the book by 5+ points. Unproven: every line is graded on the Record tab, so judge it there before betting it.
      </div>
      {data === null ? <div style={{ fontSize: 12, color: "#555" }}>Loading…</div>
        : data.error ? <div style={{ fontSize: 12, color: "#777" }}>{data.error}</div>
        : !list.length ? <div style={{ fontSize: 12, color: "#777" }}>{edges.length ? "No leans right now: the model agrees with the book on every posted line." : "No prop lines posted for the next few days yet."}</div>
        : list.map(e => (
          <div key={`${e.player}|${e.market}|${e.commenceTime}`} style={{ padding: "8px 0", borderTop: "1px solid #1c1f26", fontSize: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span style={{ color: "#ddd", fontWeight: 600 }}>{e.player} <span style={{ color: "#555", fontWeight: 400 }}>{nick(e.team)} vs {nick(e.opponent)}</span></span>
              <span style={{ color: e.lean ? (e.side === "over" ? "#4ade80" : "#f87171") : "#555", fontWeight: 700, fontSize: 11, whiteSpace: "nowrap" }}>{e.side.toUpperCase()} {e.line} <span style={{ color: "#777", fontWeight: 400 }}>{fmtPropOdds(e.odds)}</span></span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, color: "#777", fontFamily: tokens.font.mono, fontSize: 10.5, marginTop: 2 }}>
              <span>{e.market} · model {e.projection} · {e.bookmaker}</span>
              <span style={{ whiteSpace: "nowrap" }}>over {pct(e.pOver)} vs {pct(e.bookPOver)}</span>
            </div>
          </div>
        ))}
      {edges.length > 0 && (
        <button onClick={() => setShowAll(v => !v)} style={{ marginTop: 8, background: "none", border: "none", color: NFL_ORANGE, fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0 }}>
          {showAll ? "Show leans only" : `Show all ${edges.length} lines`}
        </button>
      )}
    </div>
  );
}

// The 9 start/sit factors side by side (lib/nfl-fantasy/start-sit.js FACTORS): what each one
// means, and each player's actual number. Green helps, red hurts.
function FactorBreakdown({ breakdown }) {
  const [open, setOpen] = useState(true);
  const tone = (t) => (t === "good" ? "#4ade80" : t === "bad" ? "#f87171" : "#bbb");
  const cell = (f) => <div style={{ fontFamily: tokens.font.mono, fontSize: 11, color: tone(f?.tone), lineHeight: 1.45 }}>{f?.value ?? "—"}</div>;
  return (
    <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #242832" }}>
      <button onClick={() => setOpen(v => !v)} style={{ background: "none", border: "none", padding: 0, color: NFL_ORANGE, fontSize: 10, fontWeight: 700, letterSpacing: 1.5, cursor: "pointer" }}>
        {open ? "▾" : "▸"} THE 9 FACTORS
      </button>
      {open && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8, fontSize: 11, fontWeight: 700, color: "#ddd" }}>
            <div>{breakdown.names[0]}</div><div>{breakdown.names[1]}</div>
          </div>
          {breakdown.list.map(f => (
            <div key={f.key} style={{ padding: "8px 0", borderTop: "1px solid #1c1f26" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#ddd" }}>{f.label}</div>
              <div style={{ fontSize: 10.5, color: "#666", lineHeight: 1.45, margin: "2px 0 5px" }}>{f.desc}</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>{cell(breakdown.a?.[f.key])}{cell(breakdown.b?.[f.key])}</div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// Shared renderer for the startSit/trade structured verdict — result is
// either the {verdict,bullets,marketNote,confidence,players} object from
// the API, or a plain "Error: ..." string from a failed call.
function VerdictCard({ result, label, scoring }) {
  if (typeof result === "string") {
    return (
      <div style={{ background: "#15171d", border: `1px solid rgba(217,117,74,0.25)`, borderRadius: 14, padding: 16 }}>
        <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 1.5, marginBottom: 8 }}>{label} · {scoring}</div>
        <div style={{ fontSize: 13, color: "#ccc", lineHeight: 1.7, whiteSpace: "pre-wrap" }}>{result}</div>
      </div>
    );
  }
  const { verdict, bullets, marketNote, confidence, players, breakdown } = result;
  return (
    <div style={{ background: "#15171d", border: `1px solid rgba(217,117,74,0.25)`, borderRadius: 14, padding: 16 }}>
      <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 1.5, marginBottom: 8 }}>{label} · {scoring}</div>
      <div style={{ fontSize: 15, fontWeight: 800, color: "#fff", marginBottom: 8 }}>{verdict}</div>
      {(bullets || []).map((b, i) => (
        <div key={i} style={{ fontSize: 13, color: "#ccc", lineHeight: 1.6, marginBottom: 4 }}>• {b}</div>
      ))}
      {marketNote && <div style={{ fontSize: 12, color: "#999", fontStyle: "italic", marginTop: 8 }}>{marketNote}</div>}
      {confidence && <div style={{ fontSize: 11, color: "#666", marginTop: 8 }}>{confidence}</div>}
      {breakdown && <FactorBreakdown breakdown={breakdown} />}
      {!!players?.length && (
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid #242832" }}>
          {players.map((p, i) => p.name && <PropLineRow key={i} name={p.name} propLine={p.propLine} />)}
        </div>
      )}
    </div>
  );
}

// Manual-tracker draft picks persist across reloads/sessions in
// localStorage, and so does the Sleeper Sync mode's draft id/username —
// Sleeper's own server is the source of truth for *pick* state there, but
// which draft/slot you're even watching used to live only in component
// state, so a refresh silently dropped the sync and looked like it had
// stopped updating. Account-level cross-device sync layers on top of this
// via /api/nfl/fantasy/sleeper-sync (see the loadSleeperSync effect below);
// this is the fallback for logged-out use and the first paint before that
// server fetch resolves. Guarded for SSR since this module also runs
// server-side.
const DRAFT_STORAGE_KEY = "tot-nfl-fantasy-draft-v1";
function loadStoredDraft() {
  if (typeof window === "undefined") {
    return { draftedIds: [], myDraftedIds: [], draftMode: "manual", sleeperDraftId: "", sleeperUsername: "", sleeperSlotOverride: "" };
  }
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) || "{}");
    return {
      draftedIds: parsed.draftedIds || [],
      myDraftedIds: parsed.myDraftedIds || [],
      draftMode: parsed.draftMode === "sleeper" ? "sleeper" : "manual",
      sleeperDraftId: parsed.sleeperDraftId || "",
      sleeperUsername: parsed.sleeperUsername || "",
      sleeperSlotOverride: parsed.sleeperSlotOverride || "",
    };
  } catch {
    return { draftedIds: [], myDraftedIds: [], draftMode: "manual", sleeperDraftId: "", sleeperUsername: "", sleeperSlotOverride: "" };
  }
}

// view: which NFL screen to show ("picks" | "fantasy" | "record"), chosen by the NFL
// sub-nav in app/page.js. Controlled from there so all NFL screens (plus Schedule/Teams/
// Players) share one row of sub-tabs; this component stays mounted across picks/fantasy/
// record, so loaded picks and fantasy state survive switching between them.
// initialFantasyMode: lets a Home-screen quick-action chip deep-link straight into a
// fantasy mode (e.g. "startSit"). Only read on mount.
export default function NFLSection({ S, getAuthHeaders, isPro, isAdmin, setUpgradeModal, savePick, saving, selectedDate, onTeamClick, view = "picks", initialFantasyMode }) {
  const subTab = view;
  const [scoring, setScoring] = useState("PPR");
  const [fantasyMode, setFantasyMode] = useState(initialFantasyMode || "startSit");

  // Start/Sit state
  const [playerA, setPlayerA] = useState("");
  const [playerB, setPlayerB] = useState("");
  const [playerAInfo, setPlayerAInfo] = useState(null);
  const [playerBInfo, setPlayerBInfo] = useState(null);
  const [ssResult, setSsResult] = useState(null);
  const [ssLoading, setSsLoading] = useState(false);

  // Trade state — each side can hold multiple players (a real trade isn't
  // always 1-for-1), so these are arrays of resolved {id,name,team,position}
  // objects picked from PlayerMultiSearch rather than a single value.
  const [tradeGiveInfos, setTradeGiveInfos] = useState([]);
  const [tradeGetInfos, setTradeGetInfos] = useState([]);
  const [tradeResult, setTradeResult] = useState(null);
  const [tradeLoading, setTradeLoading] = useState(false);

  // Ask AI state
  const [askQ, setAskQ] = useState("");
  const [askResult, setAskResult] = useState(null);
  const [askLoading, setAskLoading] = useState(false);

  // News state
  const [newsData, setNewsData] = useState(null);
  const [newsLoading, setNewsLoading] = useState(false);
  const [newsError, setNewsError] = useState(null);

  // Cheat Sheet state
  const [cheatSheet, setCheatSheet] = useState(null);
  const [cheatSheetLoading, setCheatSheetLoading] = useState(false);
  const [cheatSheetError, setCheatSheetError] = useState(null);
  const [positionFilter, setPositionFilter] = useState("ALL");
  const [signalFilter, setSignalFilter] = useState("ALL");
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Draft Assistant state
  const [draftPool, setDraftPool] = useState(null);
  const [draftPoolLoading, setDraftPoolLoading] = useState(false);
  const [draftPoolError, setDraftPoolError] = useState(null);
  const [draftPositionFilter, setDraftPositionFilter] = useState("ALL");
  const [draftMode, setDraftMode] = useState(() => loadStoredDraft().draftMode); // "manual" | "sleeper"
  // Manual mode: every drafted player (mine + everyone else's) lives in
  // draftedIds; myDraftedIds is the subset that's mine. Kept as two Sets
  // rather than one Map so the "is this drafted at all" filter (shared with
  // Sleeper mode's draftedPlayerIds) doesn't need to branch on shape.
  const [draftedIds, setDraftedIds] = useState(() => new Set(loadStoredDraft().draftedIds));
  const [myDraftedIds, setMyDraftedIds] = useState(() => new Set(loadStoredDraft().myDraftedIds));
  // sleeperUsernameInput is the normal path — the draft/backend API resolves
  // it to a slot automatically (see app/api/nfl/fantasy/draft/route.js).
  // sleeperSlotOverride is a manual fallback for the rare draft where that
  // resolution can't find a slot (e.g. draft_order isn't set and no pick has
  // been made yet). Both, plus the draft id itself, are seeded from
  // localStorage so a refresh resumes the same sync instead of going blank;
  // loadSleeperSync below then overlays the account-level copy once it
  // loads, which is what makes this follow the user across devices too.
  const [sleeperDraftIdInput, setSleeperDraftIdInput] = useState(() => loadStoredDraft().sleeperDraftId);
  const [sleeperUsernameInput, setSleeperUsernameInput] = useState(() => loadStoredDraft().sleeperUsername);
  const [sleeperSlotOverride, setSleeperSlotOverride] = useState(() => loadStoredDraft().sleeperSlotOverride);
  const [sleeperSyncLoaded, setSleeperSyncLoaded] = useState(false);
  const [sleeperState, setSleeperState] = useState(null);
  // Tracks the previous onTheClock value across polls so the notify effect
  // fires once on the false->true transition, not on every 4s poll while
  // still on the clock.
  const sleeperOnClockRef = useRef(false);
  // Server-side saves (app/api/nfl/fantasy/draft-teams) — the account-scoped
  // layer on top of the localStorage snapshot above. savedTeams is the
  // sidebar list (summary rows only); activeTeamId tracks which one "Save"
  // overwrites vs. creates fresh, cleared on Reset Draft / New Draft.
  const [savedTeams, setSavedTeams] = useState(null);
  const [savedTeamsLoading, setSavedTeamsLoading] = useState(false);
  const [activeTeamId, setActiveTeamId] = useState(null);
  const [teamActionBusy, setTeamActionBusy] = useState(null); // id (or "new") currently saving/loading/deleting/sharing
  const [sleeperError, setSleeperError] = useState(null);
  const [sleeperLoading, setSleeperLoading] = useState(false);
  // The user's own Sleeper drafts for the season (app/api/nfl/fantasy/sleeper-drafts)
  // — doubles as both "auto-detect my draft" (no draft id to paste) and "switch
  // between drafts" (a second league drafting the same week) since it's always
  // a live read from Sleeper rather than a list this app stores itself.
  const [sleeperDraftsList, setSleeperDraftsList] = useState(null);
  const [sleeperDraftsLoading, setSleeperDraftsLoading] = useState(false);
  const [sleeperDraftsError, setSleeperDraftsError] = useState(null);
  // Notify-when-on-the-clock is a device-local preference (no value in
  // syncing a notification permission across devices), so it's plain
  // localStorage rather than going through the account-sync plumbing above.
  const [sleeperNotify, setSleeperNotify] = useState(() => {
    if (typeof window === "undefined") return false;
    try { return window.localStorage.getItem("tot-nfl-sleeper-notify") === "1"; } catch { return false; }
  });

  // Depth Chart state
  const [depthChartTeam, setDepthChartTeam] = useState(null);
  const [depthChart, setDepthChart] = useState(null);
  const [depthChartLoading, setDepthChartLoading] = useState(false);
  const [depthChartError, setDepthChartError] = useState(null);

  // Fantasy Schedule state
  const [scheduleTeam, setScheduleTeam] = useState(null);
  const [teamSchedule, setTeamSchedule] = useState(null);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState(null);

  // Odds teaser state (non-Pro Picks view)
  const [nflGames, setNflGames] = useState(null);
  const [nflLoading, setNflLoading] = useState(false);
  const [nflMsg, setNflMsg] = useState(null);

  // Real picks state (Pro Picks view)
  const [nflPicks, setNflPicks] = useState(null);
  const [nflPicksError, setNflPicksError] = useState(null);
  const [nflPicksLoading, setNflPicksLoading] = useState(false);
  const [nflExpanded, setNflExpanded] = useState(null);
  const [advStatsOpen, setAdvStatsOpen] = useState(new Set()); // pick ids with the advanced-stats disclosure open
  const [nflGenerating, setNflGenerating] = useState(false);

  // Record state
  const [nflRecord, setNflRecord] = useState(null);
  const [nflRecordLoading, setNflRecordLoading] = useState(false);
  const [propRecord, setPropRecord] = useState(null); // live prop-model record, see /api/nfl/props-record

  const callFantasy = async (mode, body) => {
    const headers = await getAuthHeaders();
    const res = await fetch("/api/nfl/fantasy", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ mode, scoring, ...body }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Error");
    return data.result;
  };

  const runStartSit = async () => {
    if (!playerA.trim() || !playerB.trim()) return;
    setSsLoading(true); setSsResult(null);
    try {
      setSsResult(await callFantasy("startSit", {
        playerA: playerA.trim(), playerB: playerB.trim(),
        playerAInfo, playerBInfo,
      }));
    }
    catch (e) { setSsResult("Error: " + e.message); }
    setSsLoading(false);
  };

  const runTrade = async () => {
    if (!tradeGiveInfos.length || !tradeGetInfos.length) return;
    setTradeLoading(true); setTradeResult(null);
    try {
      setTradeResult(await callFantasy("trade", { tradeGiveInfos, tradeGetInfos }));
    }
    catch (e) { setTradeResult("Error: " + e.message); }
    setTradeLoading(false);
  };

  const runAsk = async () => {
    if (!askQ.trim()) return;
    setAskLoading(true); setAskResult(null);
    try { setAskResult(await callFantasy("ask", { question: askQ.trim() })); }
    catch (e) { setAskResult("Error: " + e.message); }
    setAskLoading(false);
  };

  const loadNews = async () => {
    setNewsLoading(true); setNewsError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/nfl/fantasy/news", { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error");
      setNewsData(data);
    } catch (e) {
      setNewsError(e.message || "Could not load news");
      setNewsData(prev => prev ?? { injuryReport: [], headlines: [] });
    }
    setNewsLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "news" && newsData === null && !newsLoading) loadNews();
  }, [subTab, fantasyMode, newsData, newsLoading]);

  const loadCheatSheet = async () => {
    setCheatSheetLoading(true); setCheatSheetError(null);
    try {
      const headers = await getAuthHeaders();
      const params = new URLSearchParams({ format: scoringToFormat(scoring) });
      if (positionFilter !== "ALL") params.set("position", positionFilter);
      const res = await fetch(`/api/nfl/fantasy/rankings?${params}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error");
      setCheatSheet(data.rankings || []);
    } catch (e) {
      setCheatSheetError(e.message || "Could not load rankings");
      setCheatSheet(prev => prev ?? []);
    }
    setCheatSheetLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "cheatSheet") loadCheatSheet();
  }, [subTab, fantasyMode, scoring, positionFilter]);

  // Draft Assistant's own player pool — deliberately independent of the
  // Cheat Sheet's positionFilter/signalFilter state above (draft mode needs
  // every position available to compute roster needs, not whatever the
  // Cheat Sheet tab happens to be filtered to) but same endpoint/shape.
  const loadDraftPool = async () => {
    setDraftPoolLoading(true); setDraftPoolError(null);
    try {
      const headers = await getAuthHeaders();
      const params = new URLSearchParams({ format: scoringToFormat(scoring), limit: "600" });
      const res = await fetch(`/api/nfl/fantasy/rankings?${params}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error");
      setDraftPool(data.rankings || []);
    } catch (e) {
      setDraftPoolError(e.message || "Could not load rankings");
      setDraftPool(prev => prev ?? []);
    }
    setDraftPoolLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "draft") loadDraftPool();
  }, [subTab, fantasyMode, scoring]);

  // Saved-team list for the "My Drafts" panel — loaded once per visit to the
  // Draft tab, refreshed after any save/delete rather than re-fetched on
  // every render.
  const loadSavedTeams = async () => {
    setSavedTeamsLoading(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/nfl/fantasy/draft-teams", { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setSavedTeams(data.teams || []);
    } catch {
      // Logged-out visitors get a 401 here — Draft Assistant itself isn't
      // Pro/auth-gated, so treat "can't load saved teams" as just "no saved
      // teams to show" rather than surfacing an error banner for what's an
      // expected state.
      setSavedTeams([]);
    }
    setSavedTeamsLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "draft" && savedTeams === null) loadSavedTeams();
  }, [subTab, fantasyMode, savedTeams]);

  // Persist manual-tracker picks, plus which mode and Sleeper draft/username
  // are active, so a reload (or coming back tomorrow) resumes exactly where
  // the draft was left rather than losing the sync.
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({
        draftedIds: [...draftedIds],
        myDraftedIds: [...myDraftedIds],
        draftMode,
        sleeperDraftId: sleeperDraftIdInput,
        sleeperUsername: sleeperUsernameInput,
        sleeperSlotOverride,
      }));
    } catch {}
  }, [draftedIds, myDraftedIds, draftMode, sleeperDraftIdInput, sleeperUsernameInput, sleeperSlotOverride]);

  // Account-level copy of the same sync target, so opening the Draft tab on
  // a different device (or after clearing localStorage) picks up where the
  // last device left off instead of starting blank. Loaded once per visit
  // to the tab; only overlays local state if nothing's already been typed
  // this session, so it never clobbers an in-progress edit. Logged-out
  // visitors get a 401 here — same "not fatal, just no cross-device copy"
  // posture as loadSavedTeams.
  useEffect(() => {
    if (!(subTab === "fantasy" && fantasyMode === "draft" && !sleeperSyncLoaded)) return;
    setSleeperSyncLoaded(true);
    (async () => {
      try {
        const headers = await getAuthHeaders();
        if (!headers.Authorization) return;
        const res = await fetch("/api/nfl/fantasy/sleeper-sync", { headers });
        if (!res.ok) return;
        const data = await res.json();
        // Functional updates rather than checking the outer sleeperDraftIdInput
        // etc. directly — this effect's deps don't include them (by design, it
        // only runs once per tab visit), so those closures go stale the moment
        // the user types anything while this fetch is still in flight. Reading
        // current state at apply time (not effect-run time) keeps "never
        // clobber an in-progress edit" true even in that race.
        if (data.draftId) setSleeperDraftIdInput(prev => prev || data.draftId);
        if (data.username) setSleeperUsernameInput(prev => prev || data.username);
        if (data.slot != null) setSleeperSlotOverride(prev => prev || String(data.slot));
      } catch {}
    })();
  }, [subTab, fantasyMode, sleeperSyncLoaded]);

  // Mirrors the same sync target back to the account, debounced so it
  // upserts once typing settles rather than on every keystroke. Clearing a
  // sync (clearSleeperSync, below) does its own explicit DELETE, so this
  // only needs to fire once there's actually something to sync — otherwise
  // every visit to the Draft tab would PUT an all-null row for users who've
  // never touched Sleeper Sync at all.
  useEffect(() => {
    if (!(subTab === "fantasy" && fantasyMode === "draft" && sleeperSyncLoaded)) return;
    if (!(sleeperDraftIdInput || sleeperUsernameInput || sleeperSlotOverride)) return;
    const timer = setTimeout(async () => {
      try {
        const headers = await getAuthHeaders();
        if (!headers.Authorization) return;
        const slotNum = parseInt(sleeperSlotOverride, 10);
        await fetch("/api/nfl/fantasy/sleeper-sync", {
          method: "PUT",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({
            draftId: parseSleeperDraftId(sleeperDraftIdInput) || null,
            username: sleeperUsernameInput || null,
            slot: Number.isFinite(slotNum) ? slotNum : null,
          }),
        });
      } catch {}
    }, 1200);
    return () => clearTimeout(timer);
  }, [subTab, fantasyMode, sleeperSyncLoaded, sleeperDraftIdInput, sleeperUsernameInput, sleeperSlotOverride]);

  // Looks up the username's live draft list — debounced so it fires once
  // typing settles, not per keystroke. Same list serves two purposes: the
  // first-run "pick your draft instead of pasting a URL" case, and later
  // "switch to my other league" once more than one draft is in progress.
  useEffect(() => {
    if (!(subTab === "fantasy" && fantasyMode === "draft" && draftMode === "sleeper")) return;
    const username = sleeperUsernameInput.trim();
    if (username.length < 3) { setSleeperDraftsList(null); setSleeperDraftsError(null); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSleeperDraftsLoading(true);
      try {
        const headers = await getAuthHeaders();
        const res = await fetch(`/api/nfl/fantasy/sleeper-drafts?username=${encodeURIComponent(username)}`, { headers });
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) throw new Error(data.error || "Error");
        setSleeperDraftsList(data.drafts || []);
        setSleeperDraftsError(null);
      } catch (e) {
        if (!cancelled) { setSleeperDraftsError(e.message || "Could not load your drafts"); setSleeperDraftsList(null); }
      }
      if (!cancelled) setSleeperDraftsLoading(false);
    }, 700);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [subTab, fantasyMode, draftMode, sleeperUsernameInput]);

  // Sleeper live sync: polls picks on an interval while a draft id is set,
  // same "best-effort, degrade to last-known state" posture as the rest of
  // this file's Sleeper usage. Stops polling the moment the user navigates
  // away from Draft mode, switches back to manual, or the draft itself
  // reports "complete" — no point burning Sleeper's API budget on a tab
  // that isn't visible or a draft that's already over. 2s (down from an
  // original 15s, then 4s) — a fast live snake draft with a short pick
  // clock can move through several picks a minute, and even 4s was enough
  // lag that "someone else took my guy" showed up after the fact often
  // enough to matter; Sleeper's read API has no published rate limit tight
  // enough for 2s polling from one draft to be a concern. Also re-polls
  // immediately on tab focus/visibility — mobile browsers throttle
  // background-tab timers to roughly once a minute, which otherwise makes
  // the sync look stalled after switching apps mid-draft.
  useEffect(() => {
    const draftId = parseSleeperDraftId(sleeperDraftIdInput);
    if (!(subTab === "fantasy" && fantasyMode === "draft" && draftMode === "sleeper" && draftId)) return;
    let cancelled = false;
    let interval = null;
    const poll = async () => {
      setSleeperLoading(true);
      try {
        const headers = await getAuthHeaders();
        const params = new URLSearchParams({ draftId, format: scoringToFormat(scoring) });
        const slotNum = parseInt(sleeperSlotOverride, 10);
        if (Number.isFinite(slotNum)) params.set("slot", String(slotNum));
        else if (sleeperUsernameInput.trim()) params.set("username", sleeperUsernameInput.trim());
        const res = await fetch(`/api/nfl/fantasy/draft?${params}`, { headers });
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) throw new Error(data.error || "Error");
        setSleeperState(data);
        setSleeperError(null);

        if (sleeperNotify && data.onTheClock && !sleeperOnClockRef.current) {
          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            new Notification("You're on the clock!", { body: `Round ${data.round}, Pick ${data.currentPickNo}` });
          }
          playOnClockChime();
          if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
        }
        sleeperOnClockRef.current = data.onTheClock;

        if (data.status === "complete" && interval) { clearInterval(interval); interval = null; }
      } catch (e) {
        if (!cancelled) setSleeperError(e.message || "Could not sync draft");
      }
      if (!cancelled) setSleeperLoading(false);
    };
    poll();
    interval = setInterval(poll, 2000);
    const onVisible = () => { if (document.visibilityState === "visible") poll(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [subTab, fantasyMode, draftMode, sleeperDraftIdInput, sleeperUsernameInput, sleeperSlotOverride, scoring, sleeperNotify]);

  const loadDepthChart = async (team) => {
    setDepthChartLoading(true); setDepthChartError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/nfl/depth-chart?team=${encodeURIComponent(team)}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error");
      setDepthChart(data);
    } catch (e) {
      setDepthChartError(e.message || "Could not load depth chart");
      setDepthChart(null);
    }
    setDepthChartLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "depthChart" && depthChartTeam) loadDepthChart(depthChartTeam);
  }, [subTab, fantasyMode, depthChartTeam]);

  const loadTeamSchedule = async (team) => {
    setScheduleLoading(true); setScheduleError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/nfl/team-schedule?team=${encodeURIComponent(team)}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error");
      setTeamSchedule(data);
    } catch (e) {
      setScheduleError(e.message || "Could not load schedule");
      setTeamSchedule(null);
    }
    setScheduleLoading(false);
  };

  useEffect(() => {
    if (subTab === "fantasy" && fantasyMode === "schedule" && scheduleTeam) loadTeamSchedule(scheduleTeam);
  }, [subTab, fantasyMode, scheduleTeam]);

  const loadOdds = async () => {
    setNflLoading(true); setNflGames(null); setNflMsg(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/nfl/odds", { headers });
      const data = await res.json();
      setNflGames(data.games || []);
      if (data.message) setNflMsg(data.message);
    } catch (e) { setNflMsg("Failed to load odds"); setNflGames([]); }
    setNflLoading(false);
  };

  const loadRecord = async () => {
    setNflRecordLoading(true);
    const get = (url) => fetch(url).then(r => r.json()).then(d => (d.error ? {} : d)).catch(() => ({}));
    const [ats, props] = await Promise.all([get("/api/nfl/daily-record"), get("/api/nfl/props-record")]);
    setNflRecord(ats);
    setPropRecord(props);
    setNflRecordLoading(false);
  };

  useEffect(() => {
    if (subTab === "record" && nflRecord === null && !nflRecordLoading) loadRecord();
  }, [subTab, nflRecord, nflRecordLoading]);

  const fetchNflPicks = async (date, bust = false) => {
    setNflPicksLoading(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/nfl/picks?date=${date}${bust ? "&bust=1" : ""}`, { headers });
      // Crashed function = HTML error page, not JSON — parse defensively.
      let data = null;
      try { data = await res.json(); } catch {}
      if (!res.ok || !data) throw new Error(data?.error || `Server error (${res.status})`);
      setNflPicksError(null);
      setNflPicks(data.picks || []);
    } catch (e) {
      console.error("nfl picks error", e);
      setNflPicksError(e.message || "Could not load games");
      setNflPicks(prev => prev ?? []);
    }
    setNflPicksLoading(false);
  };

  const generateNflPicks = async () => {
    setNflGenerating(true);
    try {
      const headers = await getAuthHeaders();
      await fetch("/api/admin/regen", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ sport: "nfl", date: selectedDate }) });
      await fetchNflPicks(selectedDate, true);
    } catch (e) { console.error("nfl regen error", e); }
    setNflGenerating(false);
  };

  useEffect(() => {
    if (subTab === "picks" && isPro && nflPicks === null && !nflPicksLoading) fetchNflPicks(selectedDate);
  }, [subTab, isPro, selectedDate, nflPicks, nflPicksLoading]);

  const inputStyle = {
    background: "#12141a", border: "1px solid #2b2f3a", borderRadius: 10,
    padding: "11px 14px", color: "#fff", fontSize: 14, outline: "none", width: "100%",
  };
  const orangeBtn = (disabled) => accentButtonStyle(NFL_ORANGE, { disabled });

  const activeSignalTest = SIGNAL_FILTERS.find(f => f.id === signalFilter)?.test || (() => true);
  const filteredCheatSheet = cheatSheet?.filter(activeSignalTest) ?? cheatSheet;
  const cheatSheetFilterSummary = [
    positionFilter !== "ALL" ? positionFilter : null,
    signalFilter !== "ALL" ? SIGNAL_FILTERS.find(f => f.id === signalFilter)?.label : null,
  ].filter(Boolean).join(", ");

  // Manual mode: marking a player "Mine" or "Taken" both add to draftedIds
  // (off the board either way); only "Mine" also adds to myDraftedIds.
  // Undo clears both — a full revert back to available rather than
  // stepping through an intermediate state, since there isn't a
  // meaningful third state to land on.
  const markMine = (playerId) => {
    setDraftedIds(prev => new Set(prev).add(playerId));
    setMyDraftedIds(prev => new Set(prev).add(playerId));
  };
  const markTaken = (playerId) => {
    setDraftedIds(prev => new Set(prev).add(playerId));
  };
  const undoPick = (playerId) => {
    setDraftedIds(prev => { const s = new Set(prev); s.delete(playerId); return s; });
    setMyDraftedIds(prev => { const s = new Set(prev); s.delete(playerId); return s; });
  };
  const resetDraft = () => {
    if (!window.confirm("Clear all logged picks and start a new draft?")) return;
    setDraftedIds(new Set());
    setMyDraftedIds(new Set());
    setActiveTeamId(null);
  };

  // Clears the Sleeper sync target locally and on the account so switching
  // to a different draft (a new league, a redo) doesn't require deleting
  // text out of the inputs by hand — and so the old draft doesn't come back
  // on the next device via the cross-device sync fetch.
  const clearSleeperSync = async () => {
    if (!window.confirm("Stop syncing this draft?")) return;
    setSleeperDraftIdInput("");
    setSleeperUsernameInput("");
    setSleeperSlotOverride("");
    setSleeperState(null);
    setSleeperError(null);
    sleeperOnClockRef.current = false;
    try {
      const headers = await getAuthHeaders();
      if (headers.Authorization) await fetch("/api/nfl/fantasy/sleeper-sync", { method: "DELETE", headers });
    } catch {}
  };

  // Turning the alert on asks for Notification permission right then (not
  // proactively on page load — a permission prompt for a feature the user
  // hasn't asked for yet is exactly the kind of thing that gets browser
  // notifications globally disabled for a site). If they decline, the
  // toggle stays off rather than silently doing nothing when it fires.
  const toggleSleeperNotify = async () => {
    if (!sleeperNotify && typeof Notification !== "undefined" && Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return;
    }
    setSleeperNotify(prev => {
      const next = !prev;
      try { window.localStorage.setItem("tot-nfl-sleeper-notify", next ? "1" : "0"); } catch {}
      return next;
    });
  };

  // Whatever's actually on screen right now, regardless of source — manual
  // mode's own Sets, or the Sleeper poll's last-synced snapshot. Save/Load
  // work the same way in both modes: "capture what I see" / "replace what I
  // see," which is why loading always lands back in Manual Tracker (a saved
  // snapshot is by definition no longer live).
  const currentDraftIds = () => draftMode === "sleeper" ? (sleeperState?.draftedPlayerIds || []) : [...draftedIds];
  const currentMyIds = () => draftMode === "sleeper" ? (sleeperState?.myDraftedPlayerIds || []) : [...myDraftedIds];

  // Saving/loading/sharing a draft is the one part of the Draft Assistant
  // that needs an account (everything else — the live picker itself — works
  // logged out, same as the rest of the Fantasy tab). Checked up front
  // rather than just letting the 401 surface, so the message actually says
  // what to do about it.
  const requireLoginHeaders = async () => {
    const headers = await getAuthHeaders();
    if (!headers.Authorization) { alert("Log in to save your team."); return null; }
    return headers;
  };

  // No activeTeamId yet -> prompts for a name and creates a new row;
  // already-loaded/previously-saved team -> silently overwrites it so
  // repeated saves during a live draft don't nag for a name every time.
  const saveCurrentTeam = async () => {
    const myIds = currentMyIds();
    if (myIds.length === 0) { alert("Draft at least one player to your team before saving."); return; }

    setTeamActionBusy(activeTeamId || "new");
    try {
      const headers = await requireLoginHeaders();
      if (!headers) { setTeamActionBusy(null); return; }
      if (activeTeamId) {
        const res = await fetch("/api/nfl/fantasy/draft-teams", {
          method: "PATCH", headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ id: activeTeamId, draftedIds: currentDraftIds(), myIds }),
        });
        if (!res.ok) throw new Error((await res.json()).error);
      } else {
        const name = window.prompt("Name this draft (e.g. your league name):", "My Team");
        if (!name) { setTeamActionBusy(null); return; }
        const res = await fetch("/api/nfl/fantasy/draft-teams", {
          method: "POST", headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ name, scoringFormat: scoringToFormat(scoring), draftedIds: currentDraftIds(), myIds }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setActiveTeamId(data.team.id);
      }
      await loadSavedTeams();
    } catch (e) {
      alert(e.message || "Could not save this draft.");
    }
    setTeamActionBusy(null);
  };

  // Always saves as a new row even if a team is already loaded/active — the
  // explicit escape hatch for "keep my current save as-is, also snapshot
  // this as a second one" (e.g. forking a team before a risky pick).
  const saveTeamAsNew = async () => {
    const name = window.prompt("Name this draft (e.g. your league name):", "My Team");
    if (!name) return;
    setTeamActionBusy("new");
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/nfl/fantasy/draft-teams", {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ name, scoringFormat: scoringToFormat(scoring), draftedIds: currentDraftIds(), myIds: currentMyIds() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setActiveTeamId(data.team.id);
      await loadSavedTeams();
    } catch (e) {
      alert(e.message || "Could not save this draft.");
    }
    setTeamActionBusy(null);
  };

  // Loading a saved snapshot always drops into Manual Tracker: a Sleeper
  // Sync team's state came from Sleeper's own live draft, and a saved
  // snapshot has no live draft behind it anymore, just a fixed picture.
  const loadSavedTeam = async (id) => {
    setTeamActionBusy(id);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/nfl/fantasy/draft-teams?id=${id}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const { team } = data;
      setDraftMode("manual");
      setDraftedIds(new Set(team.drafted_ids || []));
      setMyDraftedIds(new Set(team.my_ids || []));
      setActiveTeamId(team.id);
      if (team.scoring_format === "half_ppr") setScoring("Half-PPR");
      else if (team.scoring_format === "standard") setScoring("Standard");
      else setScoring("PPR");
    } catch (e) {
      alert(e.message || "Could not load this draft.");
    }
    setTeamActionBusy(null);
  };

  const deleteSavedTeam = async (id) => {
    if (!window.confirm("Delete this saved draft? This can't be undone.")) return;
    setTeamActionBusy(id);
    try {
      const headers = await getAuthHeaders();
      await fetch(`/api/nfl/fantasy/draft-teams?id=${id}`, { method: "DELETE", headers });
      if (activeTeamId === id) setActiveTeamId(null);
      await loadSavedTeams();
    } catch {}
    setTeamActionBusy(null);
  };

  // Generates (or reuses) the share_token and copies the public read-only
  // URL (app/draft-team/[token]) to the clipboard — same "copy + alert"
  // pattern used elsewhere in the app rather than a custom toast component.
  const shareSavedTeam = async (id) => {
    setTeamActionBusy(id);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/nfl/fantasy/draft-teams/share", {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const url = `${window.location.origin}/draft-team/${data.shareToken}`;
      await navigator.clipboard.writeText(url).catch(() => {});
      alert(`Share link copied:\n${url}`);
    } catch (e) {
      alert(e.message || "Could not create a share link.");
    }
    setTeamActionBusy(null);
  };

  // Unifies the two draft sources (manual clicks vs Sleeper poll) into the
  // same shape everything below consumes — the rest of the Draft Assistant
  // render doesn't need to know which mode is active. draftedIdsOrdered
  // keeps pick order (oldest-first: Set iteration order for manual clicks,
  // Sleeper's own picks-array order for sync mode) specifically for
  // DraftHistoryList, which reverses it to show most-recent-first — a plain
  // Set has no order to trust once you've thrown it away.
  const draftedIdsOrdered = draftMode === "sleeper" ? (sleeperState?.draftedPlayerIds || []) : [...draftedIds];
  const activeDraftedIds = new Set(draftedIdsOrdered);
  const activeMyIds = draftMode === "sleeper" ? new Set(sleeperState?.myDraftedPlayerIds || []) : myDraftedIds;

  const draftPoolById = new Map((draftPool || []).map(p => [p.player_id, p]));
  const myDraftedPlayers = [...activeMyIds].map(id => draftPoolById.get(id)).filter(Boolean);
  const rosterNeeds = computeRosterNeeds(countByPosition(myDraftedPlayers));
  const myLineup = buildLineup(myDraftedPlayers);
  const availableRanked = draftPool ? rankAvailable(draftPool, activeDraftedIds, rosterNeeds) : [];
  const availableFiltered = draftPositionFilter === "ALL" ? availableRanked : availableRanked.filter(p => p.position === draftPositionFilter);
  const topRecommendation = availableFiltered[0] || null;
  const draftHistory = draftedIdsOrdered
    .map(id => draftPoolById.get(id))
    .filter(Boolean)
    .map(p => ({ ...p, isMine: activeMyIds.has(p.player_id) }));

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>

      {/* Scoring format for the fantasy tools (the NFL sub-tabs themselves live in app/page.js). */}
      {subTab === "fantasy" && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", padding: "6px 20px 0" }}>
          <div style={{ display: "flex", gap: 2, flexShrink: 0, background: "#12141a", border: "1px solid #242832", borderRadius: 999, padding: 2 }}>
            {[{ id: "PPR", label: "PPR" }, { id: "Half-PPR", label: "Half" }, { id: "Standard", label: "Std" }].map(({ id, label }) => (
              <button key={id} onClick={() => setScoring(id)} style={{
                padding: "5px 9px", fontSize: 10.5, fontWeight: 700, borderRadius: 999, border: "none",
                background: scoring === id ? NFL_ORANGE : "transparent", color: scoring === id ? "#0b0c10" : "#888",
                letterSpacing: 0.2, cursor: "pointer", transition: tokens.transition,
              }}>{label}</button>
            ))}
          </div>
        </div>
      )}

      <div style={{ flex: 1, padding: "14px 20px 84px", display: "flex", flexDirection: "column", gap: 12 }}>

        {/* ── FANTASY TAB ── */}
        {subTab === "fantasy" && (
          <>
            {/* Mode selector */}
            <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 2, borderBottom: `1px solid ${tokens.color.border}` }}>
              {[
                { id: "news",       label: "News" },
                { id: "startSit",   label: "Start/Sit" },
                { id: "trade",      label: "Trade" },
                { id: "ask",        label: "Ask AI" },
                { id: "cheatSheet", label: "Cheat Sheet" },
                { id: "draft",      label: "Draft" },
                { id: "depthChart", label: "Depth Chart" },
                { id: "schedule",   label: "Schedule" },
              ].map(({ id, label }) => (
                <button key={id} onClick={() => setFantasyMode(id)} style={{ ...tabButtonStyle({ active: fantasyMode === id, accent: NFL_ORANGE }), flexShrink: 0 }}>{label}</button>
              ))}
            </div>

            {fantasyMode === "news" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {newsLoading && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
                    <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                    Loading news…
                  </div>
                )}

                {!newsLoading && newsError && (
                  <div style={S.center}>
                    <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load news</div>
                    <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{newsError}</div>
                    <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={loadNews}>Retry</button>
                  </div>
                )}

                {!newsLoading && !newsError && newsData && (() => {
                  const injuryGroups = groupInjuryReport(newsData.injuryReport);
                  const [heroArticle, ...restArticles] = newsData.headlines;
                  return (
                    <>
                      <div>
                        <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>HEADLINES</div>
                        {newsData.headlines.length === 0 ? (
                          <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "20px 16px", textAlign: "center" }}>
                            <div style={{ fontSize: 13, color: "#555" }}>No headlines available right now.</div>
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                            <NewsHeroCard article={heroArticle} />
                            {restArticles.map(a => <NewsHeadlineCard key={a.id || a.link} article={a} />)}
                          </div>
                        )}
                      </div>

                      <div>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                          <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1 }}>
                            INJURY REPORT{newsData.injuryReport.length ? ` · ${newsData.injuryReport.length}` : ""}
                          </div>
                          {injuryGroups.length > 0 && (
                            <div style={{ display: "flex", gap: 5 }}>
                              {injuryGroups.map(g => (
                                <span key={g.sev.key} style={{ fontSize: 9.5, fontWeight: 800, padding: "2px 7px", borderRadius: 999, background: `${g.sev.color}1a`, color: g.sev.color, border: `1px solid ${g.sev.color}55` }}>
                                  {g.players.length} {g.sev.label}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        {newsData.injuryReport.length === 0 ? (
                          <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "20px 16px", textAlign: "center" }}>
                            <div style={{ fontSize: 13, color: "#555" }}>No injury designations reported right now.</div>
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                            {injuryGroups.map(g => (
                              <div key={g.sev.key}>
                                <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1, color: g.sev.color, marginBottom: 6 }}>{g.sev.label}</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                  {g.players.map(p => <InjuryReportRow key={p.player_id} p={p} />)}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
              </div>
            )}

            {fantasyMode === "startSit" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <PlayerSearchInput style={inputStyle} placeholder="Player A (e.g. Justin Jefferson)" value={playerA}
                    onChangeText={setPlayerA} onSelectPlayer={setPlayerAInfo}
                    getAuthHeaders={getAuthHeaders} onEnter={runStartSit} />
                  <div style={{ textAlign: "center", fontSize: 11, color: "#444", fontWeight: 700, letterSpacing: 0.5 }}>VS</div>
                  <PlayerSearchInput style={inputStyle} placeholder="Player B (e.g. CeeDee Lamb)" value={playerB}
                    onChangeText={setPlayerB} onSelectPlayer={setPlayerBInfo}
                    getAuthHeaders={getAuthHeaders} onEnter={runStartSit} />
                </div>
                <button style={orangeBtn(!playerA.trim() || !playerB.trim() || ssLoading)}
                  disabled={!playerA.trim() || !playerB.trim() || ssLoading}
                  onClick={runStartSit}>
                  {ssLoading ? "Analyzing…" : "Get verdict →"}
                </button>
                {ssResult && <VerdictCard result={ssResult} label="START / SIT · NO AI" scoring={scoring} />}
              </div>
            )}

            {fantasyMode === "trade" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div>
                  <div style={{ fontSize: 11, color: "#555", marginBottom: 6, letterSpacing: 0.5 }}>I'M GIVING</div>
                  <PlayerMultiSearch style={inputStyle} placeholder="Search a player to add…" players={tradeGiveInfos}
                    onChange={setTradeGiveInfos} getAuthHeaders={getAuthHeaders} onEnter={runTrade} />
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "#555", marginBottom: 6, letterSpacing: 0.5 }}>I'M GETTING</div>
                  <PlayerMultiSearch style={inputStyle} placeholder="Search a player to add…" players={tradeGetInfos}
                    onChange={setTradeGetInfos} getAuthHeaders={getAuthHeaders} onEnter={runTrade} />
                </div>
                <button style={orangeBtn(!tradeGiveInfos.length || !tradeGetInfos.length || tradeLoading)}
                  disabled={!tradeGiveInfos.length || !tradeGetInfos.length || tradeLoading}
                  onClick={runTrade}>
                  {tradeLoading ? "Analyzing…" : "Analyze trade →"}
                </button>
                {tradeResult && <VerdictCard result={tradeResult} label="TRADE ANALYSIS" scoring={scoring} />}
              </div>
            )}

            {fantasyMode === "ask" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <textarea style={{ ...inputStyle, minHeight: 80, resize: "vertical", fontFamily: "inherit" }}
                  placeholder="e.g. Who should I stream at flex this week? My WR1 is out."
                  value={askQ} onChange={e => setAskQ(e.target.value)} />
                <button style={orangeBtn(!askQ.trim() || askLoading)}
                  disabled={!askQ.trim() || askLoading}
                  onClick={runAsk}>
                  {askLoading ? "Thinking…" : "Ask →"}
                </button>
                {askResult && (
                  <div style={{ background: "#15171d", border: `1px solid rgba(217,117,74,0.25)`, borderRadius: 14, padding: 16 }}>
                    <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 1.5, marginBottom: 8 }}>AI VERDICT · {scoring}</div>
                    <div style={{ fontSize: 13, color: "#ccc", lineHeight: 1.7, whiteSpace: "pre-wrap" }}>{askResult}</div>
                  </div>
                )}
              </div>
            )}

            {fantasyMode === "cheatSheet" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <button onClick={() => setFiltersOpen(o => !o)}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
                    background: "#15171d", border: `1px solid ${filtersOpen ? NFL_ORANGE : "#242832"}`,
                    borderRadius: 10, padding: "8px 12px", color: "#fff", fontSize: 13, fontWeight: 600,
                    cursor: "pointer", width: "100%",
                  }}>
                  <span>Filters{cheatSheetFilterSummary ? ` · ${cheatSheetFilterSummary}` : ""}</span>
                  <span style={{ color: NFL_ORANGE, fontSize: 11, transform: filtersOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>▾</span>
                </button>

                {filtersOpen && (
                  <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                    <div>
                      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 6 }}>POSITION</div>
                      <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                        {["ALL", "QB", "RB", "WR", "TE"].map(pos => (
                          <button key={pos} onClick={() => setPositionFilter(pos)}
                            style={{ ...tabButtonStyle({ active: positionFilter === pos, accent: NFL_ORANGE }), flexShrink: 0, padding: "6px 14px" }}>
                            {pos}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 6 }}>SIGNAL</div>
                      <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                        {SIGNAL_FILTERS.map(({ id, label }) => (
                          <button key={id} onClick={() => setSignalFilter(id)}
                            style={{ ...tabButtonStyle({ active: signalFilter === id, accent: NFL_ORANGE }), flexShrink: 0, padding: "5px 12px", fontSize: 11 }}>
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {cheatSheetLoading && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
                    <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                    Loading rankings…
                  </div>
                )}

                {!cheatSheetLoading && cheatSheetError && (
                  <div style={S.center}>
                    <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load rankings</div>
                    <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{cheatSheetError}</div>
                    <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={loadCheatSheet}>Retry</button>
                  </div>
                )}

                {!cheatSheetLoading && !cheatSheetError && cheatSheet?.length === 0 && (
                  <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                    <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No rankings yet</div>
                    <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>Draft rankings refresh weekly as the season approaches. Check back soon.</div>
                  </div>
                )}

                {!cheatSheetLoading && !cheatSheetError && cheatSheet?.length > 0 && filteredCheatSheet?.length === 0 && (
                  <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                    <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No players match this filter</div>
                    <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>
                      {(signalFilter === "REGRESSION" || signalFilter === "CHANGE")
                        ? "This signal needs real in-season games — it fills in once Week 1 kicks off. Try a different signal or switch back to All for now."
                        : "Try a different signal or switch back to All."}
                    </div>
                  </div>
                )}

                {!cheatSheetLoading && !cheatSheetError && filteredCheatSheet?.length > 0 && (
                  positionFilter === "ALL"
                    ? <DraftBoardGrid players={filteredCheatSheet} />
                    : <DraftBoardColumn players={filteredCheatSheet} />
                )}
              </div>
            )}

            {/* ── Draft Assistant ── on-the-clock draft-day tool: filters the
                Cheat Sheet down to what's still on the board, re-sorts by
                roster need (lib/nfl-fantasy/draft-assistant.js) instead of
                raw rank, and (Sleeper Sync mode) tracks whose turn it is in
                a real live draft. */}
            {fantasyMode === "draft" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", gap: 6, justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ display: "flex", gap: 6 }}>
                    {[{ id: "manual", label: "Manual Tracker" }, { id: "sleeper", label: "Sleeper Sync" }].map(({ id, label }) => (
                      <button key={id} onClick={() => setDraftMode(id)}
                        style={{ ...tabButtonStyle({ active: draftMode === id, accent: NFL_ORANGE }), flexShrink: 0 }}>
                        {label}
                      </button>
                    ))}
                  </div>
                  {draftMode === "manual" && draftedIds.size > 0 && (
                    <button onClick={resetDraft} style={{ background: "none", border: "1px solid #333", borderRadius: 8, color: "#888", fontSize: 11, padding: "6px 10px", cursor: "pointer", flexShrink: 0 }}>
                      Reset Draft
                    </button>
                  )}
                </div>

                <SavedTeamsPanel teams={savedTeams} loading={savedTeamsLoading} activeTeamId={activeTeamId} busyId={teamActionBusy}
                  onSave={saveCurrentTeam} onSaveAsNew={saveTeamAsNew} onLoad={loadSavedTeam} onDelete={deleteSavedTeam} onShare={shareSavedTeam} />

                {draftMode === "sleeper" && (
                  <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <input value={sleeperUsernameInput} onChange={e => setSleeperUsernameInput(e.target.value)}
                        placeholder="Your Sleeper username" style={{ ...inputStyle, flex: 1 }} />
                      {(sleeperDraftIdInput || sleeperUsernameInput) && (
                        <button onClick={clearSleeperSync} style={{ background: "none", border: "1px solid #333", borderRadius: 8, color: "#888", fontSize: 11, padding: "9px 10px", cursor: "pointer", flexShrink: 0, whiteSpace: "nowrap" }}>
                          Change Draft
                        </button>
                      )}
                    </div>

                    {sleeperDraftsLoading && <div style={{ fontSize: 12, color: "#555" }}>Looking up your drafts…</div>}
                    {sleeperDraftsError && <div style={{ fontSize: 12, color: "#D9645C" }}>{sleeperDraftsError}</div>}
                    {sleeperDraftsList?.length === 0 && (
                      <div style={{ fontSize: 12, color: "#555" }}>No drafts found for this username this season — paste a draft ID/URL below instead.</div>
                    )}
                    {/* Doubles as "pick your draft" (nothing selected yet) and
                        "switch draft" (a second league drafting the same
                        week) — always a live read from Sleeper, so a newly
                        created draft shows up here without this app having
                        to store anything about it itself. */}
                    {sleeperDraftsList?.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        {sleeperDraftsList.map(d => {
                          const active = parseSleeperDraftId(sleeperDraftIdInput) === d.draftId;
                          const statusLabel = d.status === "drafting" ? "Live" : d.status === "complete" ? "Final" : "Not started";
                          const statusColor = d.status === "drafting" ? "#2FBF71" : d.status === "complete" ? "#666" : "#D6B23D";
                          return (
                            <button key={d.draftId} onClick={() => {
                              // A slot override — or an "already on the clock" flag — from
                              // a previously-synced draft must not silently carry over: the
                              // override would resolve immediately (no slotUnresolved
                              // warning) and attribute this new draft's picks to the wrong
                              // slot, and a stale onClockRef would suppress a real, first
                              // on-the-clock alert for this draft.
                              if (!active) { setSleeperSlotOverride(""); setSleeperState(null); sleeperOnClockRef.current = false; }
                              setSleeperDraftIdInput(d.draftId);
                            }}
                              style={{
                                display: "flex", alignItems: "center", gap: 8, textAlign: "left",
                                background: active ? "rgba(217,117,74,0.1)" : "#12141a",
                                border: `1px solid ${active ? NFL_ORANGE : "#242832"}`, borderRadius: 8,
                                padding: "8px 10px", cursor: "pointer", color: "#eee", fontSize: 12.5,
                              }}>
                              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: active ? 700 : 500 }}>
                                {d.leagueName || `Draft …${d.draftId.slice(-4)}`}
                              </span>
                              {d.numTeams && <span style={{ color: "#666", fontSize: 11, flexShrink: 0 }}>{d.numTeams} teams</span>}
                              <span style={{ color: statusColor, fontSize: 10.5, fontWeight: 700, flexShrink: 0 }}>{statusLabel}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <input value={sleeperDraftIdInput} onChange={e => setSleeperDraftIdInput(e.target.value)}
                      placeholder="Or paste a draft ID/URL directly" style={{ ...inputStyle, fontSize: 12 }} />

                    {/* Only surfaced once auto-detection has actually failed
                        for this username/draft — a numeric slot field up
                        front is exactly the manual step this is meant to
                        remove. */}
                    {(sleeperState?.slotUnresolved || sleeperState?.usernameNotFound) && (
                      <input value={sleeperSlotOverride} onChange={e => setSleeperSlotOverride(e.target.value.replace(/\D/g, ""))}
                        placeholder="Couldn’t auto-detect your slot — enter it manually (e.g. 4)" style={inputStyle} />
                    )}
                    {sleeperError && <div style={{ fontSize: 12, color: "#D9645C" }}>{sleeperError}</div>}
                    {!sleeperError && sleeperState?.usernameNotFound && (
                      <div style={{ fontSize: 12, color: "#D9645C" }}>Couldn’t find a Sleeper user named “{sleeperUsernameInput}” — double-check the spelling.</div>
                    )}
                    {sleeperLoading && !sleeperState && <div style={{ fontSize: 12, color: "#555" }}>Syncing with Sleeper…</div>}
                    {sleeperState?.resolvedUsername && sleeperState?.mySlot != null && (
                      <div style={{ fontSize: 12, color: "#2FBF71" }}>Synced as {sleeperState.resolvedUsername} — Slot {sleeperState.mySlot}</div>
                    )}

                    <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, color: "#888", cursor: "pointer", marginTop: 2 }}>
                      <input type="checkbox" checked={sleeperNotify} onChange={toggleSleeperNotify} style={{ accentColor: NFL_ORANGE }} />
                      Notify me (sound + alert) when I’m on the clock
                    </label>
                  </div>
                )}

                {draftMode === "sleeper" && sleeperState && (
                  <div style={{
                    borderRadius: 12, padding: "12px 14px", textAlign: "center", fontWeight: 800, fontSize: 13,
                    background: sleeperState.onTheClock ? "rgba(47,191,113,0.12)" : "#15171d",
                    border: `1px solid ${sleeperState.onTheClock ? "#2FBF71" : "#242832"}`,
                    color: sleeperState.onTheClock ? "#2FBF71" : "#888",
                    display: "flex", flexDirection: "column", alignItems: "center", gap: 4,
                  }}>
                    {sleeperState.status !== "complete" && <DraftClock deadline={sleeperState.pickDeadline} />}
                    <div>
                      {sleeperState.status === "complete"
                        ? "✅ Draft complete"
                        : sleeperState.onTheClock
                          ? `🚨 YOU'RE ON THE CLOCK — Round ${sleeperState.round}, Pick ${sleeperState.currentPickNo}`
                          : sleeperState.picksUntilYou != null
                            ? `${sleeperState.picksUntilYou} pick${sleeperState.picksUntilYou === 1 ? "" : "s"} until you're on the clock · Round ${sleeperState.round}, Pick ${sleeperState.currentPickNo} now`
                            : `Round ${sleeperState.round}, Pick ${sleeperState.currentPickNo} · enter your Sleeper username above to track your turn`}
                    </div>
                  </div>
                )}

                {draftPoolLoading && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
                    <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                    Loading player pool…
                  </div>
                )}

                {!draftPoolLoading && draftPoolError && (
                  <div style={S.center}>
                    <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load rankings</div>
                    <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{draftPoolError}</div>
                    <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={loadDraftPool}>Retry</button>
                  </div>
                )}

                {!draftPoolLoading && !draftPoolError && draftPool?.length === 0 && (
                  <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                    <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No rankings yet</div>
                    <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>Draft rankings refresh weekly as the season approaches. Check back soon.</div>
                  </div>
                )}

                {!draftPoolLoading && !draftPoolError && draftPool?.length > 0 && (
                  <>
                    {topRecommendation && (
                      <div style={{ background: "linear-gradient(135deg, rgba(217,117,74,0.14), #15171d)", border: `1px solid ${NFL_ORANGE}55`, borderRadius: 14, padding: 14 }}>
                        <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 800, letterSpacing: 1.2, marginBottom: 6 }}>TOP RECOMMENDATION</div>
                        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 18, fontWeight: 800 }}>{topRecommendation.name}</span>
                          <span style={{ fontSize: 12, color: "#888" }}>{topRecommendation.position} · {topRecommendation.team || "FA"} · Rank {topRecommendation.rank_overall}</span>
                          {topRecommendation.lastInTier && (
                            <span style={{ fontSize: 9.5, fontWeight: 800, padding: "2px 7px", borderRadius: 999, background: "rgba(214,178,61,0.12)", color: "#D6B23D", border: "1px solid rgba(214,178,61,0.4)" }}>
                              LAST IN TIER
                            </span>
                          )}
                        </div>
                        {topRecommendation.needSlots > 0 && (
                          <div style={{ fontSize: 12, color: "#2FBF71", marginTop: 6 }}>Fills a starting need at {topRecommendation.position}</div>
                        )}
                        {draftMode === "manual" && (
                          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                            <button onClick={() => markMine(topRecommendation.player_id)}
                              style={{ background: NFL_ORANGE, border: "none", borderRadius: 8, color: "#0b0c10", fontSize: 12, fontWeight: 700, padding: "8px 14px", cursor: "pointer" }}>
                              Draft to My Team
                            </button>
                            <button onClick={() => markTaken(topRecommendation.player_id)}
                              style={{ background: "#12141a", border: "1px solid #333", borderRadius: 8, color: "#888", fontSize: 12, padding: "8px 14px", cursor: "pointer" }}>
                              Someone Else Took It
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 12, padding: 12 }}>
                      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>MY ROSTER</div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {["QB", "RB", "WR", "TE"].map(pos => {
                          const have = myDraftedPlayers.filter(p => p.position === pos).length;
                          const need = rosterNeeds[pos] || 0;
                          return (
                            <div key={pos} style={{ background: "#12141a", border: `1px solid ${need > 0 ? "#D6B23D55" : "#242832"}`, borderRadius: 10, padding: "8px 12px", minWidth: 66, textAlign: "center" }}>
                              <div style={{ fontSize: 10, color: POSITION_ACCENT[pos], fontWeight: 800 }}>{pos}</div>
                              <div style={{ fontSize: 16, fontWeight: 800, color: "#fff", marginTop: 2 }}>{have}</div>
                              {need > 0 && <div style={{ fontSize: 9.5, color: "#D6B23D", marginTop: 2 }}>need {need}</div>}
                            </div>
                          );
                        })}
                        {/* FLEX_DEFICIT counts every RB/WR/TE slot including
                            the starters already broken out above, so it
                            double-counts if shown raw (e.g. reads "need 6"
                            on an empty roster that also shows RB need 2 / WR
                            need 2 / TE need 1). Subtracting those position
                            needs back out leaves just the shared flex
                            spot(s) still unfilled once the position minimums
                            themselves are met. */}
                        {(() => {
                          const flexOnly = Math.max(0, rosterNeeds.FLEX_DEFICIT - rosterNeeds.RB - rosterNeeds.WR - rosterNeeds.TE);
                          return flexOnly > 0 && (
                            <div style={{ background: "#12141a", border: "1px solid #D6B23D55", borderRadius: 10, padding: "8px 12px", minWidth: 66, textAlign: "center" }}>
                              <div style={{ fontSize: 10, color: "#888", fontWeight: 800 }}>FLEX</div>
                              <div style={{ fontSize: 16, fontWeight: 800, color: "#fff", marginTop: 2 }}>—</div>
                              <div style={{ fontSize: 9.5, color: "#D6B23D", marginTop: 2 }}>need {flexOnly}</div>
                            </div>
                          );
                        })()}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                      {["ALL", "QB", "RB", "WR", "TE"].map(pos => (
                        <button key={pos} onClick={() => setDraftPositionFilter(pos)}
                          style={{ ...tabButtonStyle({ active: draftPositionFilter === pos, accent: NFL_ORANGE }), flexShrink: 0, padding: "6px 14px" }}>
                          {pos}
                        </button>
                      ))}
                    </div>

                    <div>
                      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>BEST AVAILABLE</div>
                      {/* skillPositionUnmatched (app/api/nfl/fantasy/draft)
                          counts picks Sleeper reports as a QB/RB/WR/TE that
                          couldn't be bridged to a ranked player_id — those
                          picks are real but can't be removed from this list,
                          so say so rather than let the board silently drift
                          out of sync with the actual draft. */}
                      {draftMode === "sleeper" && sleeperState?.skillPositionUnmatched > 0 && (
                        <div style={{ fontSize: 11.5, color: "#D6B23D", background: "rgba(214,178,61,0.08)", border: "1px solid rgba(214,178,61,0.3)", borderRadius: 8, padding: "6px 10px", marginBottom: 8 }}>
                          {sleeperState.skillPositionUnmatched} recent pick{sleeperState.skillPositionUnmatched === 1 ? "" : "s"} couldn’t be matched to a ranked player and may still show as available.
                        </div>
                      )}
                      {availableFiltered.length === 0 ? (
                        <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "20px 16px", textAlign: "center", color: "#555", fontSize: 13 }}>
                          No players left at this position.
                        </div>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          {availableFiltered.slice(0, 60).map(p => (
                            <DraftAssistantRow key={p.player_id} p={p} mode={draftMode}
                              onMine={() => markMine(p.player_id)} onTaken={() => markTaken(p.player_id)} />
                          ))}
                        </div>
                      )}
                    </div>

                    <MyTeamLineup starters={myLineup.starters} bench={myLineup.bench} />

                    <div>
                      <div style={{ fontSize: 10, color: "#555", fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>RECENT PICKS</div>
                      <DraftHistoryList drafted={draftHistory} mode={draftMode} onUndo={undoPick} />
                    </div>
                  </>
                )}
              </div>
            )}

            {fantasyMode === "depthChart" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {depthChartTeam && (
                  <TeamSwitchBar team={depthChartTeam} accent={NFL_ORANGE}
                    onChange={() => { setDepthChartTeam(null); setDepthChart(null); setDepthChartError(null); }} />
                )}
                {!depthChartTeam && (
                  <TeamPicker getAuthHeaders={getAuthHeaders} accent={NFL_ORANGE} onSelect={setDepthChartTeam} />
                )}

                {depthChartTeam && depthChartLoading && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
                    <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                    Loading depth chart…
                  </div>
                )}
                {depthChartTeam && !depthChartLoading && depthChartError && (
                  <div style={S.center}>
                    <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load depth chart</div>
                    <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{depthChartError}</div>
                    <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={() => loadDepthChart(depthChartTeam)}>Retry</button>
                  </div>
                )}
                {depthChartTeam && !depthChartLoading && !depthChartError && depthChart && (
                  depthChart.positions.length === 0 ? (
                    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No depth chart yet</div>
                      <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>Check back once the team's depth chart is posted.</div>
                    </div>
                  ) : (
                    <DepthChartField positions={depthChart.positions} accent={NFL_ORANGE} />
                  )
                )}
              </div>
            )}

            {fantasyMode === "schedule" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {scheduleTeam && (
                  <TeamSwitchBar team={scheduleTeam} accent={NFL_ORANGE}
                    onChange={() => { setScheduleTeam(null); setTeamSchedule(null); setScheduleError(null); }} />
                )}
                {!scheduleTeam && (
                  <TeamPicker getAuthHeaders={getAuthHeaders} accent={NFL_ORANGE} onSelect={setScheduleTeam} />
                )}

                {scheduleTeam && scheduleLoading && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13, padding: "20px 0" }}>
                    <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                    Loading schedule…
                  </div>
                )}
                {scheduleTeam && !scheduleLoading && scheduleError && (
                  <div style={S.center}>
                    <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load schedule</div>
                    <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{scheduleError}</div>
                    <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={() => loadTeamSchedule(scheduleTeam)}>Retry</button>
                  </div>
                )}
                {scheduleTeam && !scheduleLoading && !scheduleError && teamSchedule && (
                  teamSchedule.games.length === 0 ? (
                    <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No schedule yet</div>
                      <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>Check back once the season schedule is released.</div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      {teamSchedule.games.map((g, i) => {
                        // g.spread is the home team's line; flip it to this
                        // team's perspective so a road favorite still reads
                        // as negative (matches how bettors actually talk
                        // about "our" number regardless of home/away).
                        const thisSpread = g.spread != null ? (g.isHome ? g.spread : -g.spread) : null;
                        const resultColor = g.result === "W" ? "#2FBF71" : g.result === "L" ? "#D9645C" : "#888";
                        const resultBg = g.result === "W" ? "rgba(47,191,113,0.12)" : g.result === "L" ? "rgba(217,100,92,0.12)" : "rgba(136,136,136,0.12)";
                        return (
                          <div key={g.week} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderTop: i > 0 ? `1px solid ${tokens.color.border}` : "none" }}>
                            <span style={{ width: 30, flexShrink: 0, fontFamily: tokens.font.mono, fontSize: 11, color: "#555" }}>W{g.week}</span>
                            {g.bye ? (
                              <span style={{ fontSize: 13, color: "#555", fontStyle: "italic" }}>BYE WEEK</span>
                            ) : (
                              <>
                                <TeamLogo team={g.opponent} sport="nfl" size={22} />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{ fontSize: 13, color: "#eee", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {g.isHome ? "vs" : "@"} {g.opponent}
                                  </div>
                                  {(g.venue || g.network) && (
                                    <div style={{ fontSize: 10.5, color: "#666", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                      {[g.venue, g.network].filter(Boolean).join(" · ")}
                                    </div>
                                  )}
                                </div>
                                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 3, flexShrink: 0 }}>
                                  {g.status === "Final" ? (
                                    <>
                                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                        <span style={{ fontSize: 9.5, fontWeight: 800, padding: "2px 6px", borderRadius: 5, background: resultBg, color: resultColor }}>{g.result}</span>
                                        <span style={{ fontFamily: tokens.font.mono, fontSize: 12, color: "#888" }}>
                                          {g.isHome ? `${g.homeScore}-${g.awayScore}` : `${g.awayScore}-${g.homeScore}`}
                                        </span>
                                      </div>
                                      {g.recordAfter && <span style={{ fontSize: 10, color: "#555", fontFamily: tokens.font.mono }}>{g.recordAfter}</span>}
                                    </>
                                  ) : (
                                    <>
                                      <span style={{ fontSize: 11, color: "#999" }}>
                                        {g.commenceTime
                                          ? new Date(g.commenceTime).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
                                          : ""}
                                      </span>
                                      {thisSpread != null || g.total != null ? (
                                        <span style={{ fontSize: 10.5, color: NFL_ORANGE, fontFamily: tokens.font.mono }}>
                                          {thisSpread != null && (thisSpread > 0 ? `+${thisSpread}` : thisSpread)}
                                          {thisSpread != null && g.total != null ? " · " : ""}
                                          {g.total != null && `O/U ${g.total}`}
                                        </span>
                                      ) : (
                                        <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: 0.3, color: "#555", background: "#1c1f26", border: "1px solid #242832", borderRadius: 999, padding: "2px 7px" }}>
                                          LINE NOT POSTED YET
                                        </span>
                                      )}
                                    </>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )
                )}
              </div>
            )}
          </>
        )}

        {subTab === "picks" && <PropEdgesCard />}

        {/* ── PICKS TAB — non-Pro: odds teaser ── */}
        {subTab === "picks" && !isPro && (
          <>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 7, background: "rgba(217,117,74,0.06)", border: "1px solid rgba(217,117,74,0.2)", borderRadius: 30, padding: "4px 12px", alignSelf: "flex-start" }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: NFL_ORANGE, display: "inline-block", animation: "pulse 1.5s ease-in-out infinite" }} />
              <span style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 1.5 }}>LIVE ODDS · NFL</span>
            </div>

            {nflGames === null && !nflLoading && (
              <button style={orangeBtn(false)} onClick={loadOdds}>Load NFL odds →</button>
            )}
            {nflLoading && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, color: "#555", fontSize: 13 }}>
                <div style={{ width: 18, height: 18, border: "2px solid #2b2f3a", borderTopColor: NFL_ORANGE, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                Loading odds…
              </div>
            )}
            {nflMsg && <div style={{ fontSize: 12, color: "#555", textAlign: "center" }}>{nflMsg}</div>}
            {nflGames !== null && nflGames.length === 0 && !nflMsg && (
              <div style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: "28px 16px", textAlign: "center" }}>
                <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>No games on the board</div>
                <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>NFL odds will appear here during preseason and the regular season. Check back in August.</div>
              </div>
            )}
            {nflGames?.map(g => (
              <div key={g.id} style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 14, padding: 14, animation: "fadeUp 0.3s ease" }}>
                <div style={{ fontSize: 11, color: "#555", marginBottom: 8 }}>{fmtGameTime(g.commenceTime)}</div>
                <div style={{ fontFamily: tokens.font.mono, fontSize: 15, fontWeight: 700, marginBottom: 12 }}>
                  <TeamMatchupLink sport="nfl" awayTeam={g.awayTeam} homeTeam={g.homeTeam} onPick={onTeamClick} />
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  {[
                    { label: "ML", away: fmtOdds(g.awayOdds), home: fmtOdds(g.homeOdds) },
                    { label: `SPREAD (${g.spread > 0 ? "+" : ""}${g.spread ?? "—"})`, away: fmtOdds(g.awaySpreadOdds), home: fmtOdds(g.homeSpreadOdds) },
                    { label: `TOTAL (${g.total ?? "—"})`, away: `O ${fmtOdds(g.overOdds)}`, home: `U ${fmtOdds(g.underOdds)}` },
                  ].map(({ label, away, home }) => (
                    <div key={label} style={{ background: "#10131a", border: "1px solid #242832", borderRadius: 10, padding: "10px 10px" }}>
                      <div style={{ fontSize: 9, color: "#444", fontWeight: 700, letterSpacing: 1, marginBottom: 6 }}>{label}</div>
                      <div style={{ fontFamily: tokens.font.mono, fontSize: 12, color: "#888", marginBottom: 2 }}>{away}</div>
                      <div style={{ fontFamily: tokens.font.mono, fontSize: 12, color: "#888" }}>{home}</div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {nflGames !== null && nflGames.length > 0 && (
              <button style={{ ...orangeBtn(false), marginTop: 4, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }} onClick={loadOdds}><RefreshIcon size={13} /> Refresh</button>
            )}
            <div style={{ background: "#10131a", border: "1px solid #242832", borderRadius: 14, padding: "16px" }}>
              <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 2, marginBottom: 8 }}>MODEL PICKS</div>
              <div style={{ fontSize: 13, color: "#555", lineHeight: 1.6 }}>
                Spread, moneyline, and total picks with BET/PASS/TRAP verdicts are live now — generated weekly by the same model pipeline as MLB.
              </div>
              <button style={{ ...S.saveBtn, marginTop: 12, background: "#2FBF71", color: "#000", borderColor: "#2FBF71" }} onClick={() => setUpgradeModal(true)}>Upgrade to Pro</button>
            </div>
          </>
        )}

        {/* ── PICKS TAB — Pro: real model picks ── */}
        {subTab === "picks" && isPro && (
          nflPicks === null ? (
            <div style={S.center}>
              <div style={S.spinner} />
              <div style={{ color: "#777", fontSize: 13, marginTop: 12 }}>Analyzing {fmtDateLabel(selectedDate)}'s games…</div>
            </div>
          ) : nflPicksError ? (
            <div style={S.center}>
              <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>Could not load games</div>
              <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>{nflPicksError}</div>
              <button style={{ ...S.saveBtn, marginTop: 14 }} onClick={() => fetchNflPicks(selectedDate, true)}>Retry</button>
            </div>
          ) : nflPicks.length === 0 ? (
            <div style={S.center}>
              <div style={{ color: "#fff", fontWeight: 700, marginTop: 8 }}>No games found</div>
              <div style={{ color: "#777", fontSize: 13, marginTop: 4 }}>Try a different date</div>
            </div>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 0", borderBottom: "1px solid #1c1f26", marginBottom: 4 }}>
                <span style={{ fontSize: 11, color: "#777" }}>{nflPicks.length} picks</span>
                <span style={{ fontSize: 11, color: "#2FBF71" }}>{nflPicks.filter(p => p.isBet).length} BET</span>
                <span style={{ fontSize: 11, color: "#555" }}>{nflPicks.filter(p => !p.isBet).length} PASS</span>
                <button style={{ ...iconButtonStyle({}), marginLeft: "auto" }} onClick={() => fetchNflPicks(selectedDate, true)} title="Refresh picks"><RefreshIcon size={14} /></button>
                {isAdmin && (
                  <button
                    style={{ ...iconButtonStyle({ active: nflGenerating }), fontSize: 11 }}
                    onClick={generateNflPicks}
                    disabled={nflGenerating}
                    title="Force-generate NFL picks for this date"
                  >{nflGenerating ? "…" : "Gen"}</button>
                )}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 10, alignItems: "start" }}>
              {nflPicks.map(pick => {
                const isBet = pick.isBet;
                const edge = pick.edge || 0;
                const t = TIER[pick.tier?.level] || TIER.Low;
                const isOpen = nflExpanded === pick.id;
                const f = pick.filter;
                const verdict = f?.verdict;
                const pickOdds = pick.marketType === "spread"
                  ? (pick.pick === pick.homeTeam ? pick.homeSpreadOdds : pick.awaySpreadOdds)
                  : pick.marketType === "total"
                  ? (pick.pick === "Over" ? pick.overOdds : pick.underOdds)
                  : (pick.pick === pick.homeTeam ? pick.homeOdds : pick.awayOdds);
                const spreadLine = pick.marketType === "spread" && pick.spread != null
                  ? (pick.pick === pick.homeTeam ? -pick.spread : pick.spread)
                  : null;
                const totalLine = pick.marketType === "total" && pick.total != null ? pick.total : null;
                const isNflSaved = saving[pick.id] === "saved";
                const cardBorder = isOpen ? (isBet ? "#2FBF71" : "#333947") : (isBet ? "rgba(47,191,113,0.25)" : "#242832");

                return (
                  <div key={pick.id} style={{ ...S.card, borderColor: cardBorder, gridColumn: isOpen ? "1 / -1" : undefined, cursor: isOpen ? "default" : "pointer" }} onClick={isOpen ? undefined : () => setNflExpanded(pick.id)}>
                  {(() => {
                    const badgeRow = (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                        <span style={{
                          fontSize: 11, fontWeight: 800, padding: "3px 10px", borderRadius: 999, letterSpacing: 1.5,
                          background: verdict === "TRAP" ? "rgba(217,100,92,0.1)" : isBet ? "rgba(47,191,113,0.08)" : "rgba(50,50,50,0.5)",
                          color: verdict === "TRAP" ? "#D9645C" : isBet ? "#2FBF71" : "#3d424f",
                          border: `1px solid ${verdict === "TRAP" ? "rgba(217,100,92,0.3)" : isBet ? "rgba(47,191,113,0.2)" : "#2b2f3a"}`,
                        }}>
                          {verdict === "TRAP" ? "TRAP" : isBet ? "BET" : "PASS"}
                        </span>
                        <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 999, background: "#181b22", color: "#888", letterSpacing: 0.5 }}>
                          {pick.marketType === "spread" ? "SPREAD" : pick.marketType === "total" ? "TOTAL" : "MONEYLINE"}
                        </span>
                      </div>
                    );
                    const matchupEl = <TeamMatchupLink sport="nfl" awayTeam={pick.awayTeam} homeTeam={pick.homeTeam} awayLabel={pick.awayTeam?.split(" ").pop()} homeLabel={pick.homeTeam?.split(" ").pop()} onPick={onTeamClick} />;
                    const saveBtnEl = (
                      <button
                        style={{ ...S.saveBtn, background: isNflSaved ? "#2FBF71" : "transparent", color: isNflSaved ? "#000" : "#2FBF71", borderColor: "#2FBF71", flexShrink: 0 }}
                        onClick={(e) => { e.stopPropagation(); savePick(pick, "nfl"); }}
                      >
                        {isNflSaved ? <><CheckIcon size={12} /> Saved</> : "+ Save"}
                      </button>
                    );

                    return !isOpen ? (
                      <>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          {badgeRow}
                          {saveBtnEl}
                        </div>
                        <div style={{ ...S.cardMatchup, marginTop: 6 }}>{matchupEl}</div>
                      </>
                    ) : (
                    <div style={S.cardTop}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {badgeRow}
                        <div style={S.cardMatchup}>{matchupEl}</div>
                        <div style={S.cardMeta}>
                          {fmtGameTime(pick.commenceTime)}
                          {pick.pick && <> · Take{" "}
                            <span style={{ color: isBet ? "#2FBF71" : "#aaa", fontWeight: 700 }}>
                              {pick.pick?.split(" ").pop()}
                              {spreadLine != null ? ` ${spreadLine > 0 ? "+" : ""}${spreadLine}` : ""}
                              {totalLine != null ? ` ${totalLine}` : ""}
                            </span>
                          </>}
                          {pickOdds != null && <span style={{ color: "#888", fontFamily: tokens.font.mono }}> · {fmtOdds(pickOdds)}</span>}
                        </div>
                        {(!pick.marketType || pick.marketType === "moneyline") && (
                          <WinPctRow homeTeam={pick.homeTeam} awayTeam={pick.awayTeam} homeOdds={pick.homeOdds} awayOdds={pick.awayOdds} />
                        )}
                        <div style={{ marginTop: 7, display: "flex", alignItems: "center", gap: 7 }}>
                          <div style={{ flex: 1, height: 3, background: "#181b22", borderRadius: 2 }}>
                            <div style={{ height: "100%", borderRadius: 2, width: `${Math.min(100, edge * 6)}%`, background: isBet ? t.color : "#2b2f3a", transition: "width 0.5s ease" }} />
                          </div>
                          {f && <span style={{ fontSize: 10, color: isBet ? t.color : "#3d424f", fontFamily: tokens.font.mono, flexShrink: 0 }}>{edge.toFixed(1)}%</span>}
                        </div>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end", flexShrink: 0 }}>
                        {saveBtnEl}
                        <button
                          style={{ ...S.expandBtn, borderColor: isOpen ? (isBet ? "#2FBF71" : "#444") : "#2b2f3a", color: isOpen ? (isBet ? "#2FBF71" : "#444") : "#3d424f" }}
                          onClick={() => setNflExpanded(isOpen ? null : pick.id)}
                        >
                          {isOpen ? "▲" : "▼"}
                        </button>
                      </div>
                    </div>
                    );
                  })()}
                    {isOpen && f && (
                      <div style={{ animation: "fadeUp 0.2s ease" }}>
                        <div style={S.pitchRow}>
                          <div style={S.pitchBox}>
                            <div style={{ ...S.pitchLabel, display: "flex", alignItems: "center", gap: 5 }}>
                              <TeamLogo team={pick.awayTeam} sport="nfl" size={14} /> {pick.awayTeam?.toUpperCase()}
                            </div>
                            <div style={S.pitchName}>{pick.matchup?.away || "stats unavailable"}</div>
                          </div>
                          <div style={S.pitchVs}>VS</div>
                          <div style={{ ...S.pitchBox, textAlign: "right" }}>
                            <div style={{ ...S.pitchLabel, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 5 }}>
                              {pick.homeTeam?.toUpperCase()} <TeamLogo team={pick.homeTeam} sport="nfl" size={14} />
                            </div>
                            <div style={S.pitchName}>{pick.matchup?.home || "stats unavailable"}</div>
                          </div>
                        </div>
                        <div style={S.expDivider} />
                        <div style={S.expSection}>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#888", marginBottom: 4 }}>
                            <span>Confidence</span><span style={{ color: "#ccc", fontFamily: tokens.font.mono }}>{f.confidence}/10</span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#888", marginBottom: advStatsOpen.has(pick.id) ? 4 : 0 }}>
                            <span>Data variance</span><span style={{ color: "#ccc" }}>{f.variance}</span>
                          </div>
                          {advStatsOpen.has(pick.id) ? (
                            <>
                              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#888", marginBottom: 4 }}>
                                <span>Model win prob</span><span style={{ color: "#ccc", fontFamily: tokens.font.mono }}>{f.trueWinProbPct}%</span>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#888", marginBottom: 4 }}>
                                <span>Market implied</span><span style={{ color: "#ccc", fontFamily: tokens.font.mono }}>{f.marketImpliedPct}%</span>
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#888" }}>
                                <span>Uncertainty</span><span style={{ color: "#ccc", fontFamily: tokens.font.mono }}>±{f.uncertaintyPct}%</span>
                              </div>
                            </>
                          ) : (
                            <button
                              onClick={() => setAdvStatsOpen(prev => new Set(prev).add(pick.id))}
                              style={{ background: "none", border: "none", padding: 0, fontSize: 10, color: "#555", letterSpacing: 0.5, cursor: "pointer" }}
                            >
                              + more stats
                            </button>
                          )}
                          {f.failures?.length > 0 && (
                            <div style={{ marginTop: 8, fontSize: 11, color: "#666", lineHeight: 1.5 }}>
                              {f.failures.map((fail, i) => <div key={i}>· {fail}</div>)}
                            </div>
                          )}
                          {(() => {
                            const reasons = translateReasons(f.confidenceReasons, "nfl").slice(0, 5);
                            const pickOdds = pickOddsFor(pick);
                            const betNow = pick.modelProb != null ? shouldBetNow(pickOdds, pick.modelProb / 100) : null;
                            return (
                              <>
                                {reasons.length > 0 && (
                                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(255,255,255,0.06)" }}>
                                    <div style={{ fontSize: 9, color: "#888", letterSpacing: 1, marginBottom: 6 }}>WHY THIS SCORE</div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                      {reasons.map((r, i) => (
                                        <div key={i} style={{ fontSize: 11, color: "#ccc", display: "flex", gap: 6 }}>
                                          <span style={{ color: r.sign === "-" ? "#D9645C" : "#2FBF71", flexShrink: 0 }}>{r.sign === "-" ? "✗" : "✓"}</span>
                                          <span>{r.text}</span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {betNow && (
                                  <div style={{ marginTop: 10, background: "#181b22", borderRadius: 8, padding: "8px 10px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                                    <div style={{ fontSize: 10, color: "#888" }}>
                                      Current <b style={{ color: "#ccc" }}>{fmtOdds(betNow.currentOdds)}</b> · Fair <b style={{ color: "#ccc" }}>{fmtOdds(betNow.fairOdds)}</b>
                                    </div>
                                    <div style={{ fontSize: 11, fontWeight: 700, color: betNow.verdict === "bet" ? "#2FBF71" : "#D6B23D" }}>
                                      {betNow.verdict === "bet" ? "Bet Now" : "Wait"}
                                    </div>
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </>
          )
        )}

        {/* ── RECORD TAB ── */}
        {subTab === "record" && (
          <div style={{ background: "#10131a", border: "1px solid rgba(217,117,74,0.2)", borderRadius: 16, padding: "20px 18px" }}>
            <div style={{ fontSize: 10, color: NFL_ORANGE, fontWeight: 700, letterSpacing: 2, marginBottom: 10 }}>NFL RECORD</div>
            <div style={{ fontFamily: tokens.font.mono, fontSize: 18, fontWeight: 700, marginBottom: 8, lineHeight: 1.2 }}>
              ATS record tracked<br/><span style={{ color: NFL_ORANGE }}>week by week.</span>
            </div>
            <div style={{ fontSize: 13, color: "#555", lineHeight: 1.65 }}>
              {nflRecordLoading ? "Loading…" : (nflRecord?.wins ?? 0) + (nflRecord?.losses ?? 0) > 0
                ? "Every settled BET-tier pick since the model went live, moneyline + spread + total combined."
                : "No settled picks yet — record fills in as this week's games finish."}
            </div>
            <div style={{ marginTop: 20, display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
              {[
                { label: "W-L Record", value: nflRecord ? `${nflRecord.wins ?? 0}-${nflRecord.losses ?? 0}` : null },
                { label: "ATS %",      value: nflRecord?.atsPct != null ? `${nflRecord.atsPct}%` : null },
                { label: "Units",      value: nflRecord?.units != null ? `${nflRecord.units >= 0 ? "+" : ""}${nflRecord.units}` : null },
              ].map(({ label, value }) => (
                <div key={label} style={{ background: "#15171d", border: "1px solid #242832", borderRadius: 10, padding: "14px 10px", textAlign: "center" }}>
                  <div style={{ fontFamily: tokens.font.mono, fontSize: 18, fontWeight: 700, color: value != null ? "#fff" : "#2b2f3a" }}>{value ?? "—"}</div>
                  <div style={{ fontSize: 10, color: "#3d424f", marginTop: 4, letterSpacing: 1 }}>{label.toUpperCase()}</div>
                </div>
              ))}
            </div>
          </div>
        )}
        {subTab === "record" && <PropRecordCard record={propRecord} loading={nflRecordLoading} />}

      </div>
    </div>
  );
}
