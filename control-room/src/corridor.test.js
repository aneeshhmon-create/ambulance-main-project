import test from "node:test";
import assert from "node:assert/strict";
import {
  buildQueue, clusterSignals, distanceM, junctionsOnRoute, missionPhase, parseRoute, project, radioMessage, remaining, withEta,
} from "./corridor.js";

// 0.001 degrees is about 111 m here. Route: 2 km north, then 2 km east, 10 m/s.
const O = { lat: 10, lng: 76 };
const at = (north, east) => ({ lat: O.lat + north / 111195, lng: O.lng + east / (111195 * Math.cos((10 * Math.PI) / 180)) });
const pts = [at(0, 0), at(1000, 0), at(2000, 0), at(2000, 1000), at(2000, 2000)];
const osrm = (points, seg) => ({
  code: "Ok",
  routes: [{ duration: 400, geometry: { coordinates: points.map((p) => [p.lng, p.lat]) }, legs: [{ annotation: { duration: seg } }] }],
});
const route = parseRoute(osrm(pts, [100, 100, 100, 100]));
const sig = (id, p, name = null, roads = []) => ({ id, ...p, name, roads });
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test("route times are scaled to the total, and fall back to constant speed", () => {
  near(route.dist.at(-1), 4000, 5);
  assert.equal(parseRoute(osrm(pts, [50, 50, 50, 50])).time.at(-1), 400);
  near(parseRoute(osrm(pts, [1])).time[2], 200, 1);
  assert.throws(() => parseRoute({ code: "NoRoute" }));
});

test("signals of one junction merge, and unnamed ones use road names", () => {
  const js = clusterSignals([
    sig(9, at(1000, 0), null, ["A Road"]), sig(4, at(1030, 10), null, ["A Road", "B Road"]), sig(7, at(1500, 0), "X Junction", ["A Road"]),
  ]);
  assert.deepEqual(js.map((j) => [j.id, j.name]), [[4, "A Road / B Road"], [7, "X Junction"]]);
});

test("only junctions on the route count, in order, with directions through turns", () => {
  const js = junctionsOnRoute(route, clusterSignals([
    sig(1, at(2000, 1000)), sig(2, at(1000, 10)), sig(3, at(1000, 80)), sig(4, at(2000, 5)),
  ]));
  assert.deepEqual(js.map((j) => j.id), [2, 4, 1]);
  assert.deepEqual(js.map((j) => [j.from, j.to]), [["south", "north"], ["south", "east"], ["west", "east"]]);
});

test("ETA counts down and junctions behind are passed", () => {
  const on = junctionsOnRoute(route, clusterSignals([sig(1, at(1000, 0)), sig(2, at(2000, 1000))]));
  const p = project(route, at(1500, 8));
  near(p.off, 8, 0.5);
  const [a, b] = withEta(route, on, p.along);
  assert.equal(a.status, "passed");
  near(b.eta, 150, 1);
  assert.equal(b.status, "soon");
  assert.equal(withEta(route, on, 2500)[1].status, "now");
  near(distanceM(remaining(route, p.along)[0], at(1500, 0)), 0, 1);
});

test("project does not jump back to a stretch already driven", () => {
  const loop = parseRoute(osrm([at(0, 0), at(1000, 0), at(1000, 20), at(0, 20)], [1, 1, 1]));
  assert.ok(project(loop, at(500, 9)).along < 600);
  assert.ok(project(loop, at(500, 9), 1100).along > 1400);
});

test("the stage follows the driver's pickup report", () => {
  assert.equal(missionPhase(null, at(300, 0), O), "to_patient");
  assert.equal(missionPhase(null, at(60, 0), O), "at_scene");
  assert.equal(missionPhase(null, null, O), "to_patient");
  assert.equal(missionPhase("2026-01-01T00:00:00Z", at(60, 0), O), "to_hospital");
});

test("two ambulances at one junction share an entry; a new arrival reopens it", () => {
  const j = (eta, status) => ({ id: 5, name: "X Junction", eta, status, from: "south", to: "north" });
  const A = { registration_number: "KL-1" }, B = { registration_number: "KL-2" };
  const plans = [{ ambulance: A, junctions: [j(200, "soon")] }, { ambulance: B, junctions: [j(40, "now"), { ...j(0, "passed"), id: 6 }] }];
  const [q, ...rest] = buildQueue(plans, () => false);
  assert.equal(rest.length, 0);
  assert.equal(q.status, "now");
  assert.match(radioMessage(q), /^X Junction: ambulance KL-2 arriving in under 1 minute from the south.*KL-1.*3 minutes/);
  const [q2] = buildQueue(plans, (a) => a === B);
  assert.equal(q2.informed, false);
  assert.equal(q2.eta, 200);
  assert.doesNotMatch(radioMessage(q2), /KL-2/);
  assert.equal(buildQueue(plans, () => true)[0].informed, true);
});
