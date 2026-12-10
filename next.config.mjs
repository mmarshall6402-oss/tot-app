/** @type {import('next').NextConfig} */
const nextConfig = {
  /* config options here */
  reactCompiler: true,
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "a.espncdn.com", pathname: "/i/teamlogos/**" },
      { protocol: "https", hostname: "a.espncdn.com", pathname: "/i/headshots/**" },
      { protocol: "https", hostname: "midfield.mlbstatic.com", pathname: "/**" },
      { protocol: "https", hostname: "www.mlbstatic.com", pathname: "/**" },
    ],
  },
  // lib/elo-db.js reads a seed file via a dynamically-constructed path
  // (readFileSync(join(process.cwd(), seedFile))), which Next's file tracer
  // can't statically resolve — it falls back to over-including, dragging the
  // entire data/retrosheet/ corpus (100+ files, tens of MB) and the backtest
  // odds spreadsheet into every route that touches lib/elo-db.js, including
  // app/api/cron/picks (which has nothing to do with backtesting). Only the
  // backtest admin route actually needs that data.
  outputFileTracingExcludes: {
    "/*": ["./data/retrosheet/**/*", "./data/odds/**/*", "./data/nflverse/raw/**/*", "./data/nba/raw/**/*"],
  },
  outputFileTracingIncludes: {
    "/api/admin/backtest": ["./data/retrosheet/**/*", "./data/odds/**/*"],
    // Read via readFileSync in lib/nfl-props/model-store.js — listed so the tracer always ships them.
    "/api/nfl/fantasy": ["./data/nfl-props/model.json"],
    "/api/cron/nfl-prop-projections": ["./data/nfl-props/model.json", "./data/nfl-epa/spread-model.json"],
    "/api/cron/nba-ingest": ["./data/nba-props/model.json"],
    "/api/cron/nfl-prop-edges": ["./data/nfl-props/model.json"],
  },
};

export default nextConfig;
