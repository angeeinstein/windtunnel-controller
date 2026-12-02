# 2. Current implementation — how the existing code works

State described: commit `9a6bbc4` (2026-01-28), the head of `main`.
Line numbers refer to that commit. These files now live under `legacy/`
(e.g. `app.py` → `legacy/app.py`).

## 2.1 Repository map

| Path | Lines | Role |
|---|---|---|
| `app.py` | 5 279 | The whole backend: Flask + Flask-SocketIO, sensor acquisition, UDP listeners, fan PWM, PID, auto-tune, sequences, SQLite logging, export, WiFi, self-update. |
| `templates/index.html` | 625 | Dashboard markup, incl. sequence modal, export modal and help modal (help text is inline HTML). |
| `static/js/main.js` | 2 307 | Dashboard logic: socket handling, cards, canvas sparklines/graph, control panel, sequences, export. |
| `static/css/style.css` | 639 | Dashboard styles (shared CSS variables). |
| `templates/settings.html` | 3 921 | Settings page: ~620 lines inline CSS, ~2 350 lines inline JS, 7 modals, and an **embedded (broken) copy of an ESP32 sketch**. Does not load `main.js`. |
| `static/js/vendor/socket.io.min.js` | – | Socket.IO client 4.5.4, vendored for offline use. |
| `esp_firmware/Windtunnel_load_cells/` | – | PlatformIO project: `src/hx711_main.cpp` (env `loadcells`), `src/sdp811_main.cpp` (env `sdp811`), `src/sensor_template.cpp` (never built), vendored Sensirion `arduino-i2c-sdp` v0.1.0 (unmodified). |
| `esp32_sensor_template.ino` | 582 | Older Arduino-IDE sketch served by `/esp32-code`. **Does not compile.** |
| `udp_monitor.py` | 55 | Debug sniffer; binds port 5556 although devices use 5555 → sees nothing. |
| `install.sh` | 797 | Installer / updater / uninstaller (systemd service, venv, sudoers, udev). |
| `install_sensor_libraries.sh` | 185 | Installs Pi-side libraries for the 12 directly-attached sensor types (legacy). |
| `cad/*.step` | – | ESP32+SDP811 case; touchscreen mount assembly. |
| `requirements.txt` | 8 | Flask 3.0, Flask-SocketIO 5.3.5, requests, plus unused gunicorn and eventlet. gpiozero/lgpio come from system site-packages. |

There are no tests, no CI, no linter config and no root `.gitignore`.

## 2.2 Runtime and deployment

* `install.sh` creates `/etc/systemd/system/windtunnel.service`:
  `User=root`, `WorkingDirectory=~/windtunnel-controller`,
  `ExecStart=venv/bin/python3 app.py`, `Restart=always`.
* `app.py` runs `socketio.run(app, host='0.0.0.0', port=80,
  allow_unsafe_werkzeug=True)`, which is the Werkzeug development server with
  Socket.IO `async_mode='threading'`. The README still says gunicorn; it is stale.
* The venv uses `--system-site-packages` so it can import apt's `python3-lgpio`.
* The installer also:
  * writes a udev rule that makes `/dev/gpiochip*` mode 0666,
  * adds `/etc/sudoers.d/windtunnel-wifi` (NOPASSWD `nmcli` and `iwlist`),
  * opens port 80 in UFW,
  * runs `install_sensor_libraries.sh`, which enables I²C, SPI and 1-Wire and pip-installs about 17 libraries.
* **Self-update.** `POST /api/update` runs `git fetch`, then `install.sh auto-update`, which does `git stash`, `git pull origin main`, `pip install` and the service update, then `nohup systemctl restart`. `settings.json` is backed up and restored around the pull.
* **Runtime state files** (all untracked):

  | File | Path handling |
  |---|---|
  | `settings.json` | absolute path |
  | `sensor_data.db` | absolute path |
  | `sequences.json` | relative to the working directory |
  | `deleted_udp_sensors.json` | relative to the working directory |

## 2.3 Backend architecture (`app.py`)

Everything is module-level globals plus plain `threading.Thread`s:

| Thread | Started by | Rate | Does |
|---|---|---|---|
| `background_data_updater` | **first Socket.IO client connect** (`handle_connect`) | 5 Hz (sleep 200 ms) | Calls `generate_mock_data()`, which is misnamed: it is the real acquisition function. Polls every configured channel and evaluates derived channels. Queues DB rows, emits `data_update`, flushes the DB every 5 s and purges old rows hourly. |
| `udp_listener_thread(port)` | first time a `udp_network` channel on that port is initialised (inside the loop above) | per packet | Parses JSON packets into `udp_sensor_data[id] = {value, timestamp, port, source_ip}`; auto-creates channel configs for unknown ids. |
| `udp_discovery_listener` | `init_background_threads()` at `__main__` | per packet | Keeps `discovered_devices` from announcements on UDP 5555 and expires them after 60 s. |
| `check_fan_safety` | `init_background_threads()` | 1 Hz | Heartbeat watchdog. **Disabled**: `FAN_SAFETY_TIMEOUT = 0`. |
| `pid_control_loop` | `/api/pid/start` or sequence start | 10 Hz | Reads `sensor_last_values[airspeed_id]`, runs `PIDController.update`, calls `set_fan_speed(int(out))`, emits `pid_update`. |
| `sequence_execution_thread` | `/api/sequence/start` | 10 Hz | Rewrites the PID setpoint according to the current step; emits progress. |
| auto-tune thread | `/api/pid/autotune` | 10 Hz | Relay experiment that drives the fan directly. |
| update thread | `/api/update` | – | Streams `install.sh` output as `update_progress`. |

Consequences of this design:

* With no browser connected (e.g. right after boot, before the kiosk opens), **nothing is acquired or logged** and UDP data listeners are not even started.
* Concurrency is uncontrolled. Shared dicts (`pid_state`, `fan_state`, `current_settings`, `udp_sensor_data`) are mutated from HTTP handlers and threads without locks, except for the DB queue and the discovery dict.
* `/api/data` and the socket event `request_data`, which the dashboard sends every 5 s, call the acquisition function again **in parallel** with the background loop.

### Acquisition and the data model

Channels ("sensors") live in `settings.json → sensors[]`:

```json
{ "id": "esp32_sensor_1_pressure", "name": "Pitot Δp", "type": "udp_network",
  "unit": "Pa", "color": "#3498db", "enabled": true, "showOnDashboard": true,
  "config": { "udp_port": 5000, "sensor_id": "esp32_sensor_1_pressure", "timeout": 5 } }
```

The colour key is sometimes `chart_color` (set by the wizard) and sometimes `color`.

| Type | Evaluated | Notes |
|---|---|---|
| `udp_network` | pass 1 | Latest value from `udp_sensor_data`. Unknown or stale (> `timeout`, 5 s) → **0.0**. |
| 12 local Pi types (`HX711`, `SDP811`, `ADS1115`, …) | pass 1 | Init on first use and cached in `sensor_instances`. Read errors → 0. The type is only offered if its Python library imports. |
| `mock` | pass 1 | Random values from name keywords. Developer mode only. |
| `calculated` | pass 2 | `config.formula` using other channel ids. Ids are regex-substituted by `str(value)`, then `eval` runs with `__builtins__={}` plus math helpers (`sqrt`, `pow`, `abs`, `min`, `max`, trig, `log`, `exp`, `pi`, `e`). Dependencies are resolved iteratively. |
| `force_balance_lift` / `_drag` | pass 3 | Three source channels s1–s3, minus stored tare offsets, then `config.formula` (regex whitelist, then `eval`), then × `calibration_factor`. A calculated channel cannot use a force-balance channel, because force balance is evaluated later. |

There is no averaging between samples. Each 200 ms tick takes the *latest*
UDP value (sample-and-hold), so the database holds 5 Hz snapshots regardless
of how fast nodes send.

If the channel list is empty, `DEFAULT_SENSORS` (eight mock channels) is used.
`GET /api/sensors` then writes these defaults into `settings.json`.

### Storage

SQLite `sensor_data.db`, one table in long format:

```sql
CREATE TABLE sensor_data (
  timestamp REAL NOT NULL,        -- unix seconds (Pi receive/sample time)
  sensor_id TEXT NOT NULL,
  value REAL NOT NULL,
  sequence_name TEXT,             -- added by ALTER in 96dc57b
  step_number INTEGER,            -- 1-based
  PRIMARY KEY (timestamp, sensor_id));
CREATE INDEX idx_timestamp ON sensor_data(timestamp);
CREATE INDEX idx_sensor_time ON sensor_data(sensor_id, timestamp);
```

* Rows are batched in memory and written with `INSERT OR REPLACE` every 5 s.
* Pseudo-channels `_SYSTEM_Fan_Power_%` (only while the fan runs) and `_SYSTEM_PID_Setpoint_m/s` (only while PID is on) are mixed into the same table.
* Retention is `dataRetentionHours` (default 24), enforced by an hourly `DELETE`. There is no VACUUM and no WAL.
* There is no notion of a "run" or "session".

### Fan output

`gpiozero.PWMOutputDevice(12, frequency=2000)` with the default pin factory
(lgpio on a Pi 5, software-timed PWM). `set_fan_speed(pct)` clamps to 0–100
and sets `value = pct/100`. There is no ramp limiting and no output
verification, and no hardware failsafe if the process dies.

### PID controller

`PIDController` (`app.py:465`):

* **Defaults:** Kp 5, Ki 0.5, Kd 0.1. Settings keys are `pid_kp`, `pid_ki`, `pid_kd`.
* **Output range:** clamped to `[min_fan_speed (15), 100]` %, so PID itself can never stop the fan.
* **Derivative** on measurement.
* **Anti-windup:** conditional integration, plus clamping of the integral.
* **Setpoint** rate-limited to 3 m/s per second.
* **Timing:** `dt` comes from the wall clock.
* **Output:** truncated to an integer percentage.
* **Live updates:** gain and minimum-speed changes apply to the running controller.

### Auto-tune

`/api/pid/autotune` runs a relay experiment:

* **Setpoints:** 70, 85 and 100 % of the target (default 3.5 m/s).
* **Relay:** ±20 % around a heuristic base speed.
* **Duration:** 5–12 cycles and 30–150 s per setpoint.
* **Estimates:** Ku = 4d/(πa); Tu from zero crossings.
* **Tuning rule** (empirical): Kp = 0.2·Ku, Ki = 5.5·Ku/Tu, Kd = 0.0065·Ku·Tu.
* **Where airspeed comes from:** the newest SQLite row, which can be up to 5 s old.
* **Results:** kept only in memory. The settings page shows them and the user saves them.

### Sequences

`sequences.json` is a dict that maps a name to `{loop, steps:[…]}`:

| `type` | fields |
|---|---|
| `hold` | `airspeed`, `duration` |
| `step` | `airspeed`, `duration` (identical behaviour to `hold`) |
| `ramp` | `start_airspeed`, `end_airspeed`, `duration` |
| `sine` | `center_airspeed`, `amplitude`, `period`, `duration` |
| (any) | optional `servo_angle`, which is ignored |

* **Start:** auto-starts PID at the first step's speed, then a thread rewrites the setpoint at 10 Hz.
* **Pause:** toggles a flag, but the step clock keeps running.
* **Stop:** stops the sequence only. PID and the fan keep running at the last setpoint.
* **Logging:** rows logged while a sequence runs are tagged with its name and step number.

## 2.4 HTTP API (as implemented)

There is no authentication on any route. Response shapes vary:

* `status` + `message`,
* `status` + `error`,
* a bare `error`,
* no envelope at all.

| Area | Method & path | Purpose |
|---|---|---|
| Pages | `GET /`, `GET /settings` | Dashboard, settings |
| | `GET /esp32-code` | Download root `.ino` (broken) |
| Settings | `GET/POST /api/settings` | Whole settings object (POST merges; sensors diff triggers cleanup & delete-blacklist) |
| | `POST /api/settings/reset` | Reset to defaults (wipes channels, PID gains, calibration) |
| Channels | `GET /api/sensor-types` | Type catalogue with form-field metadata and availability |
| | `GET /api/sensors` | Channel list |
| | `GET /api/sensor-status/<id>` | Initialised / last value |
| | `POST /api/test-sensor` | Init+read a hardware type once |
| | `GET /api/gpio/available-pins` | Pi GPIO allocator for local sensors |
| | `POST /api/refresh-sensor-libraries` | Re-check importable libs |
| Calibration | `GET/DELETE /api/sensor/<id>/calibration` | Read / reset |
| | `POST /api/sensor/<id>/calibration/start` | No-op |
| | `POST /api/sensor/<id>/calibration/tare` | `{num_samples}` → `tare_offsets[3]` |
| | `POST /api/sensor/<id>/calibration/capture` | `{applied_force, tare_offsets}` → `calibration_factor` |
| | `POST /api/sensor/<id>/calibration/save` | Persist into channel config |
| Data | `GET /api/data` | One fresh acquisition pass |
| | `GET /api/historical-data?sensor=&start_time=&end_time=&max_points=` | Time series from DB |
| | `POST /api/logs/clear` | Delete all rows |
| Export | `GET /api/export/usb-drives` | Mounted drives under /media, /mnt |
| | `POST /api/export/data` | `{drive_path, time_range: all\|last_minutes\|last_hours\|date_range, time_value, start_time, end_time}` → wide CSV `Timestamp,Sequence,Step,<ids…>` |
| Fan | `GET /api/fan/status` | Running, speed, heartbeat |
| | `POST /api/fan/start` | `{speed}` |
| | `POST /api/fan/stop` | |
| PID | `POST /api/pid/start` | `{target_airspeed}` |
| | `POST /api/pid/stop` | Also sets fan 0 |
| | `POST /api/pid/setpoint` | Live setpoint |
| | `GET /api/pid/status` | Every value duplicated under two names |
| | `GET/POST /api/pid/settings` | `kp, ki, kd, min_fan_speed, airspeed_sensor_id` |
| | `POST /api/pid/autotune` | `{sensor_id, setpoint}` |
| | `POST /api/pid/autotune/stop` | |
| Sequences | `GET /api/sequence/list`, `POST /api/sequence/save` `{name, sequence}`, `POST /api/sequence/delete` `{name}`, `POST /api/sequence/start` `{name, loop}`, `POST /api/sequence/pause` (toggle), `POST /api/sequence/stop`, `GET /api/sequence/status` | |
| ESP32 | `GET /api/udp/discover` | Discovered nodes (stale > 10 s) |
| | `GET /api/udp/devices` | Live UDP value cache |
| | `POST /api/udp/configure-device` | → node `POST /config` |
| | `POST /api/udp/start-device` / `stop-device` / `device-status` | → node `/start` `/stop` `/status` |
| | `POST /api/udp/setup-device` | Wizard: configure + create channels + start |
| System | `GET /api/wifi/status`, `GET /api/wifi/scan`, `POST /api/wifi/connect` | iw / iwlist / nmcli (`wlan0` hard-coded) |
| | `GET /api/internet/check` | TCP to 8.8.8.8:53 |
| | `POST /api/update` | Self-update |
| | `GET /api/version` | Git hash + date |

### Socket.IO events

| Direction | Event | Payload |
|---|---|---|
| S→C | `data_update` | `{timestamp, <channel_id>: value, …}` ~5 Hz |
| S→C | `pid_update` | `{running, enabled, target_speed, current_speed, fan_speed}` 10 Hz, **only while PID is enabled** |
| S→C | `sequence_progress` / `sequence_loop` / `sequence_complete` | step index/count/progress/elapsed/duration |
| S→C | `export_progress` | `{progress, current, total}` (broadcast to all clients) |
| S→C | `update_progress` | `{step, type}` |
| S→C | `settings_updated`, `sensor_added` | settings object / new channel |
| S→C | `fan_emergency_stop` | dead (watchdog disabled) |
| C→S | `heartbeat` (every 3 s), `request_data` (every 5 s) | |

The dashboard also listens for `pid_status`, which the server never emits.

## 2.5 ESP32 node protocol (as implemented)

| Channel | Transport | Direction | Format |
|---|---|---|---|
| Discovery / heartbeat | UDP broadcast `255.255.255.255:5555`, every 3 s | node → LAN | `{"type":"announcement","sensor_id","ip","mac","sensor_type","firmware","multi_value","sensor_keys":[…]}` |
| Data | UDP unicast to `target_ip:target_port` (default 5000) | node → Pi | `{"id":"X","value":1.23}` or `{"id":"X","values":{"k":v,…}}` |
| Control | HTTP on node port 80 | Pi → node | `GET /status`, `POST /config {target_ip, target_port, sensor_rate(ms ≥5), sensor_id[, cal_a..cal_d]}`, `POST /start`, `POST /stop` → `{"status":"success"\|"error","message"}` |
| mDNS | `ESP-HX711.local`, `ESP-SDP811.local` | node advertises | not used by the Pi |

Data packets carry **no timestamp, sequence number, unit, status or
"simulated" flag**. The Pi stamps values on receipt.

**Firmware specifics:**

* **WiFi:**
  * SSID and password are hard-coded.
  * The node blocks forever until it connects. There is no access-point fallback and no reconnect logic.
* **Config storage:** kept in NVS (Preferences namespace `sensor-config`), including `sending_data`, so a node resumes streaming after reboot.
* **SDP811 node:**
  * Reads about every 1 ms and averages everything since the last send (default 1 s).
  * Sends `pressure` [Pa] after a cubic calibration polynomial (pass-through by default; the app never uses it), `temp` [°C] and `flow` (= pressure × 0.1, a meaningless placeholder).
  * **Airspeed is not computed on the node.**
* **HX711 node:**
  * Sends **raw counts** (calibration factor hard-coded to 1.0), tared once at boot.
  * Three cells are read sequentially with 10-sample averages, so a packet takes about 3 s at 10 SPS.
  * Can hang forever if a cell disconnects.
* **Missing hardware:** when a sensor is absent, both nodes stream **sine-wave fake data**, unmarked.

The full protocol analysis, with examples and every firmware/app mismatch, is in
[review-notes/firmware-and-protocol.md](review-notes/firmware-and-protocol.md).

## 2.6 Frontend

* **Stack:**
  * Plain HTML.
  * Global, non-module JS with inline `onclick` handlers.
  * Hand-drawn `<canvas>` charts, with no chart library.
  * Cache busting by `?v=N`.
* **Dashboard** (`index.html` + `main.js`): see [01-system-concept §1.4](01-system-concept.md#14-operator-features-what-the-ui-offers).
  * Channel cards are built from `GET /api/sensors` and updated from `data_update`.
  * The fullscreen graph merges `/api/historical-data` with a live in-memory cache of up to 36 000 points per channel.
  * Unit conversion is decided by guessing from channel names ("velocity", "temp").
* **Control panel:**
  * The PID/Manual mode is client-side only.
  * The STOP button is a chain of four sequential requests: sequence stop, (auto-tune stop), PID status + stop, fan stop.
  * On page load neither PID nor fan state is fetched. PID state is learned from `pid_update` pushes. Manual fan state is never resynchronised.
* **Settings** (`settings.html`): one long page with cards and 7 modals (sensor, UDP wizard, hardware, WiFi, calibration, ESP32 control, fan/PID).
  * It shares no JS with the dashboard.
  * The airspeed channel for PID is pre-selected by matching "velocity"/"airspeed" in the channel name.
* **Help:** an inline help modal with partly outdated content (wrong UDP ports, claims ISO-8601 export).

Detailed UI inventories with line references:
[review-notes/dashboard.md](review-notes/dashboard.md) and
[review-notes/settings-page.md](review-notes/settings-page.md).
