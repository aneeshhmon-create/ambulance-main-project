import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, POLL_INTERVAL_MS, clearKey, fetchActive, loadKey, saveKey } from "./api.js";
import { usePolling } from "./usePolling.js";
import { MapView, SEVERITY_COLOR, isStale } from "./MapView.jsx";
import { buildQueue, etaText, radioMessage } from "./corridor.js";
import { useCorridors } from "./useCorridors.js";

function Login({ onSignedIn }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fetchActive(key.trim());
      saveKey(key.trim());
      onSignedIn();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? "Wrong access key." : err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form onSubmit={submit}>
        <h1>🚦 Traffic Control Room</h1>
        <p>Live view of ambulances on active emergency calls.</p>
        <input
          type="password" placeholder="Access key" value={key} autoFocus
          onChange={(e) => setKey(e.target.value)}
        />
        {error && <div className="err">{error}</div>}
        <button disabled={busy || !key.trim()}>{busy ? "Checking…" : "Open control room"}</button>
      </form>
    </div>
  );
}

function ago(iso) {
  if (!iso) return "no GPS";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

const PHASE_TEXT = { to_patient: "Going to patient", at_scene: "With patient", to_hospital: "Going to hospital" };

function Status({ status, informed }) {
  const text = informed ? "informed" : { now: "alert now", soon: "prepare", later: "upcoming", passed: "passed" }[status];
  return <span className={`status ${informed ? "informed" : status}`}>{text}</span>;
}

function Details({ plan, isInformed, onFocus, onClose }) {
  const { ambulance: a, phase, junctions, ready, failed } = plan;
  const stale = isStale(a);
  const Row = ({ k, children }) => (
    <div className="kv"><span>{k}</span><b>{children}</b></div>
  );
  let note = null;
  if (phase === "at_scene") note = "Junctions appear when the ambulance leaves the patient.";
  else if (!a.ambulance_location) note = "Waiting for the ambulance's GPS position.";
  else if (phase === "to_hospital" && !a.hospital) note = "No hospital assigned yet.";
  else if (failed) note = "Route service not responding, retrying…";
  else if (!ready) note = "Working out the route and its signals…";
  else if (!junctions.length) note = "No mapped traffic signals on this route.";
  return (
    <div className="panel details">
      <div className="row">
        <h2>{a.registration_number}</h2>
        <button className="x" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <span className="sev" style={{ background: SEVERITY_COLOR[a.severity] || "#8a94a6" }}>
        {a.severity || "unknown"} severity
      </span>
      <Row k="Stage">{PHASE_TEXT[phase]}</Row>
      <h3>Junctions ahead</h3>
      {note && <div className="muted">{note}</div>}
      {junctions.map((j) => (
        <button key={j.id} className={`junction ${j.status}`} onClick={() => onFocus(j)}>
          <span>{j.name}<small>from the {j.from}, heading {j.to}</small></span>
          <span className="right">
            {j.status !== "passed" && <b>{etaText(j.eta)}</b>}
            <Status status={j.status} informed={j.status !== "passed" && isInformed(a, j.id)} />
          </span>
        </button>
      ))}

      <h3>Details</h3>
      <Row k="Vehicle">{a.vehicle_type || "—"}</Row>
      <Row k="Emergency">{a.emergency_type || "—"}</Row>
      <Row k="Victims">{a.victims}</Row>
      <Row k="Department">{a.department_needed || "—"}</Row>
      <Row k="Destination">{a.hospital ? a.hospital.name : "Not yet assigned"}</Row>
      <Row k="Driver">{a.driver_name || "—"}</Row>
      <Row k="Driver phone">{a.driver_phone ? <a href={`tel:${a.driver_phone}`}>{a.driver_phone}</a> : "—"}</Row>
      <Row k="Last GPS"><span className={stale ? "warn" : ""}>{ago(a.location_updated_at)}{stale ? " ⚠ stale" : ""}</span></Row>
      <Row k="Incident">#{a.incident_id} · {ago(a.incident_created_at)}</Row>
    </div>
  );
}

function Queue({ queue, onInformed, onFocus, onSelect, onClose }) {
  return (
    <div className="panel queue">
      <div className="row">
        <h2>Junctions to inform</h2>
        <button className="x" onClick={onClose} aria-label="Close">✕</button>
      </div>
      {queue.length === 0 && <div className="muted">No ambulance is approaching a mapped signal.</div>}
      {queue.map((q) => (
        <div key={q.id} className={`entry ${q.informed ? "informed" : q.status}`}>
          <div className="row">
            <button className="link name" onClick={() => onFocus(q)}>{q.name}</button>
            <b className="eta">{etaText(q.eta)}</b>
          </div>
          {q.arrivals.map((a) => (
            <button key={a.ambulance.incident_id} className="arrival" onClick={() => onSelect(a.ambulance.ambulance_id)}>
              {a.ambulance.registration_number}: {etaText(a.eta)}, from the {a.from}
              {a.informed && " ✓"}{a.stale && <span className="warn"> ⚠ GPS stale</span>}
            </button>
          ))}
          {!q.informed && q.status !== "later" && <p className="say">“{radioMessage(q)}”</p>}
          <div className="row">
            <Status status={q.status} informed={q.informed} />
            <button className="small" onClick={() => onInformed(q, !q.informed)}>
              {q.informed ? "Undo" : "Mark informed"}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

const INFORMED = "control_room_informed"; // survives a reload; this browser only
function loadInformed() {
  try { return new Set(JSON.parse(localStorage.getItem(INFORMED))); } catch { return new Set(); }
}

function Dashboard({ onSignOut }) {
  const [selectedId, setSelectedId] = useState(null);
  const [showSignals, setShowSignals] = useState(true);
  const [showQueue, setShowQueue] = useState(false);
  const [zoomedOut, setZoomedOut] = useState(false);
  const [focus, setFocus] = useState(null);
  const [informed, setInformed] = useState(loadInformed);
  const [clock, tick] = useState(0);

  const { data, error } = usePolling(fetchActive, POLL_INTERVAL_MS);
  const ambulances = useMemo(() => data?.ambulances ?? [], [data]);
  const { plans, junctions, signalsState } = useCorridors(ambulances);
  // Derived from live data, so the panel closes itself when the mission ends.
  const selected = plans.find((p) => p.ambulance.ambulance_id === selectedId) || null;

  // Keyed by stage too: the same junction may be crossed again on the way to hospital.
  const phaseOf = useMemo(() => new Map(plans.map((p) => [p.ambulance.incident_id, p.phase])), [plans]);
  const informedKey = useCallback(
    (a, junctionId) => `${a.incident_id}:${a.ambulance_id}:${phaseOf.get(a.incident_id)}:${junctionId}`, [phaseOf],
  );
  const isInformed = useCallback((a, id) => informed.has(informedKey(a, id)), [informed, informedKey]);
  const queue = useMemo(
    () => buildQueue(plans.map((p) => ({ ...p, stale: isStale(p.ambulance) })), isInformed),
    // `clock` re-checks staleness when no new data is arriving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plans, isInformed, clock],
  );
  const alertCount = queue.filter((q) => !q.informed && q.status === "now").length;

  function markInformed(q, on) {
    const next = new Set(informed);
    for (const a of q.arrivals) next[on ? "add" : "delete"](informedKey(a.ambulance, q.id));
    localStorage.setItem(INFORMED, JSON.stringify([...next]));
    setInformed(next);
  }

  // Re-render every 10 s so "x s ago" labels and stale flags stay current.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 10000);
    return () => clearInterval(t);
  }, []);

  // A rejected key means it was changed or revoked: sign out.
  useEffect(() => {
    if (error instanceof ApiError && error.status === 401) onSignOut();
  }, [error, onSignOut]);

  const deselect = useCallback(() => setSelectedId(null), []);

  let banner = null;
  if (error) banner = [`${error.message} — retrying…`, ""];
  else if (signalsState.error) banner = ["Traffic signal data is unavailable, retrying. Junction lists may be incomplete.", ""];
  else if (data && !ambulances.length) banner = ["No ambulances are running right now.", "info"];
  else if (signalsState.loading) banner = ["Loading traffic signals…", "info"];
  else if (showSignals && zoomedOut) banner = ["Zoom in to see all signals. Signals on ambulance routes are always shown.", "info"];

  return (
    <div className="layout">
      <MapView
        plans={plans} queue={queue} junctions={junctions} focus={focus}
        selectedId={selected?.ambulance.ambulance_id ?? null}
        onSelect={setSelectedId} onDeselect={deselect}
        showSignals={showSignals} onZoomedOut={setZoomedOut}
      />
      <div className="topbar">
        <strong>🚦 Control Room</strong>
        <span className="count"><b>{ambulances.length}</b> ambulance{ambulances.length === 1 ? "" : "s"} running</span>
        <button className={`alerts ${alertCount ? "hot" : ""}`} aria-expanded={showQueue} onClick={() => setShowQueue((v) => !v)}>
          Junctions · {alertCount} to alert now
        </button>
        <label>
          <input type="checkbox" checked={showSignals} onChange={(e) => setShowSignals(e.target.checked)} />
          All signals
        </label>
        <button className="link" onClick={onSignOut}>Sign out</button>
      </div>
      {banner && <div className={`banner ${banner[1]}`}>{banner[0]}</div>}
      {showQueue && (
        <Queue queue={queue} onInformed={markInformed} onFocus={(j) => setFocus({ ...j })} onSelect={setSelectedId} onClose={() => setShowQueue(false)} />
      )}
      {selected && (
        <Details plan={selected} isInformed={isInformed} onFocus={(j) => setFocus({ ...j })} onClose={deselect} />
      )}
    </div>
  );
}

export default function App() {
  const [signedIn, setSignedIn] = useState(() => !!loadKey());
  const signOut = useCallback(() => { clearKey(); setSignedIn(false); }, []);
  return signedIn ? <Dashboard onSignOut={signOut} /> : <Login onSignedIn={() => setSignedIn(true)} />;
}
