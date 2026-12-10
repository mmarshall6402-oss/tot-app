-- NBA PRA prop engine data (lib/nba-props/engine.js), filled by /api/cron/nba-ingest from balldontlie.
-- nba_player_games: one row per player per game (finished games only). The engine's projection
--   input: minutes + PRA history. Postseason rows are stored but left out of nba_dvp.
-- nba_dvp: defense-vs-position factor per (season, defense, position), rebuilt from scratch each
--   run from that season's regular-season rows. 1.10 = that position scores 10% more PRA per
--   minute vs this defense than league average, already shrunk toward 1 for small samples.
-- nba_player_injuries: balldontlie's current injury report, replaced each run (injury flag).
-- Applied via `npm run migrate` (scripts/migrate.js), tracked in schema_migrations.

create table if not exists nba_player_games (
  player_id   int not null,
  game_id     int not null,
  player_name text,
  pos         text,                  -- G | F | C (primary position), null if unknown
  date        date not null,
  season      int not null,          -- start year: 2026 = 2026-27
  postseason  boolean not null default false,
  team_id     int not null,
  opp_id      int not null,
  is_home     boolean not null,
  min         numeric not null,
  pts         int not null,
  reb         int not null,
  ast         int not null,
  pra         int not null,
  primary key (player_id, game_id)
);
create index if not exists nba_player_games_season_date on nba_player_games (season, date);

create table if not exists nba_dvp (
  season     int not null,
  team_id    int not null,           -- the defense
  pos        text not null,
  minutes    numeric not null,       -- opponent minutes at this position behind the factor
  factor     numeric not null,
  updated_at timestamptz not null default now(),
  primary key (season, team_id, pos)
);

create table if not exists nba_player_injuries (
  player_id   int primary key,
  player_name text,
  team_id     int,
  status      text,                  -- Out | Day-To-Day | ...
  return_date text,
  description text,
  updated_at  timestamptz not null default now()
);

alter table nba_player_games enable row level security;
alter table nba_dvp enable row level security;
alter table nba_player_injuries enable row level security;
