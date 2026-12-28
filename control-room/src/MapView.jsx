import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { etaText } from "./corridor.js";
import { MIN_SIGNAL_ZOOM, ensureTiles, tilesInBox } from "./signals.js";

const KERALA = [10.8505, 76.2711];
export const SEVERITY_COLOR = {
  critical: "#e5384b", high: "#f08a24", medium: "#e0b400", low: "#3aa76d",
};
export const STALE_AFTER_S = 30; // the driver app reports every few seconds while driving
export const STATUS_COLOR = { now: "#e5384b", soon: "#f08a24", later: "#4c8dff", passed: "#6b7689" };

const sevColor = (s) => SEVERITY_COLOR[s] || "#8a94a6";
export const isStale = (a) =>
  !a.location_updated_at || (Date.now() - new Date(a.location_updated_at).getTime()) / 1000 > STALE_AFTER_S;

/** Leaflet treats tooltip strings as HTML; names come from users and OpenStreetMap. */
function plain(text) {
  const el = document.createElement("span");
  el.textContent = text;
  return el;
}

function pin(html, cls, size = 30) {
  return L.divIcon({ html, className: `pin ${cls}`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}
const ambulanceIcon = (a) =>
  pin(`<span style="background:${sevColor(a.severity)}">🚑</span>`, isStale(a) ? "stale" : "", 34);
const incidentIcon = (a) => pin(`<span style="background:${sevColor(a.severity)}">!</span>`, "incident", 24);
const hospitalIcon = () => pin(`<span style="background:#2f6fed">H</span>`, "hospital", 24);

/**
 * Leaflet map. Per active ambulance: the road route still to drive (solid), the
 * later leg to hospital (dashed), incident and hospital. Junctions on a route
 * are coloured by how soon an ambulance reaches them.
 */
export function MapView({ plans, queue, junctions, selectedId, onSelect, onDeselect, showSignals, onZoomedOut, focus }) {
  const el = useRef(null);
  const map = useRef(null);
  const missionLayer = useRef(null);
  const signalLayer = useRef(null);
  const fitted = useRef(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onDeselectRef = useRef(onDeselect);
  onDeselectRef.current = onDeselect;
  const [ready, setReady] = useState(false);

  // Create the map once.
  useEffect(() => {
    const m = L.map(el.current, { preferCanvas: true }).setView(KERALA, 8);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(m);
    signalLayer.current = L.layerGroup().addTo(m);
    missionLayer.current = L.layerGroup().addTo(m);
    m.on("click", () => onDeselectRef.current());
    map.current = m;
    setReady(true);
    return () => { m.remove(); map.current = null; };
  }, []);

  // Redraw missions whenever data changes.
  useEffect(() => {
    if (!ready) return;
    const layer = missionLayer.current;
    layer.clearLayers();
    const bounds = [];
    for (const { ambulance: a, path, nextPath } of plans) {
      const color = sevColor(a.severity);
      const selected = a.ambulance_id === selectedId;
      const inc = [a.incident_location.lat, a.incident_location.lng];
      const amb = a.ambulance_location && [a.ambulance_location.lat, a.ambulance_location.lng];
      const hos = a.hospital && [a.hospital.location.lat, a.hospital.location.lng];
      const weight = selected ? 5 : 3;

      const line = (points, opts) => L.polyline(points, { color, weight, bubblingMouseEvents: false, ...opts })
        .on("click", () => onSelectRef.current(a.ambulance_id)).addTo(layer);
      if (path) line([amb, ...path]);
      if (nextPath) line(nextPath, { dashArray: "8 8", opacity: 0.7 });

      L.marker(inc, { icon: incidentIcon(a), zIndexOffset: 100 })
        .bindTooltip(`Incident #${a.incident_id}`)
        .on("click", (e) => { L.DomEvent.stopPropagation(e); onSelectRef.current(a.ambulance_id); })
        .addTo(layer);
      if (hos) L.marker(hos, { icon: hospitalIcon() }).bindTooltip(plain(a.hospital.name)).addTo(layer);
      if (amb) {
        L.marker(amb, { icon: ambulanceIcon(a), zIndexOffset: selected ? 1000 : 500 })
          .bindTooltip(plain(`${a.registration_number}${isStale(a) ? " (GPS stale)" : ""}`))
          .on("click", (e) => { L.DomEvent.stopPropagation(e); onSelectRef.current(a.ambulance_id); })
          .addTo(layer);
      }
      bounds.push(inc, ...(amb ? [amb] : []), ...(hos ? [hos] : []));
    }
    // Frame everything the first time we have data; after that leave the view alone.
    if (!fitted.current && bounds.length) {
      map.current.fitBounds(bounds, { padding: [60, 60], maxZoom: 15 });
      fitted.current = true;
    }
  }, [plans, selectedId, ready]);

  // Fly to the selected ambulance.
  useEffect(() => {
    if (!ready || selectedId == null) return;
    const a = plans.find((x) => x.ambulance.ambulance_id === selectedId)?.ambulance;
    const p = a && (a.ambulance_location || a.incident_location);
    if (p) map.current.panTo([p.lat, p.lng], { animate: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, ready]);

  // Centre on a junction picked from a list. `focus` is a new object per click.
  useEffect(() => {
    if (ready && focus) map.current.setView([focus.lat, focus.lng], Math.max(map.current.getZoom(), 15));
  }, [focus, ready]);

  // Load signals for the visible area as the map moves, retrying failed areas.
  useEffect(() => {
    if (!ready) return undefined;
    const m = map.current;
    const load = () => {
      const near = m.getZoom() >= MIN_SIGNAL_ZOOM;
      onZoomedOut(!near);
      if (!showSignals || !near) return;
      const b = m.getBounds();
      ensureTiles(tilesInBox(b.getSouth(), b.getWest(), b.getNorth(), b.getEast()));
    };
    m.on("moveend", load);
    const retry = setInterval(load, 5000);
    load();
    return () => { m.off("moveend", load); clearInterval(retry); };
  }, [showSignals, ready, onZoomedOut]);

  // Draw junctions: route junctions always, the others only when switched on.
  useEffect(() => {
    if (!ready) return;
    const layer = signalLayer.current;
    layer.clearLayers();
    const active = new Map(queue.map((q) => [q.id, q]));
    for (const j of junctions) {
      const q = active.get(j.id);
      if (!q && !showSignals) continue;
      const tip = q ? `${j.name} · ${etaText(q.eta)}${q.informed ? " · informed" : ""}` : j.name;
      L.circleMarker([j.lat, j.lng], {
        radius: q ? 10 : 5, color: q ? "#fff" : "#111", weight: q ? 2.5 : 1.5, fillOpacity: 1,
        fillColor: !q ? "#19c37d" : q.informed ? "#3aa76d" : STATUS_COLOR[q.status],
        bubblingMouseEvents: false,
      }).bindTooltip(plain(tip)).addTo(layer);
    }
  }, [queue, junctions, showSignals, ready]);

  return <div ref={el} className="map" />;
}
