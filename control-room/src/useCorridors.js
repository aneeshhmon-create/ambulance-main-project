import { useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import {
  OFF_ROUTE_M, clusterSignals, distanceM, junctionsOnRoute, missionPhase, parseRoute, project, remaining, withEta,
} from "./corridor.js";
import { ensureTiles, getSignals, subscribeSignals, tileOf, tilesReady } from "./signals.js";

// Same public routing server as the driver app; it allows about 1 request/second.
const OSRM = "https://router.project-osrm.org/route/v1/driving";
const OSRM_GAP_MS = 1100;
const REROUTE_GAP_MS = 10000; // per ambulance, also the retry delay after a failure

let osrmChain = Promise.resolve();
function fetchRoute(from, to) {
  const job = osrmChain.then(async () => {
    const res = await fetch(
      `${OSRM}/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson&annotations=duration`,
      { signal: AbortSignal.timeout(10000) },
    );
    if (!res.ok) throw new Error(`OSRM returned ${res.status}`);
    return parseRoute(await res.json());
  });
  osrmChain = job.catch(() => {}).then(() => new Promise((r) => setTimeout(r, OSRM_GAP_MS)));
  return job;
}

/**
 * Keeps a road route per active ambulance and works out the junctions ahead.
 * Returns { plans: [{ ambulance, phase, path, nextPath, junctions, ready, failed }] }.
 */
export function useCorridors(ambulances) {
  const missions = useRef(new Map()); // incident id -> mutable route state
  const [version, bump] = useReducer((n) => n + 1, 0);
  const store = useSyncExternalStore(subscribeSignals, getSignals);
  const junctions = useMemo(() => clusterSignals(store.signals), [store.signals]);

  // Load one leg into m[slot]; ignores the answer if the target changed meanwhile.
  function request(m, slot, key, from, to) {
    m[slot] = { key, route: m[slot]?.key === key ? m[slot].route : null, along: m[slot]?.along || 0, busy: true, at: Date.now() };
    const mine = m[slot];
    fetchRoute(from, to)
      .then((route) => { mine.route = route; mine.along = 0; mine.failed = false; })
      .catch(() => { mine.failed = true; })
      .finally(() => { mine.busy = false; mine.at = Date.now(); bump(); });
  }

  useEffect(() => {
    const live = new Set(ambulances.map((a) => a.incident_id));
    for (const id of missions.current.keys()) if (!live.has(id)) missions.current.delete(id);

    for (const a of ambulances) {
      const id = a.incident_id;
      if (!missions.current.has(id)) missions.current.set(id, {});
      const m = missions.current.get(id);
      // A different ambulance on the same incident starts the mission over.
      if (m.ambulanceId !== undefined && m.ambulanceId !== a.ambulance_id) {
        m.leg = m.later = undefined;
      }
      m.ambulanceId = a.ambulance_id;

      const pos = a.ambulance_location;
      const hospital = a.hospital?.location;
      const phase = missionPhase(a.picked_up_at, pos, a.incident_location);

      const due = (leg) => !leg?.busy && Date.now() - (leg?.at || 0) > REROUTE_GAP_MS;

      const target = phase === "to_patient" ? a.incident_location : phase === "to_hospital" ? hospital : null;
      if (!target || !pos) {
        m.leg = undefined;
      } else {
        const key = `${phase}:${target.lat},${target.lng}`;
        if (m.leg?.key !== key) {
          m.leg = undefined;
          request(m, "leg", key, pos, target);
        } else if (!m.leg.route) {
          if (due(m.leg)) request(m, "leg", key, pos, target);
        } else {
          const p = project(m.leg.route, pos, m.leg.along - 100);
          if (p.off <= OFF_ROUTE_M) m.leg.along = p.along;
          else if (due(m.leg) && distanceM(pos, target) > OFF_ROUTE_M) request(m, "leg", key, pos, target);
        }
      }

      // The hospital leg is drawn in advance, dashed, until the patient is on board.
      if (hospital && phase !== "to_hospital") {
        const key = `${hospital.lat},${hospital.lng}`;
        if (m.later?.key !== key || (!m.later.route && due(m.later))) {
          request(m, "later", key, a.incident_location, hospital);
        }
      } else {
        m.later = undefined;
      }

      if (m.leg?.route) ensureTiles(m.leg.route.points.map(tileOf));
    }
    bump();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ambulances]);

  // A new route should not wait for the next poll to ask for its signals.
  useEffect(() => {
    for (const m of missions.current.values()) if (m.leg?.route) ensureTiles(m.leg.route.points.map(tileOf));
  }, [version]);

  const plans = useMemo(
    () => ambulances.map((a) => {
      const m = missions.current.get(a.incident_id);
      const leg = m?.leg;
      const route = leg?.route;
      return {
        ambulance: a,
        phase: missionPhase(a.picked_up_at, a.ambulance_location, a.incident_location),
        path: route ? remaining(route, leg.along) : null,
        nextPath: m?.later?.route?.points || null,
        junctions: route ? withEta(route, junctionsOnRoute(route, junctions), leg.along) : [],
        ready: !!route && tilesReady(route.points.map(tileOf)),
        failed: !!leg?.failed,
      };
    }),
    // `version` stands in for the mutable route state above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ambulances, junctions, version, store],
  );

  return { plans, junctions, signalsState: store };
}
