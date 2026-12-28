// Pure route/junction maths for the control room. No network, DOM or React here,
// so it can be tested with `npm test`.

export const SIGNAL_ON_ROUTE_M = 25; // a signal this close to the route is on it
export const CLUSTER_M = 60;         // signals this close together are one junction
export const OFF_ROUTE_M = 75;       // further than this from the route => reroute
export const ALERT_NOW_S = 90;
export const PREPARE_S = 300;
const ARRIVE_M = 100;                // ambulance counts as at the patient

const RAD = Math.PI / 180;
const M_PER_DEG = 111195;

/** Offset in metres (east, north) of `p` from `o`; accurate at city scale. */
function offset(o, p) {
  return [(p.lng - o.lng) * M_PER_DEG * Math.cos(o.lat * RAD), (p.lat - o.lat) * M_PER_DEG];
}
export const distanceM = (a, b) => Math.hypot(...offset(a, b));

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
/** Compass direction of travel from a to b. */
function heading(a, b) {
  const [x, y] = offset(a, b);
  return (Math.round(Math.atan2(x, y) / RAD / 45) + 8) % 8;
}

/** Turn an OSRM response into { points, dist[], time[] }, cumulative per point. */
export function parseRoute(json) {
  const r = json.routes?.[0];
  if (json.code !== "Ok" || !r) throw new Error("No road route found");
  const points = r.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
  const dist = [0];
  for (let i = 1; i < points.length; i++) dist.push(dist[i - 1] + distanceM(points[i - 1], points[i]));
  const total = dist[dist.length - 1];
  // Per-segment times when they line up with the geometry, else a constant speed.
  const seg = r.legs?.length === 1 ? r.legs[0].annotation?.duration : null;
  let time;
  if (seg?.length === points.length - 1) {
    time = [0];
    for (const s of seg) time.push(time[time.length - 1] + s);
    // Segment times leave out turn delays; scale up to the route's own total.
    const sum = time[time.length - 1];
    if (sum > 0) time = time.map((t) => (t * r.duration) / sum);
  } else {
    time = dist.map((d) => (total ? (d / total) * r.duration : 0));
  }
  return { points, dist, time };
}

/**
 * Nearest place on the route: { off: metres away, along: metres from the start }.
 * `from` skips the part of the route before it, so a route that crosses or
 * doubles back on itself does not snap to a stretch already driven.
 */
export function project(route, p, from = 0) {
  let best = { off: Infinity, along: 0 };
  for (let i = 1; i < route.points.length; i++) {
    if (route.dist[i] < from) continue;
    const [x, y] = offset(p, route.points[i - 1]);
    const [x2, y2] = offset(p, route.points[i]);
    const dx = x2 - x, dy = y2 - y;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(x * dx + y * dy) / len2)) : 0;
    const off = Math.hypot(x + t * dx, y + t * dy);
    if (off < best.off) {
      best = { off, along: route.dist[i - 1] + t * (route.dist[i] - route.dist[i - 1]) };
    }
  }
  return best;
}

function locate(route, along) {
  const last = route.dist.length - 1;
  const d = Math.max(0, Math.min(route.dist[last], along));
  let i = 1;
  while (i < last && route.dist[i] < d) i++;
  const span = route.dist[i] - route.dist[i - 1];
  const t = span ? (d - route.dist[i - 1]) / span : 0;
  const mix = (a, b) => a + t * (b - a);
  const a = route.points[i - 1], b = route.points[i];
  return { lat: mix(a.lat, b.lat), lng: mix(a.lng, b.lng), time: mix(route.time[i - 1], route.time[i]) };
}

/** The part of the route still to drive, as points. */
export function remaining(route, along) {
  const { lat, lng } = locate(route, along);
  return [{ lat, lng }, ...route.points.filter((_, i) => route.dist[i] > along)];
}

/** Merge neighbouring signals [{id, lat, lng, name, roads}] into junctions. */
export function clusterSignals(signals) {
  const left = new Set(signals);
  const junctions = [];
  for (const first of signals) {
    if (!left.delete(first)) continue;
    const group = [first];
    for (let i = 0; i < group.length; i++) {
      for (const s of left) {
        if (distanceM(group[i], s) <= CLUSTER_M) { left.delete(s); group.push(s); }
      }
    }
    const mean = (k) => group.reduce((n, s) => n + s[k], 0) / group.length;
    const roads = [...new Set(group.flatMap((s) => s.roads))];
    const name = group.find((s) => s.name)?.name;
    junctions.push({
      id: Math.min(...group.map((s) => s.id)), // stable across refetches
      lat: mean("lat"),
      lng: mean("lng"),
      name: name || roads.slice(0, 2).join(" / ") || "Unnamed signal",
      signals: group,
    });
  }
  return junctions;
}

/** Junctions on the route, in driving order, with approach and exit directions. */
export function junctionsOnRoute(route, junctions) {
  const out = [];
  for (const j of junctions) {
    const hits = j.signals.map((s) => project(route, s)).filter((h) => h.off <= SIGNAL_ON_ROUTE_M);
    if (!hits.length) continue;
    const first = Math.min(...hits.map((h) => h.along));
    const last = Math.max(...hits.map((h) => h.along).filter((a) => a - first < 200));
    // Measured beyond the far side, so turns made inside the junction are included.
    const outbound = heading(locate(route, last + 30), locate(route, last + 90));
    const atEnd = last + 90 > route.dist[route.dist.length - 1];
    // Right after a reroute the junction can be at the very start of the route.
    const inbound = first < 5 ? outbound : heading(locate(route, first - 60), locate(route, first));
    out.push({
      id: j.id, name: j.name, lat: j.lat, lng: j.lng,
      along: first,
      time: locate(route, first).time,
      from: COMPASS[(inbound + 4) % 8],
      to: COMPASS[atEnd ? inbound : outbound],
    });
  }
  return out.sort((a, b) => a.along - b.along);
}

/** Add live ETA and status to route junctions for an ambulance `along` metres in. */
export function withEta(route, onRoute, along) {
  const now = locate(route, along).time;
  return onRoute.map((j) => {
    const passed = j.along < along - 10;
    const eta = Math.max(0, j.time - now);
    const status = passed ? "passed" : eta <= ALERT_NOW_S ? "now" : eta <= PREPARE_S ? "soon" : "later";
    return { ...j, eta, status };
  });
}

/**
 * Which part of the mission the ambulance is on. Pickup is what the driver
 * reported; "with patient" is just being at the incident before that.
 */
export function missionPhase(pickedUpAt, ambulance, incident) {
  if (pickedUpAt) return "to_hospital";
  return ambulance && distanceM(ambulance, incident) <= ARRIVE_M ? "at_scene" : "to_patient";
}

/**
 * Merge every ambulance's upcoming junctions into one list, one entry per
 * junction, soonest first. `plans` is [{ ambulance, junctions, stale }];
 * `isInformed(ambulance, junctionId)` says who has already been told.
 */
export function buildQueue(plans, isInformed) {
  const byId = new Map();
  for (const { ambulance, junctions, stale } of plans) {
    for (const j of junctions) {
      if (j.status === "passed") continue;
      if (!byId.has(j.id)) byId.set(j.id, { id: j.id, name: j.name, lat: j.lat, lng: j.lng, arrivals: [] });
      byId.get(j.id).arrivals.push({ ambulance, stale, ...j, informed: isInformed(ambulance, j.id) });
    }
  }
  const queue = [...byId.values()];
  for (const q of queue) {
    q.arrivals.sort((a, b) => a.eta - b.eta);
    q.pending = q.arrivals.filter((a) => !a.informed);
    q.informed = q.pending.length === 0;
    const next = q.pending[0] || q.arrivals[0];
    q.eta = next.eta;
    q.status = next.status;
  }
  return queue.sort((a, b) => a.informed - b.informed || a.eta - b.eta);
}

export function etaText(s) {
  if (s < 20) return "now";
  if (s < 60) return "under 1 min";
  return `${Math.round(s / 60)} min`;
}

/** What the operator reads out over the radio. */
export function radioMessage(entry) {
  const list = entry.pending.length ? entry.pending : entry.arrivals;
  const parts = list.map((a) => {
    const when = a.eta < 20 ? "now" : a.eta < 60 ? "in under 1 minute" : `in about ${Math.round(a.eta / 60)} minute${Math.round(a.eta / 60) === 1 ? "" : "s"}`;
    return `ambulance ${a.ambulance.registration_number} arriving ${when} from the ${a.from}, heading ${a.to}`;
  });
  return `${entry.name}: ${parts.join("; ")}. Please clear the way.`;
}
