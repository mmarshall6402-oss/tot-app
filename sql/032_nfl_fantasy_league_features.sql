-- League Co-Pilot: Sleeper league sync + pbp-derived usage/matchup features.
--
-- Written by the standalone Python feature job (nflreadpy pbp is too heavy for
-- the 300s Vercel cron), read by Next.js. Same posture as sql/028/029: no RLS,
-- every access goes through requireAuth() + service role with an explicit
-- user_id filter.
--
-- Feature tables store COUNTS and SUMS, never shares/averages: a season share
-- is sum(rz_targets)/sum(team_rz_targets), not avg(weekly share). Ratios live
-- in the views below. feature_version is part of every key so changing a
-- bucket cutoff or definition never overwrites rows an old backtest used.
-- Applied via `npm run migrate` (scripts/migrate.js), tracked in schema_migrations.

-- One Sleeper id per player belongs on the crosswalk, not per scoring_format
-- row in nfl_fantasy_rankings (sql/030).
alter table nfl_fantasy_players add column if not exists sleeper_id text;
create unique index if not exists nfl_fantasy_players_sleeper_idx on nfl_fantasy_players (sleeper_id) where sleeper_id is not null;

-- ── Sleeper league sync ─────────────────────────────────────────────────────
create table if not exists nfl_fantasy_leagues (
  league_id        text primary key,     -- Sleeper league_id
  user_id          uuid not null,        -- T|T Picks user who connected it
  sleeper_user_id  text not null,        -- their Sleeper user_id, to find "my" roster
  season           int not null,
  name             text,
  total_rosters    int,
  scoring_settings jsonb,                -- raw Sleeper scoring (rec, bonus_rec_te, ...)
  roster_positions jsonb,
  synced_at        timestamptz not null default now()
);
create index if not exists nfl_fantasy_leagues_user_idx on nfl_fantasy_leagues (user_id, season);

create table if not exists nfl_fantasy_league_rosters (
  league_id   text not null references nfl_fantasy_leagues(league_id) on delete cascade,
  roster_id   int not null,
  owner_id    text,                      -- Sleeper user_id (null = orphan team)
  owner_name  text,
  team_name   text,
  players     text[] not null default '{}',  -- Sleeper player ids; join via nfl_fantasy_players.sleeper_id
  starters    text[] not null default '{}',
  wins        int, losses int, ties int,
  fpts        numeric, fpts_against numeric,
  synced_at   timestamptz not null default now(),
  primary key (league_id, roster_id)
);

create table if not exists nfl_fantasy_league_matchups (
  league_id   text not null references nfl_fantasy_leagues(league_id) on delete cascade,
  week        int not null,
  roster_id   int not null,
  matchup_id  int,                       -- same matchup_id = head-to-head opponents
  points      numeric,
  starters    text[] not null default '{}',
  primary key (league_id, week, roster_id)
);

-- ── Player usage (offense side) ─────────────────────────────────────────────
-- Team denominators are stored per row so a midseason trade splits cleanly by team.
create table if not exists nfl_fantasy_player_usage (
  player_id         text not null,       -- gsis_id
  season            int not null,
  week              int not null,
  feature_version   int not null default 1,
  team              text not null,
  position          text,
  targets           int not null default 0,  team_targets      int not null default 0,
  air_yards         numeric not null default 0, team_air_yards numeric not null default 0,
  rz_targets        int not null default 0,  team_rz_targets   int not null default 0,  -- yardline_100 <= 20
  i10_targets       int not null default 0,  team_i10_targets  int not null default 0,  -- yardline_100 <= 10
  ez_targets        int not null default 0,  team_ez_targets   int not null default 0,  -- air_yards >= yardline_100
  carries           int not null default 0,  team_carries      int not null default 0,
  rz_carries        int not null default 0,  team_rz_carries   int not null default 0,
  i10_carries       int not null default 0,  team_i10_carries  int not null default 0,
  team_rz_trips     int not null default 0,  -- drives reaching the RZ: share without volume lies
  updated_at        timestamptz not null default now(),
  primary key (player_id, season, week, feature_version)
);
create index if not exists nfl_fantasy_player_usage_team_idx on nfl_fantasy_player_usage (season, team, week);

-- ── Pass splits by depth × location (matchup engine) ───────────────────────
-- Same shape on both sides so "where the WR wins" joins straight onto "where
-- the defense leaks". epa_sum, not mean, so weeks aggregate exactly.
create table if not exists nfl_fantasy_receiver_splits (
  player_id       text not null,
  season          int not null,
  week            int not null,
  feature_version int not null default 1,
  depth           text not null check (depth in ('short','mid','deep')),  -- <10 / 10-19 / 20+ air yards
  location        text not null check (location in ('left','middle','right','unknown')),
  targets         int not null default 0,
  receptions      int not null default 0,
  epa_sum         numeric not null default 0,
  yac_sum         numeric not null default 0,
  primary key (player_id, season, week, feature_version, depth, location)
);

create table if not exists nfl_fantasy_defense_splits (
  defteam         text not null,
  season          int not null,
  week            int not null,
  feature_version int not null default 1,
  depth           text not null check (depth in ('short','mid','deep')),
  location        text not null check (location in ('left','middle','right','unknown')),
  targets         int not null default 0,
  receptions      int not null default 0,
  epa_sum         numeric not null default 0,
  yac_sum         numeric not null default 0,
  primary key (defteam, season, week, feature_version, depth, location)
);

-- ── Views: the ratios, computed correctly ──────────────────────────────────
create or replace view nfl_fantasy_player_usage_season as
select
  player_id, season, feature_version,
  (array_agg(team order by week desc))[1]                          as team,  -- current team
  count(*)                                                         as games,
  sum(targets)                                                     as targets,
  sum(targets)::numeric     / nullif(sum(team_targets), 0)         as target_share,
  sum(air_yards)            / nullif(sum(team_air_yards), 0)       as air_yards_share,
  sum(rz_targets)                                                  as rz_targets,
  sum(rz_targets)::numeric  / nullif(sum(team_rz_targets), 0)      as rz_target_share,
  sum(rz_targets)::numeric  / count(*)                             as rz_targets_pg,
  sum(ez_targets)::numeric  / count(*)                             as ez_targets_pg,
  sum(i10_targets)::numeric / nullif(sum(team_i10_targets), 0)     as i10_target_share,
  sum(rz_carries)::numeric  / nullif(sum(team_rz_carries), 0)      as rz_carry_share,
  sum(i10_carries)::numeric / nullif(sum(team_i10_carries), 0)     as i10_carry_share,
  sum(team_rz_trips)::numeric / count(*)                           as team_rz_trips_pg
from nfl_fantasy_player_usage
group by player_id, season, feature_version;

-- leak > 0 = defense allows more EPA/target than league at that depth.
-- Shrunk by n/(n+50) so a 6-week sample can't crown the "worst" deep defense
-- off one blown coverage. Tune k in a new feature_version, not in place.
create or replace view nfl_fantasy_defense_leak as
with d as (
  select defteam, season, feature_version, depth,
         sum(targets) as n, sum(epa_sum) / nullif(sum(targets), 0) as epa_per_tgt
  from nfl_fantasy_defense_splits group by 1, 2, 3, 4
), lg as (
  select season, feature_version, depth, sum(epa_sum) / nullif(sum(targets), 0) as lg_epa
  from nfl_fantasy_defense_splits group by 1, 2, 3
)
select d.*, lg.lg_epa, (d.epa_per_tgt - lg.lg_epa) * d.n / (d.n + 50.0) as leak
from d join lg using (season, feature_version, depth);
