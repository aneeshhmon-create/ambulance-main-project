// Traffic signals come from OpenStreetMap via the public Overpass API. They are
// fetched in fixed tiles that the map view and the ambulance routes share, so
// each area is requested once per session.
const OVERPASS = "https://overpass-api.de/api/interpreter";
export const MIN_SIGNAL_ZOOM = 14; // below this the area is too large to query politely
const TILE = 0.05; // degrees, about 5.5 km
const RETRY_MS = 20000;

const tiles = new Map(); // "y,x" -> "loading" | "done"
const signals = new Map(); // id -> { id, lat, lng, name, roads }
const listeners = new Set();
let snapshot = { signals: [], loading: false, error: false };
let retryAt = 0;
let chain = Promise.resolve();

function publish(error) {
  snapshot = { signals: [...signals.values()], loading: [...tiles.values()].includes("loading"), error };
  listeners.forEach((fn) => fn());
}

export const subscribeSignals = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const getSignals = () => snapshot;

export const tileOf = (p) => `${Math.floor(p.lat / TILE)},${Math.floor(p.lng / TILE)}`;
export function tilesInBox(south, west, north, east) {
  const out = [];
  for (let y = Math.floor(south / TILE); y <= Math.floor(north / TILE); y++)
    for (let x = Math.floor(west / TILE); x <= Math.floor(east / TILE); x++) out.push(`${y},${x}`);
  return out;
}

/** True once every tile has been loaded, i.e. "no signals" really means none. */
export const tilesReady = (keys) => keys.every((k) => tiles.get(k) === "done");

/** Load any of these tiles that are missing. Safe to call repeatedly. */
export function ensureTiles(keys) {
  if (Date.now() < retryAt) return;
  const missing = [...new Set(keys)].filter((k) => !tiles.has(k));
  if (!missing.length) return;
  missing.forEach((k) => tiles.set(k, "loading"));
  publish(snapshot.error);
  chain = chain.then(() => load(missing)); // one request at a time
}

async function load(keys) {
  const boxes = keys.map((k) => {
    const [y, x] = k.split(",").map(Number);
    const box = [y * TILE, x * TILE, (y + 1) * TILE, (x + 1) * TILE].map((n) => n.toFixed(4));
    return `node["highway"="traffic_signals"](${box.join(",")});`;
  });
  // Also fetch the named roads through each signal: few signals carry a name.
  const query = `[out:json][timeout:25];(${boxes.join("")})->.s;.s out;way(bn.s)["highway"]["name"];out;`;
  try {
    const res = await fetch(OVERPASS, {
      method: "POST",
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Overpass returned ${res.status}`);
    const { elements, remark } = await res.json();
    // Overpass reports a server-side timeout as HTTP 200 plus a remark.
    if (remark) throw new Error(remark);
    const roads = new Map();
    for (const w of elements) {
      if (w.type !== "way") continue;
      const name = w.tags["name:en"] || w.tags.name;
      for (const id of w.nodes) roads.set(id, [...(roads.get(id) || []), name]);
    }
    for (const n of elements) {
      if (n.type !== "node") continue;
      signals.set(n.id, {
        id: n.id, lat: n.lat, lng: n.lon,
        name: n.tags["name:en"] || n.tags.name || null,
        roads: [...new Set(roads.get(n.id) || [])],
      });
    }
    keys.forEach((k) => tiles.set(k, "done"));
    publish(false);
  } catch {
    keys.forEach((k) => tiles.delete(k));
    retryAt = Date.now() + RETRY_MS;
    publish(true);
  }
}
