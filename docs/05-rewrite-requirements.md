# 5. Requirements and recommendations for the rewrite

This is a starting point for the rewrite discussion, not a final spec. Items
are marked:

* **MUST**: the owner wants to keep it.
* **SHOULD**: it has proven useful in the current system.
* **OPEN**: it needs a decision.

## 5.1 Core concept (MUST)

1. **Closed-loop airspeed control.** The operator sets a target velocity in m/s. A controller on the Pi adjusts the fan through the PWM → 0‑10 V interface (GPIO12 today) until the measured velocity matches.
2. **Airspeed from a pitot tube and an SDP811** differential-pressure sensor on an **ESP32 node over WiFi**.
3. **Forces from load cells (3× HX711)** on an **ESP32 node over WiFi**, combined into lift and drag through a calibrated force-balance model.
4. **Continuous logging** of all measurements, together with the fan output and the setpoint.
5. **Touchscreen operation** at the tunnel, on a Raspberry Pi 5.

## 5.2 Functional requirements

### Control

* **MUST** PID airspeed control, with:
  * a setpoint rate limit,
  * anti-windup,
  * a configurable minimum and maximum fan output,
  * live setpoint changes,
  * gains that are saved and editable.
* **MUST** a manual fan mode, behind an explicit interlock with PID mode. Only one "fan owner" at a time, enforced by the server.
* **MUST** an emergency stop: **one** server command that stops everything (sequence, PID, auto-tune, manual) and sets the output to 0. The button must always be visible.
* **MUST** a server-side watchdog. The fan stops or ramps down when:
  * the airspeed signal is stale or invalid during closed-loop control,
  * no operator client has been connected for X seconds (configurable),
  * the control loop itself stalls.
* **SHOULD** test sequences:
  * step types hold, ramp and sine;
  * pause and resume that actually freeze time;
  * loop;
  * a defined end state (ramp down and stop, or hold), chosen per sequence.
* **SHOULD** auto-tune. If it is kept, it must work on live in-memory data. Otherwise replace it with documented manual tuning guidance.
* **OPEN** angle of attack / servo per sequence step (the placeholder exists).
* **OPEN** fan speed feedback (RPM) or electrical power measurement. Neither exists today.

### Measurement

* **MUST** ESP32 node discovery, explicit adoption and remote configuration (target, rate, name).
* **MUST** airspeed computed with air density. Use the node's temperature, and an absolute pressure source or a configured ambient pressure. Clamp and sign-handle negative Δp. Make it a tested function, not a user-typed formula.
* **MUST** remote **zero/tare** for both nodes, triggered from the UI: zero Δp at zero flow, and tare the load cells.
* **MUST** force-balance calibration with known weights. **SHOULD** support multi-point calibration (least squares), and store when and how it was calibrated.
* **MUST** honest data. Missing, stale or invalid values are shown and logged as missing, never as 0. Nodes never send fake data unless explicitly in a flagged simulation mode.
* **SHOULD** derived channels defined by the user, such as L/D and coefficients C_L and C_D from q and a reference area. Use a safe expression parser (an AST whitelist, `simpleeval`, `asteval` or similar), not `eval`.
* **SHOULD** log at the rate the nodes actually deliver, with node-side timestamps or sequence numbers. Resample only for display.

### Data and runs

* **SHOULD** a **run/session** concept. The operator starts a recording, or a run starts automatically with a sequence. Each run gets a name or notes, and the sequence/step markers are stored as events. Keep the data until it is deleted, rather than only a rolling 24 h.
* **MUST** CSV export to USB stick, in wide format, with ISO and relative time columns, units in the header and run metadata. **SHOULD** also offer download through the browser.
* **SHOULD** a live dashboard with value cards and zoomable history graphs.

### System

* **MUST** run as a service that starts at boot, with a kiosk browser on the touchscreen. Acquisition and logging must not depend on a browser being connected.
* **MUST** work offline: no CDN, no internet assumptions. That includes not using `8.8.8.8` to find the Pi's own IP.
* **SHOULD** SI units internally, with display units chosen per physical quantity (not guessed from channel names), and European number formatting.
* **OPEN** WiFi management from the UI, versus a fixed network setup. The Pi could be the access point for the tunnel network, which would remove the dependency on infrastructure WiFi and make IP selection trivial.
* **OPEN** self-update from the UI, versus an update procedure documented for SSH, or a release package.

## 5.3 Non-functional requirements

* **Safety first:** the failure modes in [03-known-issues §3.1](03-known-issues.md#31-safety-fan-may-run-when-it-should-not) must each have a test or a documented mitigation.
* **One concurrency model** and explicit state ownership. A single process should own the hardware.
* **Testable off-hardware.** The fan driver, nodes and time source sit behind interfaces, and a simulator lets the full stack run on a laptop.
* **Security:**
  * Run as a non-root user.
  * Require a login, or at least a PIN, for control actions from clients that are not the kiosk.
  * Bind to the tunnel network.
  * Keep no secrets in git.
  * Authenticate commands to the nodes (at least a shared key). Ignore data from devices that have not been adopted.
* **Maintainability:**
  * Typed Python, small modules and pinned dependencies.
  * One firmware code base with shared node logic and per-sensor drivers.
  * CI that builds the firmware and runs the tests.
  * Docs and help generated from or kept next to the code.

## 5.4 Suggested device protocol (to discuss)

These are the main recommendations from the firmware review
([review-notes/firmware-and-protocol.md §8](review-notes/firmware-and-protocol.md)).

* **Identity:** a stable `device_id` derived from the full MAC address. Human-readable names live only on the Pi.
* **Discovery:** use mDNS/DNS-SD (the nodes already advertise it) or a broadcast probe/response.
* **Data target:** the node streams to the address the subscribe request came from. Don't use a guessed IP.
* **Subscription:** it expires unless the Pi renews it. This doubles as a two-way heartbeat.
* **Data frames:** versioned, with `v`, `device_id`, `seq`, device `t_ms`, `status` (ok / sim / error codes), and per-channel values with units. Build them with ArduinoJson (or CBOR). Don't hand-build JSON.
* **Commands:** `GET /info`, `GET/PUT /config`, `POST /zero`, `POST /tare`, `POST /calibrate`, `POST /stream {rate}`, `POST /identify` (blink an LED), `POST /reboot`. Optionally OTA.
* **Node firmware structure:**
  * timer- or task-based sampling;
  * the HX711 read in its own FreeRTOS task with timeouts;
  * averaging per send window, with the sample count reported;
  * NaN sent as `null`;
  * WiFi provisioning (for example a fallback AP or a serial setup) instead of credentials compiled in.

## 5.5 Possible architecture (one option, for discussion)

```
           ┌─────────────────── Raspberry Pi 5 (one Python process, asyncio) ─────────────────┐
 ESP32 ──▶ │ node_link (UDP rx, discovery, commands) ──▶ channel store (latest + timestamp)   │
 nodes     │                                               │                                   │
           │       derived channels (airspeed, forces) ◀──┘                                   │
           │                │                                                                │
           │                ├──▶ controller (PID, sequences, watchdog) ──▶ fan driver (PWM)   │
           │                ├──▶ recorder (SQLite: runs, samples, events)                     │
           │                └──▶ API (REST + WebSocket push of one "state" object)           │
           └───────────────────────────────────────────────────────────────────────────────────┘
                                        ▲
                          kiosk browser / other clients (SPA)
```

* The backend could be **FastAPI** or **Starlette**, using asyncio with WebSockets. That gives one event loop, with UDP handled by `asyncio.DatagramProtocol`.
* Blocking hardware calls (PWM) should be tiny or go through a thread executor.
* The server pushes **one consolidated state object**: control mode, fan output, setpoint, measured values with staleness, active run, sequence progress and alarms. This replaces scattered events, and any client that reconnects resyncs immediately.
* The frontend should be a single small app. A light framework (Svelte, Vue or Preact) would replace thousands of lines of inline JS, and a charting library (uPlot is fast on a Pi) would replace hand-drawn canvas code. Bundle everything locally for offline use.
* The legacy local-sensor drivers, GPIO pin allocator and mock types can be dropped. A **simulator node** replaces them for development.

## 5.6 Open questions for the owner

> Most of these have been answered. See [06-decisions.md](06-decisions.md) for the
> answers and the questions that remain open.

1. What exactly is the fan drive (VFD model, EC fan)? Does its 0‑10 V input have a defined behaviour on signal loss? Is there a hardware e-stop in series?
2. Which physical PWM→0‑10 V module is used, and is its response linear? Is 2 kHz what it wants?
3. Load-cell balance geometry: which cells measure what, the lever arms, and the units of the current formula.
4. Is a third force or moment channel needed (the cell keyed `temp`)?
5. Network: is there an existing tunnel WLAN, or could the Pi be the access point?
6. Who uses the system (students during labs?), and is a login or PIN acceptable?
7. How long should data be kept? Are per-run exports more useful than time-range exports?
8. Is the servo / angle-of-attack feature planned?
9. Is self-update from the UI really needed?
