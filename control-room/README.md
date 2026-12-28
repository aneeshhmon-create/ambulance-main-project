# Traffic Control Room

Live map for traffic police. It shows every ambulance on an active call (incident
status `ambulance_assigned`) and tells the operator which signal junctions to
inform, when, and from which direction the ambulance is coming.

## Run

1. In the backend `.env`, set `CONTROL_ROOM_API_KEY` to a long random value and restart the API.
2. `cp .env.example .env`, then `npm install && npm run dev` → http://localhost:5174
3. Sign in with the access key.

`npm test` runs the route and junction tests. In production, add this app's origin
to `CORS_ORIGINS` on the backend.

## How it works

- `GET /control-room/active` is polled every 3 s. It leaves out the caller's identity and transcript.
- `src/useCorridors.js` gets a road route per ambulance from OSRM and reroutes when it
  is more than 75 m off the route.
- `src/signals.js` loads traffic signals (and the roads through them) from OpenStreetMap via Overpass.
- `src/corridor.js` merges signals within 60 m into junctions, keeps those within 25 m of the
  route, and works out ETA, direction and the queue. "Alert now" is an ETA of 90 s or less.

## Limits

- Signals missing from OpenStreetMap do not appear.
- ETAs ignore live traffic.
- The stage comes from the driver app's "Patient picked up" and "Completed" buttons. If a
  driver does not press them, the stage does not advance.
- "Informed" marks are stored in the browser, so two operators do not share them.
- OSRM and Overpass are free public servers with usage limits. Host your own for real use.
