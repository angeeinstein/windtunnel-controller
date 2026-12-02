# Dashboard Frontend Review: `templates/index.html`, `static/js/main.js`, `static/css/style.css`

Scope: main dashboard page (`/` → `render_template('index.html')`, app.py:2477-2480). All three files were read in full. app.py was only grepped to confirm endpoint and event behaviour.

Stack: plain HTML, one 2307-line non-module script, and one stylesheet. The only library is the vendored **Socket.IO client v4.5.4** (`static/js/vendor/socket.io.min.js`, index.html:8). **There is no chart library.** Every chart (sparklines, the fullscreen graph, the sequence timeline) is drawn by hand on `<canvas>` with the 2D API. Cache busting is manual (`style.css?v=2` at index.html:7, `main.js?v=7` at index.html:623). There is no build step, no modules and no framework. All handlers are global functions wired through inline `onclick=` attributes.

---

## 1. Layout and every UI element

### 1.1 Fixed status bar (index.html:11-45; CSS `.status-bar`, style.css:32-55, 60px tall, `position: fixed`, z-index 1000)
| Element | id / handler | Behaviour |
|---|---|---|
| Connection dot and text | `#statusDot`, `#statusText` | Shows "Connecting..." until the socket connects. On `connect` the dot gets class `connected` (green) and the text reads "Connected" (main.js:266-281). On disconnect: "Disconnected". On `connect_error`: "Connection Error". The red dot pulses through CSS animation. |
| WiFi indicator | `#wifiIndicator`, `#wifiIcon`, `#wifiText` (hidden, never used) | Polls `GET /api/wifi/status` every 10 s (main.js:918). **There is no initial call**, so it shows a static 📶 for the first 10 s. Every signal level shows the same 📶 icon and only the opacity changes (main.js:891-903). 📵 means not connected. The indicator is hidden when `no_adapter` is set or on error. The tooltip shows the SSID and %. |
| **STOP (emergency stop)** | `#emergencyStopBtn` → `stopFan()` | Big red button. The status bar is fixed and every modal starts at `top: 60px` (style.css:287), so it stays visible over all modals. See §6 for the safety problems in `stopFan()`. |
| Export | `.export-btn` → `openExportModal()` | Download icon. |
| Help | `.export-btn` (reused class) → `openHelpModal()` | ? icon. |
| Settings | `.settings-btn` → `window.location.href='/settings'` | Full page navigation, which loses all client state (graph caches, sparklines). |

### 1.2 Header and footer
* `<header><h1>Wind Tunnel Control System</h1>` (index.html:47-49) is 2.5rem with 20px/30px padding. It is purely decorative and takes vertical space on a small touchscreen.
* Footer (index.html:130-132): "Last Update: `#timestamp`" (the server timestamp of the last `data_update`, formatted `en-US` HH:MM:SS, main.js:161-169) plus the author credits.

### 1.3 Live sensor readouts: `#dataGrid` (index.html:52-54; generated in main.js:58-105)
* One card is built per sensor where `enabled && showOnDashboard !== false`, from `GET /api/sensors`.
* Each card has an `<h2>` with the name, a `<span class="value" id="{sensor.id}">`, a `<span class="unit" id="{sensor.id}-unit">` and a `<canvas class="sparkline" id="sparkline-{sensor.id}">`.
* Card style: `calculated` sensors get a green left border. A sensor whose colour is exactly `#e74c3c` gets the `primary` class (red border). That is a hack where styling depends on a colour string (main.js:77-78).
* Clicking a card opens the fullscreen graph (main.js:80).
* Values are formatted in the European style: comma decimal, space as the thousands separator (`formatNumber`, main.js:172-195). The precision is `currentSettings.decimalPlaces`. Sensors whose id or name contains "rpm" get 0 decimals (main.js:223).
* Unit conversion is **heuristic, by name substring**. If the id is `velocity` or the name contains "velocity", the value is converted with `convertVelocity` (m/s, km/h, mph, knots). If the id is `temperature` or the name contains "temp", it uses `convertTemperature` (°C, °F, K) (main.js:124-128, 215-219). A sensor named "Airspeed" (the SDP811) is **not** converted.
* Grid: `auto-fit minmax(300px, 1fr)`. Media queries force 4 columns at 1600-1920px, 3 at 1200-1599px, 2 below 1199px and 1 below 768px (style.css:591-639).

### 1.4 Charts
**a) Sparklines** (main.js:350-411)
* Buffer: `sparklineData[sensorId]`, the last `MAX_SPARKLINE_POINTS = 50` *converted display* values (main.js:16-17, 230-237). At about 5 Hz that is roughly 10 s.
* All sparklines are redrawn on every `data_update` (`updateAllSparklines`). Each redraw resets the canvas size to `offsetWidth*2` (a fixed 2x scale that ignores `devicePixelRatio`) and autoscales to the min/max of the buffer. The line and gradient fill use `sensor.color`. The gradient is built as `color + '40'`, which assumes a 6-digit hex colour (see bugs).

**b) Fullscreen graph modal** (`#graphModal`, index.html:196-217; main.js:413-866)
* Data cache: `graphDataCache[sensorId] = [{timestamp, value}]`. It holds **raw SI** values and is appended on *every* `data_update` for *every* dashboard sensor, whether or not a graph is open. The cap is `MAX_CACHE_POINTS = 36000` (the comment says "2 hours at 200ms") and it is trimmed with `shift()` (main.js:239-249).
* On open: `GET /api/historical-data` for the last 30 min (`max_points=100000`), merged with newer live points (main.js:500-522).
* Time window: `graphZoomX * 1000` seconds. The default is 0.01, which gives a 10 s window, and the range is 0.01-1.0, which gives 10 s to 1000 s. The UI shows this as "X: 1%" (main.js:447), which is confusing.
* Y zoom: `graphZoomY`, range 0.01-10, scaling around the centre of the visible data's min/max.
* Live mode (`graphScrollOffset === 0`): the right edge is the timestamp of the newest data point. Scrolled mode uses `now - offset`.
* Rendering: a `requestAnimationFrame` loop runs at the display refresh rate (about 60 fps) even when no new data has arrived. It draws a 5-line horizontal grid with Y labels, 6 vertical time labels ("-12.3s"), the axis title "Time (seconds ago)", a hard-coded blue `#3498db` line with a gradient fill, and a red marker with a value label on the newest point. There are no units and no unit conversion. Colours are hard-coded for a light theme (main.js:535-741).
* Lazy history: if the requested window starts more than 60 s before the oldest cached point, the loop `await`s another 30-min fetch and prepends it (main.js:551-560).
* Interaction:
  * Mouse wheel scrolls back in time by **1 s per tick**, regardless of zoom, up to 24 h (main.js:855-866). There is **no zoom with a mouse** on desktop.
  * Touch: a 2-finger pinch is direction sensitive. Horizontal (cos > 0.7) zooms X, vertical zooms Y, diagonal zooms both (main.js:764-794). A 1-finger drag pans through time, clamped to the cached data (main.js:795-819).
  * "Reset Zoom" button. The header shows `#zoomX`, `#zoomY` and a `#scrollIndicator` ("📜 -Ns").
  * Close button (X). There is no backdrop click or Esc key.

**c) Sequence timeline preview** (`#sequenceTimeline`, a fixed 800×200 canvas; main.js:1738-1872). This is a static plot of the planned airspeed profile (see §4).

### 1.5 Control panel (index.html:57-127)
* Title `#controlPanelTitle`: "Airspeed Control (PID)" or "Manual Fan Control".
* **Sequences** button → `openSequenceModal()`.
* **Mode toggle** (`#modeToggle`, a hidden checkbox with a hand-built slider `#modeToggleBg` and `#modeToggleSlider`). Only the word "Manual" is printed next to it; the PID side has no label. Unchecked means PID (the default on every page load), checked means Manual. `toggleControlMode()` (main.js:1153-1183) only swaps the visibility of `#pidControls` and `#manualControls` and recolours. **It is purely client-side, never talks to the server, and is not derived from server state.**
* **Unified status row** (`#controlStatusIndicator`, `#controlStatusText`, `#controlStatusInfo`), driven by `updateUnifiedStatus()` (main.js:1185-1209):
  * Manual mode shows "FAN: ON/OFF" and the info text "🛡️ Safety Active". That text is always shown and is misleading (see §6).
  * PID mode shows "PID: ACTIVE/OFF" and the info text from a hidden `#pidSensorName` element, which in practice is never filled (see §6).
* **PID controls** (`#pidControls`):
  * A three-column readout: Target `#pidTarget`, Actual `#pidActual`, Fan `#pidFanSpeed`. Values only appear while PID runs (from `pid_update`) and reset to "--" when it stops.
  * Target slider `#targetAirspeed`, range 0-30 m/s, step 0.5, default 10. The label is hard-coded in m/s and ignores the `velocityUnit` setting. `oninput` only updates the label. **The setpoint is not sent until Start is pressed again.**
  * **Start** → `startPID()`. If PID is already running (checked with a GET), it POSTs `/api/pid/setpoint` instead, so Start doubles as "apply new setpoint". **Stop** → `stopPID()`.
* **Manual controls** (`#manualControls`, hidden by default):
  * Slider `#fanSpeed`, 0-100 %. The label updates live but the value is **only sent on Start**.
  * **Start** → `startFan()`. It first checks `/api/pid/status` and refuses with an alert if PID is running. **Stop** → `stopFan()`, the same full emergency-stop chain as the status bar STOP.
  * While PID runs, the manual Start button and slider are disabled (main.js:1469-1478).

### 1.6 Emergency stop
See `stopFan()` (main.js:1244-1296) and §6 S1-S3. The client runs these steps in order, awaiting each one:
1. `POST /api/sequence/stop`
2. `POST /api/pid/autotune/stop`, but only if `window.pidAutoTuning` is set
3. `GET /api/pid/status`
4. `POST /api/pid/stop` if it was running
5. `POST /api/fan/stop`

The "fallback" in the catch block re-sends the same `/api/fan/stop` request. The comment calls it a "direct GPIO stop", which it is not.

### 1.7 Sequences modal
See §4 for the details. It has a **Run** tab (saved list, timeline preview, Start/Pause/Stop, loop checkbox, progress panel) and an **Edit** tab (name, "loop by default", step cards, Save/Delete/Clear).

### 1.8 PID auto-tune UI
**There is none on the dashboard.** Auto-tune lives only in settings.html (it sets `window.pidAutoTuning` at settings.html:3042-3108). The dashboard only:
* describes auto-tune in the Help modal (index.html:450-458), and
* checks `window.pidAutoTuning` in `stopFan()` (main.js:1254). That variable is never set on the dashboard page, so the check is dead code here and creates a safety gap (§6 S2).

### 1.9 Help and documentation modal (`#helpModal`, index.html:384-622)
Static HTML with a left navigation bar (`showHelpSection(name)`, main.js:958-982) and six sections:
* **Quick Start**: basic operation (cards, mode toggle, Start, STOP) and an interface overview.
* **PID Control**: usage steps, auto-tune steps ("Settings → PID Control tab, setpoint 10-15 m/s, 2-3 min, parameters applied automatically"), manual tuning ranges (Kp 1-3, Ki 2-5, Kd 0.5-2, min fan 15-20 %), and a tip that claims "setpoint rate limiting (3 m/s per second) and anti-windup".
* **Sensors**: claims support for UDP ESP32, I2C (BMP280, BME280, SDP8xx, MPU6050, INA219, VL53L0X), ADC (ADS1115/MCP3008), GPIO/DHT, 1-Wire DS18B20 and calculated formula sensors (`sqrt`, `abs`, `max`, `min`, with the example `sqrt(max(0, differential_pressure * 2 / 1.225))`).
* **Data Export**: steps and format.
* **Troubleshooting**: connection, PID, UDP sensors (ports 5005/5006/5007), sensor errors.
* **About**: features, stack, credits.

Inaccuracies to fix in a rewrite:
* "Click **Export**". No such button exists; picking a drive starts the export immediately.
* "Timestamp (ISO 8601 format)". The server writes a raw Unix float (app.py:3782-3787).
* "Metadata header with sensor information". There is only one header row: `Timestamp, Sequence, Step, <sensor ids>`.
* "Settings: …and export data". Export is on the dashboard.
* "Refresh (F5)" and "console (F12)" make little sense on a kiosk touchscreen.

The modal is opened with `display = 'block'` (main.js:949) while every other `.graph-modal` uses `flex`. There is a stray HTML comment `<!-- Help & Documentation Modal -->` placed right above the *Sequence* modal (index.html:218-219).

### 1.10 Recording and logging controls
**There are none.** Logging is continuous and server-side: every background-loop sample goes into SQLite, tagged with `sequence_name` and `step_number` while a sequence runs, plus hidden "system data" (fan power and PID setpoint; app.py write_sensor_data_to_db). The dashboard has no start/stop recording, no run or experiment markers, no annotations and no "clear data". The only link from the UI is the export time range.

### 1.11 Export modal (`#exportModal`, index.html:135-193; main.js:920-1141)
* Time range radios: `all`, `last_minutes` (number input, default 60, 1-1440) and `last_hours` (default 24, 1-168). `updateTimeRangeUI()` is an empty stub (main.js:1126-1129).
* USB drive list from `GET /api/export/usb-drives`, rendered as `.usb-drive-item` tiles. **Tapping a drive immediately starts the export.** There is no confirmation step.
* Progress bar driven by the socket event `export_progress`. On success the modal shows "✓ Export Complete! N rows × M columns exported to file" and closes itself after 3 s. On failure it shows an error and the list again.
* Buttons: Close and ↻ Refresh. There is **no Cancel button**, even though two `cancelExport()` functions exist.
* There is no eject/unmount function, no download-to-browser option (only USB on the Pi) and no date-range picker, although the server supports `time_range: 'date_range'` with `start_time`/`end_time` (app.py:3713-3744).

---

## 2. Backend interface

### 2.1 HTTP calls made by main.js / index.html
| # | Method & URL | Caller (main.js line) | Request payload | Response fields used |
|---|---|---|---|---|
| 1 | GET `/api/settings` | `loadConfiguration` :41 | n/a | Whole object replaces `currentSettings`. Uses `velocityUnit`, `temperatureUnit`, `decimalPlaces`. |
| 2 | GET `/api/sensors` | `loadConfiguration` :44 | n/a | Array of `{id, name, type, unit, color, enabled, showOnDashboard}`. Side effect: if empty, the server writes DEFAULT_SENSORS into the settings file (app.py:2524-2533). |
| 3 | GET `/api/historical-data?sensor=&start_time=&end_time=&max_points=100000` | `loadHistoricalData` :472 | query string (Unix seconds) | `status`, `data: [{timestamp, value}]`. Ignored: `buffer_start`, `buffer_end`, `total_points`, `returned_points`. |
| 4 | GET `/api/wifi/status` | `updateWiFiStatus` :876 (every 10 s) | n/a | `no_adapter`, `connected`, `ssid`, `signal_percent` |
| 5 | GET `/api/export/usb-drives` | `loadUSBDrives` :992 | n/a | `drives: [{name, path, size}]` |
| 6 | POST `/api/export/data` | `exportToUSB` :1080 | `{drive_path, time_range: 'all'\|'last_minutes'\|'last_hours', time_value: int}` | `status`, `rows_exported`, `columns`, `filename`, `message`. The request is synchronous and the server writes the whole CSV before it responds. |
| 7 | GET `/api/pid/status` | `startFan` :1214, `stopFan` :1261, `startPID` :1373, `loadPIDStatus` :1523 (**never called**) | n/a | `running`. `loadPIDStatus` would also use `target_speed`, `sensor_id`. Also returned and unused: duplicates `enabled`, `target_airspeed`, `current_*`, `control_output`, `auto_tuning`, kp/ki/kd. |
| 8 | POST `/api/fan/start` | `startFan` :1226 | `{speed: int 0-100}` | `status`, `message` |
| 9 | POST `/api/fan/stop` | `stopFan` :1273, :1291 | none | `status`, `message`/`error` |
| 10 | GET `/api/fan/status` | `loadFanStatus` :1342 (only called from the `fan_emergency_stop` handler) | n/a | `running`, `speed`. Also returned: `pwm_pin`, `safety_enabled` (hard-coded True), `heartbeat_age`, `safety_timeout`. |
| 11 | POST `/api/pid/start` | `startPID` :1395 | `{target_airspeed: float}` | `status`, `message`/`error`. Server returns 400 if PID is already running or no airspeed sensor is configured. |
| 12 | POST `/api/pid/setpoint` | `startPID` :1378 | `{target_airspeed: float}` | `status` |
| 13 | POST `/api/pid/stop` | `stopPID` :1415, `stopFan` :1266 | none | `status`. The server also sets the fan to 0. |
| 14 | POST `/api/pid/autotune/stop` | `stopFan` :1255 (only if `window.pidAutoTuning`, which is always false here) | none | ignored |
| 15 | GET `/api/sequence/list` | `loadSavedSequences` :1648 | n/a | `status`, `sequences: {name: {steps: [...], loop: bool}}` |
| 16 | POST `/api/sequence/save` | `saveSequence` :2246 | `{name, sequence: {steps, loop}}` | `status`, `message`. Upsert by name with no overwrite warning. |
| 17 | POST `/api/sequence/delete` | `deleteSequenceFromList` :2033, `deleteCurrentSequence` :2280 | `{name}` | `status`, `message` |
| 18 | POST `/api/sequence/start` | `startSequence` :1883 | `{name, loop: bool}` | `status`, `message`. The server **auto-starts PID** if needed, at the first step's start speed. |
| 19 | POST `/api/sequence/pause` | `pauseSequence` :1914 | none (it toggles) | `status`, `paused` |
| 20 | POST `/api/sequence/stop` | `stopSequence` :1943, `stopFan` :1248 | none | `status` |
| 21 | GET `/api/sequence/status` | `checkSequenceStatus` :2004 | n/a | Only `sequence_status.active` is used. Ignored: `paused`, `loop_enabled`, `step_index`, `step_count`, `current_step`, `step_elapsed`, `step_duration`, `step_progress`. |
| n/a | GET `/settings` | index.html:38 | page navigation | n/a |

Response conventions are inconsistent. Most endpoints use `{status: 'success'|'error', message}`, but `/api/wifi/status` and `/api/fan/status` have no `status` field, `/api/sensors` returns a bare array, and `/api/pid/autotune/stop` returns `error` instead of `message`. The client handles this with `data.message || data.error || 'Unknown error'` in several places.

### 2.2 Socket.IO
**Emitted by the client**
| Event | When | Payload |
|---|---|---|
| `heartbeat` | Every 3 s while connected (main.js:309-317) | none. The server returns an ack `{status, timestamp}`, which is ignored. |
| `request_data` | On connect (main.js:280) and every 5 s as a "backup" poll (main.js:334-338) | none. The server replies to this client only with `data_update` built by `generate_mock_data()` (app.py:4866-4869), which is a fresh sensor read outside the background loop. |

**Listened to by the client**
| Event | Handler | Payload (as sent by app.py) | Notes |
|---|---|---|---|
| `connect` | main.js:266 | n/a | Reloads config and rebuilds cards, starts the heartbeat, sends `request_data`. Does **not** resync PID, fan or sequence state. |
| `disconnect` | main.js:283 | n/a | Stops the heartbeat and updates the status text. Controls stay enabled. |
| `connect_error` | main.js:295 | error | Status text only. |
| `settings_updated` | main.js:108 | the full `current_settings` object | Updates units, then calls `loadConfiguration()`, which fetches settings again and rebuilds all cards. |
| `data_update` | main.js:328 | `{timestamp: unix_float, <sensor_id>: number, ...}` (SI units), broadcast at about 5 Hz (the loop sleeps 200 ms; UI decimation is 100 ms) | Logged with `console.log` on every message. |
| `fan_emergency_stop` | main.js:302 | `{reason, timeout}` | Blocking `alert()`, then `loadFanStatus()`. **The server-side safety is disabled: `FAN_SAFETY_TIMEOUT = 0` (app.py:441)**, so in practice this never fires. |
| `pid_status` | main.js:1548 | n/a | **Dead listener. The server never emits `pid_status`.** |
| `pid_update` | main.js:1562 | `{running, target_speed, current_speed, fan_speed, enabled}` at 10 Hz, **only while PID is enabled** (app.py:1051) | Ignored when `running` is false. Contains no `sensor_id`. |
| `export_progress` | main.js:1070 (registered per export, removed with `socket.off`) | `{progress: int%, current, total}` | Broadcast to every client. |
| `sequence_progress` | main.js:1569 | `{step_index, step_count, step_progress (0-100), elapsed, duration}` at 10 Hz | |
| `sequence_complete` | main.js:1573 | `{timestamp}` | Resets the sequence buttons. |
| `sequence_loop` | main.js:1577 | `{timestamp}` | `console.log` only. |

Server emits the dashboard ignores: `sensor_added` (app.py:1627, 4262), so a newly auto-created UDP sensor only appears after a reload or reconnect, and `update_progress` (used by settings).

---

## 3. Client-side state management

### 3.1 Globals (all top-level `let`/`const`, shared mutable state)
* Config: `currentSettings` :5, `sensors` :12, `elements` :13 (a DOM-ref map keyed by **sensor id**, mixed with `timestamp`/`statusDot`/`statusText`).
* Data: `sparklineData` :16, `MAX_SPARKLINE_POINTS` :17, `graphDataCache` :21, `UPDATE_INTERVAL_MS = 200` :22 (only used in unused locals).
* Graph: `currentGraphKey`, `fullscreenAnimationFrame`, `graphZoomX`, `graphZoomY`, `graphStartTime` (written but never read), `graphScrollOffset`, `historicalData` (never used), `isLoadingHistorical` :25-32. Touch: `touchStartDistance`, `touchStartAngle` (never read), `touchStartZoomX/Y`, `touchStartX/Y`, `touchStartScrollOffset`, `isPanning` :414-421.
* Heartbeat: `heartbeatInterval`, `HEARTBEAT_INTERVAL_MS = 3000` :35-36.
* Export: `selectedUSBDrive` (written but never read), `exportAbortController` :921-922.
* Control: `pidRunning`, `fanRunning` :1149-1150.
* Sequences: `currentSequenceData`, `selectedSequenceName`, `sequenceSteps` :1598-1600.
* Cross-page: `window.pidAutoTuning`, which only exists on the settings page.
* There is no use of `localStorage` or `sessionStorage`. The mode toggle, zoom and selected sequence are all lost on reload.

### 3.2 How PID and fan state are synced
* **Page load:** `loadPIDStatus()` and `loadFanStatus()` are defined but **never called on load**. Grep finds no DOMContentLoaded or init call; `loadFanStatus` is only called from the `fan_emergency_stop` handler and `loadPIDStatus` is never called at all.
  * PID: if PID is running, the UI catches up within about 100 ms through `pid_update` pushes. The target slider is **not** synced to the server setpoint because `pid_update` does not touch the slider. Only `loadPIDStatus` would do that, and it is dead.
  * Manual fan: **never synced.** After a reload while the fan runs manually, the UI shows "FAN: OFF" with the slider at 0.
* **Push vs poll:**
  * PID values are pushed (`pid_update`, 10 Hz).
  * Sequence progress is pushed.
  * Fan state is **neither pushed nor polled**. It only changes locally after this client's own HTTP calls.
  * Sensor data is pushed, plus the 5 s `request_data` poll.
  * WiFi is polled every 10 s.
  * Sequence status is pulled once, when the modal opens.
* **Stale state:**
  * The server only emits `pid_update` while PID is enabled. If PID stops for any reason other than this client's own Stop button (another client, `/api/pid/stop` from settings, the autotune finishing, a server error), **this client shows "PID: ACTIVE" with frozen numbers indefinitely.**
  * Fan changes made by other clients are invisible.
  * The mode toggle is local only. A second client can be in Manual mode while the first runs PID.
* **Optimistic and check-then-act:**
  * `startPID` does GET status and then POSTs start or setpoint. Two clients can race; the server's 400 shows up as an alert.
  * `startFan` does GET PID status and then POSTs fan start. The server has no interlock on `/api/fan/start`, so a manual start while PID is running will fight the PID loop.
  * `stopFan` does GET status and then stops PID.

### 3.3 Reconnect behaviour
* The Socket.IO client auto-reconnects with default backoff.
* On every (re)connect, `loadConfiguration()` re-fetches settings and sensors and **rebuilds every card**. The sparkline buffers survive because they live in a global keyed by id.
* The heartbeat restarts and a `request_data` is sent.
* **PID, fan and sequence state are not refreshed on reconnect.** Anything that changed during the outage stays stale until the next `pid_update`, and a PID that stopped during the outage stays shown as ACTIVE.
* While disconnected, no controls are disabled. HTTP calls may still succeed, since the server is up and only the socket dropped. Nothing indicates that displayed values are stale except the status text.
* The heartbeat is meant to auto-stop the fan when no client is connected, but it is disabled server-side (`FAN_SAFETY_TIMEOUT = 0`). Even if it were enabled, the server keeps a single global `last_heartbeat`, so *any* connected client, such as a forgotten laptop tab, keeps the fan alive.
* `alert()` blocks the JS thread. While any alert or confirm dialog is open, no heartbeats are sent and no data is processed. If the timeout were ever enabled, an error alert could itself trigger an emergency stop.

---

## 4. Sequence feature in detail

### 4.1 Data model (persisted server-side in `sequences.json`, a dict keyed by name)
```json
{
  "<name>": {
    "loop": false,
    "steps": [
      {"type": "ramp", "duration": 10, "start_airspeed": 0, "end_airspeed": 10, "servo_angle": 0},
      {"type": "hold", "duration": 10, "airspeed": 10},
      {"type": "step", "duration": 10, "airspeed": 15},
      {"type": "sine", "duration": 30, "center_airspeed": 10, "amplitude": 5, "period": 5}
    ]
  }
}
```
* The name is the primary key. There is no id, no description, no created/modified timestamps and no versioning. Renaming in the editor creates a new entry and leaves the old one in place.
* `servo_angle` is always added (main.js:2091) and the editor labels it "[Future]" (main.js:2177-2180). The server ignores it (app.py: `# TODO: Implement servo control`).
* `hold` and `step` are **identical** on the server: both hold `airspeed` for `duration`. They differ only in the timeline preview, where `step` uses `moveTo` and draws a jump while `hold` draws a connecting line (main.js:1801-1812).
* Switching a step's type does not remove the old type's fields (`updateStepType`, main.js:2189-2205), so saved JSON accumulates stale keys.
* All speeds are m/s. Duration is in seconds.

### 4.2 Editor (Edit tab)
* `sequenceSteps` is the working copy. `loadSequenceForEdit` deep-copies a saved sequence through a JSON round-trip.
* `addSequenceStep` (main.js:2072-2095) appends a ramp from the previous step's end speed to that speed plus 10, lasting 10 s. There is no upper clamp, so it can exceed the 30 m/s slider maximum and the tunnel's capability.
* Each step card is rendered by building an HTML string (main.js:2097-2187). It has a type `<select>`, a duration field, type-specific number fields, the servo field and ↑ ↓ × buttons. Inputs write back through `onchange="updateStepField(i, field, parseFloat(this.value))"`. There is no validation: an empty field becomes `NaN`, `JSON.stringify` turns that into `null`, and the server then fails on `elapsed < None`, which sets `active = False` with only a server-side log.
* The rendering treats `duration: 0` as 10 (`step.duration || 10`), but the server runs it as a 0 s step. That is an inconsistency.
* Save (`saveSequence`) requires a name and at least one step, then switches to the Run tab. Delete (`deleteCurrentSequence`) deletes whatever name is typed into the name field. Clear resets the editor.
* The **Delete** button (index.html:373) and the step × button (main.js:2117) use `var(--danger-color)`, which **is not defined** anywhere in style.css. They render with a transparent background and white text, so they are nearly invisible.

### 4.3 Run tab
* The list shows each sequence's name, "N steps", an Edit button and a × delete button (with confirm). Clicking a row selects it (`selectSequence`, main.js:1708-1736): the row is highlighted by matching name text, the loop checkbox is set from the saved `loop`, the timeline is drawn and Start is enabled.
* Timeline (main.js:1738-1872) draws the full profile on a fixed 800×200 canvas with markers numbered per step. It has no grid, no Y tick values and a hard-coded dark-grey palette.
* Start calls `POST /api/sequence/start {name, loop}` with the run-tab checkbox, which overrides the saved default. Pause toggles and relabels the button to Pause or Resume. Stop calls `POST /api/sequence/stop`.
* Progress panel: "Step i of n", step % with a bar, the current step type (looked up client-side in `currentSequenceData`), elapsed and duration.

### 4.4 Execution: **server-driven**
* `/api/sequence/start` starts a daemon thread, `sequence_execution_thread` (app.py:4914-5034), that runs at 10 Hz. It computes the setpoint for the current step (ramp interpolation, sine with negative values clamped to 0) and writes it into the running PID controller (`update_pid_setpoint`). It emits `sequence_progress` on every tick and `sequence_loop` or `sequence_complete` at the end.
* If PID is not running, the server **auto-starts PID** at the first step's start speed. It requires an airspeed sensor to be configured.
* The browser only displays progress. Closing the tab does not stop the sequence, and with the fan safety disabled nothing else does either.
* Consequences a rewrite should decide on deliberately:
  * **When a sequence completes, PID stays running at the last setpoint and the fan keeps blowing.** `sequence_complete` only resets the modal buttons.
  * The modal's **Stop button stops the sequence but not PID or the fan**. Only the global STOP does that.
  * Pressing the PID panel's Stop during a sequence disables PID and stops the fan, but the sequence thread keeps "running". Its setpoint updates become no-ops while it keeps emitting progress.
  * Pause freezes the setpoint, but the step's elapsed time is wall-clock from `step_start_time` and is not adjusted on resume (app.py). A pause longer than the step's remaining time therefore skips the rest of the step. This is a server bug, but users will see it as a client-visible feature bug.
  * Setpoint changes pass through the PID's setpoint rate limiter (3 m/s² according to the help text), so steep ramps and sines are flattened.
  * CSV export tags each sample with `sequence_name` and `step_number`. This is the only form of "run recording".

### 4.5 Client-side sequence bugs
* `openSequenceModal` resets `currentSequenceData = null` and `selectedSequenceName = null` (main.js:1606-1607). If the modal is reopened while a sequence runs, `checkSequenceStatus` restores the buttons but **not** the paused label, the selection or the step type (shows "-"). It ignores everything in the status response except `active`.
* If the user selects sequence B while A is running, progress shows B's step types (main.js:1979-1982). Start is also re-enabled for B, and starting it silently replaces A.
* After Stop, Start is re-enabled even when nothing is selected. Start shows an alert in that case.
* `startSequence` success sets `disabled` and opacity but not `cursor`. The cursor state is inconsistent in several places.
* `drawSequenceTimeline` divides by `maxSpeed`. If every speed is 0, `maxSpeed = 0` and the result is NaN or Infinity, so nothing draws. An empty steps array gives `Math.max() = -Infinity`.
* `lastX` and `lastY` are computed but never used (main.js:1793-1849).
* The sequence list's `sequence.steps.length` throws on a malformed entry, which kills the whole list render.

---

## 5. Touchscreen and kiosk considerations
* `<meta name="viewport" ... user-scalable=no>` (index.html:5) disables browser pinch zoom, so the custom pinch on the graph works.
* `@media (hover: none) and (pointer: coarse)` (style.css:576-589) enlarges `.control-btn` (25px/35px padding, 1.4rem), card padding and `.value` (3.5rem).
* Top-bar buttons are 44×44 (Export, Help, Settings) and STOP is 50×50 with a 3px white border. STOP has inline `padding: 8px 16px` with the text "STOP" in a fixed 50px width (index.html:21 vs style.css:134-135), so the text overflows or is cramped. The status bar uses `justify-content: space-between` plus `margin-left: auto`.
* Graph canvas: `touch-action: none` (style.css:390), pinch zoom by direction and one-finger pan. There is no double-tap reset; Reset Zoom is a button.
* **There is no on-screen keyboard** in the page. Text and number inputs depend entirely on an OS-level virtual keyboard: sequence name, every step field, and the export minutes and hours. No kiosk or keyboard configuration was found in the repo by grep. Number inputs have no +/- steppers sized for touch.
* Small touch targets:
  * step ↑ ↓ × buttons (padding 4px 8px, main.js:2115-2117)
  * 18px checkboxes
  * default-size radio buttons
  * the 48×24 mode toggle
  * range sliders with `-webkit-appearance: none` but **no thumb styling**, which leaves a small default thumb
* Hover effects stick after a tap on touch screens: cards `translateY(-5px)`, the settings icon rotates 90°, buttons lift.
* Native `alert()` and `confirm()` are used about 25 times. They are ugly in kiosk Chromium and block the JS thread (see §3.3).
* Modals are full screen below the status bar. Export and Sequence close when the bare modal background is clicked (main.js:1582-1592), which is easy to hit by accident on touch. Help and Graph do not have this.
* The layout targets 1080p (style.css:591 comment "Responsive Design for 1080p"). On a typical 800×480 or 1024×600 Pi panel, the 60px bar, the large header and the 300px-minimum cards push the control panel below the fold. You have to scroll to reach PID Start and Stop, although the global STOP stays visible.
* Help text tells users to press F5 and F12, which is not possible on a kiosk.
* There is no dark mode or night theme. The fullscreen graph colours are hard-coded light.
* Performance on a Pi:
  * a 60 fps rAF graph loop that filters the whole cache and spreads into `Math.min/max` every frame
  * a forced reflow per element per update (`void el.offsetWidth`, main.js:256-262)
  * `console.log` of every data packet (main.js:329)
  * `shift()` on arrays of 36,000 entries
  * sparkline canvases resized on every update
  * per-sensor 2 h caches maintained even when no graph is open

---

## 6. Code quality: bugs, dead code, races, inconsistencies

### 6.1 Safety-relevant (highest priority)
* **S1. Emergency stop is a slow sequential chain** (main.js:1244-1296). The actual `/api/fan/stop` happens only after up to four awaited round-trips: sequence stop (which joins the server thread for up to 2 s), an optional autotune stop, a PID status GET and a PID stop. A slow or hung earlier call delays the fan stop. A rewrite needs one atomic server endpoint, ideally over the already-open socket, that latches everything off.
* **S2. STOP does not stop an auto-tune** started from settings.html. `window.pidAutoTuning` only exists on that page (settings.html:3042), and the autotune thread calls `set_fan_speed()` itself, checking only `pid_state['auto_tuning']` (app.py:3428-3463). After pressing the dashboard STOP the fan stops and the autotune turns it back on. `/api/pid/status` returns `auto_tuning`, but the dashboard never uses it.
* **S3. "🛡️ Safety Active"** is always shown in Manual mode (main.js:1197), but `FAN_SAFETY_TIMEOUT = 0` (app.py:441) disables the heartbeat watchdog. The 3 s heartbeat is wasted traffic and the label is false.
* **S4. Stale "PID: ACTIVE"** (§3.2). The UI cannot show that PID stopped unless this client stopped it.
* **S5. Manual fan state is never loaded**, so after a reload a running fan shows "FAN: OFF".
* **S6. Sequence completion and sequence Stop leave the fan running** (§4.4).
* **S7. No server interlock** between manual fan start and PID; the client check is the only guard (main.js:1212-1222).
* **S8. `alert()` blocks the heartbeat** (§3.3).

### 6.2 Functional bugs
| Line(s) | Bug |
|---|---|
| main.js:175, 222 | `currentSettings.decimalPlaces \|\| 2` turns a configured **0 decimals into 2**. The server allows 0-5. |
| main.js:124-128, 215-219 | Unit conversion by name substring. "Airspeed" and "Speed" are not converted, while any name that contains "temp" (for example "Attempt" or "Temporary") is treated as a temperature. The PID panel and slider are always m/s, so with km/h selected the card shows km/h and the panel shows m/s. |
| main.js:230-237 | The sparkline buffer stores *converted* values. Changing the unit mixes units within the buffer. |
| main.js:243 / 681 | The fullscreen graph plots raw SI values with no unit, so it disagrees with the card when a non-SI unit is selected. |
| main.js:395-396 | `color + '40'` only works for `#rrggbb`. An `rgb()`, named or `#rgb` colour makes `addColorStop` throw. That aborts `updateAllSparklines` inside the `data_update` handler, so later sparklines and the highlight step are skipped on every update. |
| main.js:490-543 | Race: `openFullscreenGraph` awaits the history fetch *before* adding listeners and starting the rAF loop. If the user closes the modal during the fetch, the loop starts afterwards and runs forever invisibly. Opening a second graph quickly creates two loops, and `fullscreenAnimationFrame` only tracks one. Similarly, if close happens while `drawFullscreenGraph` is awaiting a lazy load (main.js:553), the loop re-schedules itself after `cancelAnimationFrame`. |
| main.js:551-560 | **Refetch storm.** When the requested window starts more than 60 s before the oldest data the DB has (for example right after startup, or with zoom set to 1000 s), every frame re-requests history, which comes back empty, then re-requests again. This is an unbounded serial loop of `/api/historical-data` calls. |
| main.js:545-576, 655 | Live-mode right edge uses the server timestamp, while the "-Ns" labels and scrolled mode use the client's `Date.now()`. On a remote client with clock skew the labels are wrong or the view is offset. |
| main.js:683-691 | Points outside the Y range are skipped rather than clipped, so the line jumps across gaps. |
| main.js:246-249 | The cache cap only drops one point per update. After history prepends it can exceed 36k indefinitely. Caches are kept for all sensors even when no graph is open. |
| main.js:795-819 vs 551 | Pan is clamped to cached data, so panning can never trigger more history loading; only the wheel can. On touch-only kiosks history is therefore limited to the initial 30 min. |
| main.js:855-866 | Wheel moves 1 s per tick regardless of window size (up to 1000 s). There is no wheel or mouse zoom. |
| main.js:85, 95 | Sensor ids are used as raw DOM ids. Ids such as `timestamp`, `statusText`, `pidTarget` or `fanSpeed` would collide with static elements. |
| main.js:83, 86, 997-1001 | `sensor.name`, `sensor.unit` and USB `drive.name`/`drive.path` are interpolated into `innerHTML` and, for drives, into an inline `onclick='...'` string. An apostrophe in a volume label breaks export, and HTML in a name (UDP-auto-created sensors) is injected. |
| main.js:1021 | `selectUSBDrive` relies on the implicit global `event`, which is non-standard. |
| main.js:1027 and 1131 | **`cancelExport` is defined twice.** The second silently overrides the first, and **neither is referenced** by any button. AbortController cancellation would not stop the server-side export anyway. |
| main.js:1070, 943, 1094 | `socket.off('export_progress')` removes *all* listeners for that event. `export_progress` is broadcast, so two clients exporting at once see each other's progress. |
| main.js:341-344 | Extra `startBtn` click listener with a "TODO: Implement start functionality" comment. It runs alongside `onclick="startFan()"` and only logs. |
| main.js:1205, 1490, 1537, 1554 | `#pidSensorName` (a hidden legacy element) is only filled from `pid_status` (never emitted) or `loadPIDStatus` (never called). `pid_update` has no `sensor_id`, so the PID status-info slot is always empty. |
| main.js:1482-1488 | `.toFixed` on push data. A `null` `current_speed` (no sensor reading) throws inside the socket handler. |
| main.js:1359-1411 | Moving the target slider does nothing until Start is pressed again. There is no visual cue that the slider differs from the active setpoint. The slider is never synced from the server. |
| main.js:256-262 | Adds class `updated` and forces a reflow on every element on every update, but **no `.updated` CSS rule exists**. Pure cost. It also hits timestamp, status and unit elements. |
| main.js:113 + 268 | `settings_updated` triggers a second settings GET and a full card rebuild. Connect also triggers a rebuild. |
| main.js:918 | No initial WiFi status call. All four signal branches set the same icon. |
| main.js:1100-1102 | The auto-close after a successful export can close a modal the user has reopened for a second export. |
| main.js:1979-1982, 1606-1607, 2002-2023 | Sequence progress and modal-reopen bugs (§4.5). |
| main.js:2133 etc. | NaN or empty inputs are saved as `null` and crash the server step (§4.2). |
| main.js:1761-1765 | Timeline divide-by-zero and `-Infinity` cases (§4.5). |
| style.css / index.html | **Undefined CSS variables**: `--danger-color` (index.html:373, main.js:2117, giving invisible Delete and × buttons), `--background-color` (main.js:1658, 1720, 2124-2179), `--input-bg` (index.html:162, 168). |
| style.css:110 and 604 | `@keyframes pulse` is defined twice. The second, which adds `scale(1.1)`, wins for the status dot and the indicators. |
| style.css:413-441 vs 525-539 | The PID and manual **Stop** buttons carry both `control-btn` and `danger-btn`. `.danger-btn`, declared later, overrides padding and font, so Stop is smaller than Start. `.control-btn:hover:not(:disabled)` has higher specificity than `.danger-btn:hover`, so **Stop turns blue (#2980b9) on hover/tap**. |
| style.css:630-631 | `header { flex-direction: column }` on a header that is not a flex container has no effect. |
| index.html:218-219 | Misplaced "Help & Documentation Modal" comment. |

### 6.3 Dead and half-finished code
* `loadPIDStatus()` (main.js:1521) is never called. `loadFanStatus()` is only called from the effectively dead `fan_emergency_stop` handler.
* `socket.on('pid_status')` (main.js:1548) has no emitter. `socket.on('sequence_loop')` only logs.
* Both `cancelExport()` copies are dead. `exportAbortController` is only useful to them. `selectedUSBDrive` is never read. `updateTimeRangeUI()` is an empty stub.
* `graphStartTime`, `historicalData`, `touchStartAngle`, `updateIntervalSec` (main.js:806, 858), `newestCached` (main.js:547), `lastX`/`lastY` (main.js:1793), `#wifiText`, `.spinner` CSS and `.updated` are written or declared but unused.
* "Legacy compatibility" hidden elements are created on the fly: `fanIndicator`, `fanStatusText`, `pidIndicator`, `pidStatusText`, `pidSensorName` (main.js:1302-1317, 1435-1457). They are leftovers from an earlier layout.
* The `window.openFullscreenGraph`/`closeFullscreenGraph`/`resetZoom` exports (main.js:869-871) are redundant because all top-level functions are already global.
* Half-finished: the servo angle field "[Future]"; `window.pidAutoTuning` cross-page coupling; the server's `date_range` export with no UI; the heartbeat safety that is disabled server-side.
* Misleading comments: "20 points at 500ms" (main.js:27, 439) and "200ms (5Hz)" versus the server's "10Hz" decimation and "always 500ms" (app.py:2820). The actual rate is about 5 Hz.

### 6.4 Duplication and style
* Inline styles dominate index.html, and the step editor repeats the same 200-character style string on every input (main.js:2111-2182). The CSS file covers less than half the UI.
* The enable/disable-button snippet (`disabled` + `opacity` + `cursor`) is copy-pasted about seven times (main.js:1609-1612, 1893-1902, 1948-1957, 1990-1999, 2009-2018, 2050-2053, 1470-1478). The Pause/Resume SVG markup appears three times. The two delete-sequence functions duplicate each other. The confirm-then-POST pattern is repeated.
* Error-message extraction is duplicated (`data.message || data.error || ...`).
* Unit-conversion detection is duplicated between `updateUnitLabels` and `updateDisplay`.

### 6.5 Naming and semantic inconsistencies
* Colour tokens are misnamed: `--accent-color` is **red** (#e74c3c) and is used for "PID ACTIVE", the Sequences button, the help accents and error text, the same colour as STOP and danger. `--primary-color` is dark navy and means "fan ON". The PID-active indicator is therefore red like an alarm.
* PID field names: `target_speed` vs `target_airspeed`, `current_speed` vs `current_airspeed`, `fan_speed` vs `control_output`, `running` vs `enabled`. The server sends both variants of each; the client mixes them.
* "Step" means both a sequence entry and a step type. `hold` and `step` behave identically.
* Number formatting: cards use a comma decimal (`10,00`), while the PID panel and slider labels use `toFixed` (`10.0`) and inputs use a dot.
* The mode toggle has only a "Manual" label. Checked means Manual, which the help text phrases as "toggle OFF/left = PID".
* Function names: `stopFan()` is really "emergency stop everything", but the manual-mode Stop button also uses it. `generate_mock_data` on the server is the real sensor read path.
* The class `export-btn` is reused for the Help button. `graph-modal` and `export-modal-content` are reused as generic modal classes.

---

## 7. Feature inventory (for the rewrite)

**Monitoring**
1. Live sensor cards: auto-generated from config, per-sensor show/hide (`showOnDashboard`), colour, unit, calculated-sensor styling.
2. Value formatting: European number format, configurable decimal places, RPM shown as integers.
3. Display unit conversion: velocity (m/s, km/h, mph, knots) and temperature (°C, °F, K), chosen in settings and pushed live through `settings_updated`.
4. Per-card sparkline of about the last 10 s (50 points).
5. Fullscreen per-sensor graph: 30 min of DB history plus live data, 10 s to 1000 s window, Y zoom, touch pinch (direction-aware), 1-finger pan, wheel scroll back up to 24 h with lazy history loading, current-value marker, reset zoom, scroll-back indicator.
6. "Last update" timestamp.
7. Connection status indicator (connected, disconnected, error).
8. WiFi status and signal indicator (polled).

**Control**
9. PID airspeed control: target slider 0-30 m/s, Start (also used to update the setpoint while running), Stop, live Target / Actual / Fan% readout, pulsing active indicator.
10. Manual fan control: 0-100 % slider, Start (also used to update the speed), Stop. Disabled while PID runs.
11. Client-side PID/Manual mode toggle.
12. Global emergency STOP, always visible. Stops sequence, PID and fan (and should stop autotune).
13. Heartbeat to the server for a dead-man fan stop, plus an alert when the server performs it. Currently disabled server-side.

**Sequences (server-executed)**
14. CRUD for named sequences (list, create, edit, delete, clear editor). Steps can be reordered with up and down buttons.
15. Step types: ramp (start→end over duration), hold, step (identical to hold), sine (center, amplitude, period, duration). A per-step servo angle placeholder exists but is not implemented.
16. Default-loop flag per sequence, overridable per run.
17. Timeline preview of the speed profile.
18. Start (auto-starts PID), Pause/Resume, Stop. Live progress: step i/n, % bar, type, elapsed/duration. Completion notification.
19. Exported data is tagged with sequence name and step.

**Data**
20. Continuous server-side logging to SQLite, with no UI controls.
21. Export to USB: list mounted drives, time range (all, last N minutes, last N hours), progress bar over the socket, success summary (rows × columns, filename). The CSV has one column per sensor plus Timestamp, Sequence and Step. The server also supports an absolute date range that has no UI.

**Help and navigation**
22. In-app Help with six sections: quick start, PID and auto-tune guide, sensors, export, troubleshooting, about. Several statements are outdated (see §1.9).
23. Navigation to the Settings page, where sensor config, PID parameters, auto-tune, WiFi, ESP32 setup, calibration and updates live.

**Missing or worth adding in a rewrite** (gaps found while reviewing)
* State resync on load and reconnect for fan, PID, sequence and autotune, plus a single server-pushed `system_state` event.
* An atomic e-stop endpoint.
* A server-side fan/PID interlock.
* An honest safety-watchdog indicator.
* Explicit record/run markers.
* An Export confirm button and a cancel option.
* A date-range export.
* A touch-friendly numeric keypad.
* Units for the PID panel and graphs.
* Sensor-coloured multi-series graphs.
* Dark mode.
* Small-screen layout (800×480 / 1024×600).
* Replacing `alert`/`confirm` with non-blocking toasts and dialogs.
