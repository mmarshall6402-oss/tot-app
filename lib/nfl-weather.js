// Game-time weather for NFL games from Open-Meteo (free, no key, forecasts up to 16 days).
// Domes and retractable roofs return { roof: true }: roofs close in bad weather, so wind and
// rain don't apply. Keyed by the home team's full name (the odds feed's naming). Neutral-site
// games (London, Germany, Brazil...) get the home team's stadium, which is wrong for them.
const STADIUMS = {
  "Arizona Cardinals": [33.5276, -112.2626, true], "Atlanta Falcons": [33.7554, -84.4008, true],
  "Baltimore Ravens": [39.278, -76.6227], "Buffalo Bills": [42.7738, -78.787],
  "Carolina Panthers": [35.2258, -80.8528], "Chicago Bears": [41.8623, -87.6167],
  "Cincinnati Bengals": [39.0954, -84.516], "Cleveland Browns": [41.5061, -81.6995],
  "Dallas Cowboys": [32.7473, -97.0945, true], "Denver Broncos": [39.7439, -105.0201],
  "Detroit Lions": [42.34, -83.0456, true], "Green Bay Packers": [44.5013, -88.0622],
  "Houston Texans": [29.6847, -95.4107, true], "Indianapolis Colts": [39.7601, -86.1639, true],
  "Jacksonville Jaguars": [30.3239, -81.6373], "Kansas City Chiefs": [39.0489, -94.4839],
  "Las Vegas Raiders": [36.0909, -115.1833, true], "Los Angeles Chargers": [33.9535, -118.3392, true],
  "Los Angeles Rams": [33.9535, -118.3392, true], "Miami Dolphins": [25.958, -80.2389],
  "Minnesota Vikings": [44.9737, -93.2575, true], "New England Patriots": [42.0909, -71.2643],
  "New Orleans Saints": [29.9511, -90.0812, true], "New York Giants": [40.8135, -74.0745],
  "New York Jets": [40.8135, -74.0745], "Philadelphia Eagles": [39.9008, -75.1675],
  "Pittsburgh Steelers": [40.4468, -80.0158], "San Francisco 49ers": [37.403, -121.97],
  "Seattle Seahawks": [47.5952, -122.3316], "Tampa Bay Buccaneers": [27.9759, -82.5033],
  "Tennessee Titans": [36.1665, -86.7713], "Washington Commanders": [38.9077, -76.8645],
};
const TTL = 60 * 60 * 1000;
const cache = new Map(); // eventId -> { data, ts }

// { roof: true } | { wind, precipMm, tempF } averaged over the 3 game hours | null.
export async function gameWeather(event) {
  const st = STADIUMS[event?.homeTeam], kick = Date.parse(event?.commenceTime);
  if (!st || !Number.isFinite(kick)) return null;
  if (st[2]) return { roof: true };
  if (kick - Date.now() > 15 * 86_400_000) return null; // beyond the forecast range
  const hit = cache.get(event.id);
  if (hit && Date.now() - hit.ts < TTL) return hit.data;
  try {
    const day = new Date(kick).toISOString().slice(0, 10), end = new Date(kick + 4 * 3600e3).toISOString().slice(0, 10);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${st[0]}&longitude=${st[1]}&hourly=wind_speed_10m,precipitation,temperature_2m` +
      `&wind_speed_unit=mph&temperature_unit=fahrenheit&timezone=UTC&start_date=${day}&end_date=${end}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`open-meteo ${res.status}`);
    const { hourly: h } = await res.json();
    const idx = h.time.map((t, i) => [Date.parse(`${t}Z`), i]).filter(([t]) => t >= kick - 3600e3 && t < kick + 3 * 3600e3).map(([, i]) => i);
    const avg = (k) => idx.reduce((s, i) => s + (h[k][i] ?? 0), 0) / (idx.length || 1);
    const data = idx.length ? { wind: +avg("wind_speed_10m").toFixed(1), precipMm: +avg("precipitation").toFixed(1), tempF: Math.round(avg("temperature_2m")) } : null;
    cache.set(event.id, { data, ts: Date.now() });
    return data;
  } catch (e) {
    console.warn("[nfl-weather]", e.message);
    return null;
  }
}
