# UI mockup

This is a clickable mockup of the new touchscreen UI. It is plain HTML/JS and
runs on a **simulated** tunnel:

* the fan map and pitot calibration come from the legacy calibration data;
* the PI controller has feedforward;
* the force balance is three load cells;
* the two nodes can be made to drop out;
* there are about 28 minutes of prefilled history with two runs.

The mockup admin PIN is **1234**.

Open `index.html` through any static web server, for example
`python3 -m http.server`, and browse to `/index.html`. It is also published as
a private artifact for review.

| File | Content |
|---|---|
| `index.html` | Page shell and all styles (light and dark theme) |
| `wt-sim.js` | Simulation: data store, plant, controller, nodes, runs, sequences |
| `wt-chart.js` | Canvas time-series chart: live follow, pan, pinch/wheel zoom, readout |
| `wt-app.js` | Shell: header with STOP, navigation, modals, keypad, PIN, toasts |
| `wt-views.js` | Tunnel screen, expanded plot, Data screen, USB export |
| `wt-views2.js` | Sequences, Channels (formula channels), Calibration |
| `wt-views3.js` | Nodes (config, OTA, add node over USB), System (update, network, time, display, admin) |

This is throwaway code meant for trying out the workflow. The real frontend
will be React + TypeScript (D3).
