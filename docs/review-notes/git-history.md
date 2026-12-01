# windtunnel-controller: git history review (215 commits, 2025-11-25 to 2026-01-28)

Scope: the whole history of `main` (the `claude/practical-thompson-4ts68z` branch points at the same commit, so there is only one line of history). There is one author on all 215 commits. Commit messages are AI-generated and often wrong about what the diff does (examples are flagged below). **No file was ever deleted** (`git log --diff-filter=D` returns nothing). Everything listed as "removed" was cut out inside a file or commented out. No tests or CI were ever added, apart from vendored library workflow files.

Activity: Nov 25 (4), Nov 26 (28), Nov 28 (6), Dec 6–9 (44), Jan 3–7 (60), Jan 15–28 (73). Most commits were made in the evening or after midnight, often in bursts of 5 to 10 minutes per commit. This looks like "try it on the Pi, commit, try again". The monolith grew steadily: `app.py` went from 83 lines to 5,279, `settings.html` to 3,921, `main.js` to 2,307 and `index.html` to 625.

---

## 1. Chronological narrative

### Phase 0: skeleton and the first server-mode flip-flop (2025-11-25)
- `81e499a` First commit. Flask with Flask-SocketIO, mock data (velocity, lift, drag, pressure, temp, rpm, power) at 500 ms, `install.sh` (systemd `windtunnel.service`, `User=root`, port 80, venv, UFW), and gunicorn with the **eventlet** worker.
- `85ffed3` (+43 min) switched to **gevent** and gevent-websocket.
- `aef0078` (+16 min) dropped gunicorn and gevent and ran `python app.py` (Werkzeug, `allow_unsafe_werkzeug=True`, simple-websocket).
- `91eb5e5` (+15 min) went back to gunicorn with the **gthread** worker (1 worker, 4 threads). This setup then stayed for six weeks.

### Phase 1: settings page, install/uninstall, web self-update (2025-11-26, 28 commits)
- `8a7d510` settings page and uninstall. `c6fddbc`–`04300e4` status bar, cache-control headers (`7918b18`, a stale-cache problem on the kiosk browser) and European number formatting (`9e701f6`).
- `b1b0888`→`6806bc2` (about 20 commits): a **"Update" button that runs `install.sh` from the web UI as root**. It churned on sudo vs no sudo (`31f2210`), locating bash (`85c7c31`), bash→sh (`1ea6aa1`), searching for a shell (`f81d76e`), git and PATH under systemd (`ed4662d`, `f1a52b0`), the service killing its own updater (exit −15 handled in `cf7f5da`), and restart → delayed restart → `nohup` restart → `start` (`5a66207`, `dd90dae`, `cdaca5c`). It also gained a rewrite of the service file without stopping the service (`96cd28c`) and client polling until the server returns (`0c56c57`, `6806bc2`).

### Phase 2: offline operation, settings API, units, graphs (2025-11-28)
- `fc18cc5` "make the server work offline": vendored the socket.io client instead of loading it from a CDN. **The tunnel PC is expected to run without internet.**
- `040d590`, `bb154d4` settings are stored in `settings.json` through a REST API. Data is SI internally, with a display-unit conversion (velocity and temperature units).
- `ea8f250`, `25a1d9c` sparklines and a fullscreen graph with zoom and touch, drawn by hand on canvas with no chart library.

### Phase 3: configurable sensors, formulas, logging (2025-12-06 to 07)
- `e102b49` sensor configuration model with dynamic cards. Its first sensor types were generic: `mock`, `calculated`, `gpio_analog`, `i2c`, `spi`, `uart`.
- `18e0d9a`, `7448a26`, `62913b9`, `e87643b` formula evaluation for calculated sensors (dependency resolution, cycle detection, validation of the syntax that is typed in).
- `7d1a1d3` removed the "high velocity alert" setting. `473fafd` removed the hard-coded lift/drag calculation in JS; L/D became a calculated sensor.
- `89521c0` **CSV logging** with rotation (50 MB per file, 100 files, 2 GB total). `003dced` added an in-memory 6-hour history buffer (43,200 points) and `/api/historical-data`.
- Six graph touch and zoom fixes followed (`5a6ee87`, `f73415a`, `0af1c69`, `8e3053e`, `17ed4fb`, `53f73d3`).
- `cc55360` (23:42 the same day) **CSV replaced by SQLite** `sensor_data.db`. The CSV code was commented out rather than deleted, and the "Data Logging" toggle and "Update Interval" setting were removed.
- `f6d2e1d` sample loop changed from 500 ms (2 Hz) to **200 ms (5 Hz)**.

### Phase 4: local Raspberry Pi sensors, WiFi, USB export (2025-12-08 to 09)
- `4206c52` replaced the generic bus types with specific drivers: HX711, ADS1115, BMP280, **SDP811**, DHT22, DS18B20, MCP3008, MPU6050. It added `install_sensor_libraries.sh` (Adafruit CircuitPython, Sensirion, hx711, w1thermsensor and others; enables I2C/SPI through raspi-config).
- `e2040cd` added XGZP6847A, BME280, INA219, VL53L0X and per-sensor dashboard visibility.
- `98ccd03` developer mode (the mock sensor is hidden outside dev mode).
- `1b86f3b` WiFi management in the UI (nmcli/iwlist), a passwordless-sudo file and a data retention setting (24 h). The internet check changed from ping to platform ping to a TCP socket (`9d2f7a8`, `999a983`).
- `72af949` **export to USB stick**: list mounts through lsblk and `/media`/`/mnt`, then write a CSV.

### Phase 5: HX711 on Pi 5 GPIO, fan control v1, safety heartbeat (2026-01-03 to 04)
- 17 commits on Jan 3 fought to get a **local HX711 working on a Pi 5** (`5cf0af0` … `2d7367d`):
  - switched to `lgpio`/`rpi-lgpio` (`8d9f593`)
  - created the venv with `--system-site-packages` and auto-recreated venvs that lack it (`ff66f86`, `e173241`, `c9b0a18`)
  - bit-banged the HX711 in Python over lgpio (`c82b5b8`)
  - probed every `/dev/gpiochip*` (`2619675`, `cc3937b`)
  - permissions: root in the gpio group (`54414a1`), then a udev rule 0660 for the gpio group (`ce321eb`), then **0666 world-writable plus `chmod 666 /dev/gpiochip*`** (`0b1ed3d`)
  - freed GPIO handles when a sensor is removed (`d15ebbb`), which points to a "GPIO busy" cause
  - None. The service already ran as root, so most of the permission work was probably aimed at the wrong cause.
- Jan 4: last-value cache and sensor status (`ef33c55`, `d0c6280`). Six WiFi robustness commits (`bb9f7dd`…`8c50b8d`) for detecting interfaces in several ways (iw, iwconfig, nmcli, sudo vs root). A GPIO pin allocator with a physical/BCM map and an API (`4605b37`). I2C info fields (`3ad1708`).
- **Fan control.** `1207eb1` was a full implementation with settings UI for pin, frequency, enable, and min/max duty. It was **reverted 5 minutes later** (`7501fdd`) and **reimplemented** more simply 4 minutes after that (`17a25be`): hard-coded GPIO18, lgpio `tx_pwm`, 1 kHz, controls on the main page.
- `35fb43b` **fan safety heartbeat**: the client sends a heartbeat every 3 s and the server stops the fan if none arrives for 10 s.

### Phase 6: force balance, ESP32 UDP sensors, server-mode flip-flop #2 (2026-01-05 to 07)
- `edb67f5` **force balance** composite sensors (`force_balance_lift`/`_drag`): three source sensors, a geometric formula in s1–s3, per-channel tare and one calibration factor.
- `98fd35e` **UDP network sensor** type. The packet is JSON `{"id","value"}` on port 5000 (configurable), a listener thread runs per port, and a stale timeout returns 0.0.
- `f6052f7` ESP32 **discovery** (broadcast announcements on UDP 5555) and **remote configuration over HTTP** (`/config`, `/start`, `/stop`, `/status` on the ESP32, called with `requests`). The first ESP32 firmware was embedded as a string in `settings.html`.
- Server churn again on the same evening: `98d4694` add eventlet → `4b8efc3` gunicorn gevent worker → `d6166df` back to gthread → `871e983` explicit `async_mode='threading'` (32 minutes in total). `c405141` removed the `SupplementaryGroups` added in `ce321eb`.
- `0d017d8` **UDP Setup Wizard**, with multi-value packets `{"id","values":{k:v}}` and auto-created sensors named `<id>_<key>`.
- `fd07747`, `e2d417e`, `b7a43b5`, `203f5c2` background threads (UDP discovery, fan safety) did not start under gunicorn. The fix used a gunicorn `post_fork` hook with `--config python:app` (app.py doubles as the gunicorn config), and then stopped starting threads at import time.
- `98fb20b` SO_BROADCAST. `1884973` UDP buffer 1024 → 2048 bytes.

### Phase 7: ESP32 management, deleted-sensor resurrection, firmware template (2026-01-15 to 19)
- `2d0ca9a` `udp_monitor.py`, a standalone debugging sniffer. Its docstring says port 5555 but the code binds 5556.
- `6b70f75`, `2231a58` get the Pi's own IP (UDP connect to 8.8.8.8) to tell ESP32s where to send.
- `820414c`…`5ca3d9d` eight commits of ESP32 management modal UI. `ff62f70` detects ESP32 IPs during discovery.
- `2aa2e61`, `bc94afd` **deleted UDP sensors came back** because traffic auto-creates them. The fix was a blacklist, later persisted to `deleted_udp_sensors.json` (`103f695`) and pattern-matched (`63c8d77`). The pattern matching is buggy; see §4.
- `0edfda4` downloadable `esp32_sensor_template.ino` (a second copy of the firmware). **`settings.json` is now backed up and restored during self-update**, which suggests settings or calibration were lost during an update.

### Phase 8: fan PWM debugging, server-mode flip-flop #3, export (2026-01-20 to 21)
- `ac9db04` "safe math functions to prevent security risks" (actually *weakened* safety; see §6).
- 12 fan PWM commits (`9ab3386`…`ca270dd`). See §2.2. The pin moved to **GPIO12**, PWM went to 2 kHz through gpiozero, pigpio was tried and dropped, and **the safety heartbeat was disabled** (`3fb9931`).
- `ca270dd` (message: "remove pigpio") also quietly changed gunicorn to the eventlet worker. `228a1a3` dropped gunicorn for `python3 app.py` with `async_mode='eventlet'`. `6de60dc` (+8 min) set `async_mode='threading'`. **Final runtime: Werkzeug dev server, threading, root, port 80.**
- `8278b2f` export in **wide format** (one column per sensor, processed in chunks of 1,000 timestamps). `5b77942` time-range selection and socket.io progress. The UI emit was decimated to 10 Hz (a no-op, because the loop runs at 5 Hz) and the DB flush went from 10 s to 5 s.

### Phase 9: PID, autotune, unified control, sequences (2026-01-21 to 24)
- `aab8ade` **PID** on airspeed: a 10 Hz thread reads `sensor_last_values[airspeed_sensor_id]` and drives the fan from 15 to 100 %. Defaults are Kp 5, Ki 0.5, Kd 0.1.
- `105e8eb`, `434431a`, `60a3c43` API parameter renames. HEAD's `/api/pid/status` returns every value under two names (`running`/`enabled`, `target_speed`/`target_airspeed`, and so on).
- **Autotune:**
  - `6bb55cf`, `1ab697b` the first autotune was **fake** (`time.sleep(5)` "simulate cycles")
  - `2ea3f75` relay method with Ziegler–Nichols
  - `e806cbe` three setpoints at 70, 85 and 100 %
  - `058b316`, `b1f2d60` logging and stabilization time
  - `6944bbc` its message says "remove cancellation logging", but it fixed a mis-indented unconditional `set_fan_speed(0); return` that aborted autotune on the first iteration
- PID tweaks:
  - `38baf93` feedforward added, then **removed 5 minutes later** (`610cc1b`)
  - `610cc1b`, `74962f9`, `1d80567` Z-N gains scaled /10, then /2, then **empirical multipliers**
  - `d496ff5` derivative on measurement, and zero readings treated as invalid
  - `6ad7f79` the zero check was removed again
  - `74962f9` setpoint rate limit of 3 m/s per second and conditional-integration anti-windup
  - `1d80567` live setpoint update without restart
- `9f9fd49`, `dc0ab5f`, `a5bf20c` one **control panel** with a Manual/PID mode toggle.
- `3e46169` removed the network-sensor buttons. `b381993` help modal. `9ca9914` e-stop button.
- `96dc57b` **sequences**: steps of type hold, ramp, step and sine, stored in `sequences.json`. It added DB columns `sequence_name` and `step_number` with an `ALTER TABLE` migration, and Sequence/Step columns in the export.
  - `f5ac669` loop option and PID auto-start
  - `8632a94`, `47a1997` moved the "is PID running" check from the client to the server
- `73c10b7` logs `_SYSTEM_Fan_Power_%` and `_SYSTEM_PID_Setpoint_m/s` as pseudo-sensors in the same table.

### Phase 10: hardware artifacts (2026-01-27 to 28)
- `e3e2efc` CAD as STEP files: "Windtunnel Sensirion + ESP32 case" and a touchscreen mount that includes the Pi 5 mechanical reference model and a "Sub D Connector Mount v4".
- `9a6bbc4` **PlatformIO firmware** (`esp_firmware/Windtunnel_load_cells/`): `hx711_main.cpp`, `sdp811_main.cpp`, `sensor_template.cpp`, and the vendored Sensirion `arduino-i2c-sdp` library. Firmware version 1.1.0. The commit message is truncated ("template for fut").

---

## 2. Decisions that flip-flopped

### 2.1 Web server and async mode (three rounds, at least 12 changes)
| When | Commit | Runtime |
|---|---|---|
| 11-25 | `81e499a` | gunicorn + eventlet worker |
| 11-25 | `85ffed3` | gunicorn + gevent |
| 11-25 | `aef0078` | `python app.py` (Werkzeug, threading) |
| 11-25 | `91eb5e5` | gunicorn gthread 1×4 (stable until January) |
| 01-06 | `98d4694` | eventlet added to requirements |
| 01-06 | `4b8efc3` | gunicorn gevent (1000 connections) |
| 01-06 | `d6166df` | gunicorn gthread again |
| 01-06 | `871e983` | `async_mode='threading'` made explicit |
| 01-07 | `e2d417e`/`203f5c2` | gthread + `--config python:app` + `post_fork` hook to start threads |
| 01-21 | `ca270dd` | gunicorn eventlet worker (hidden in a "remove pigpio" commit) |
| 01-21 | `228a1a3` | `python3 app.py`, `async_mode='eventlet'` |
| 01-21 | `6de60dc` | **`async_mode='threading'`. This is the final state.** |

**Winner:** the Flask-SocketIO Werkzeug server in threading mode, running as root on :80. `requirements.txt` still pins `eventlet==0.33.3` and `gunicorn`, and neither is used.

**Why (inferred from the diffs, not stated):** the app relies on many plain `threading.Thread`s (data loop, UDP listeners per port, UDP discovery, fan safety, PID, autotune, sequence runner) and on blocking I/O (GPIO, `requests` to ESP32s, sqlite, `time.sleep`).
- Greenlet monkey-patching (eventlet or gevent) conflicts with that.
- gunicorn's fork model broke the threads started at import time and the UDP socket binding (the `post_fork` saga in `e2d417e`/`203f5c2`).
- The final flip on Jan 21 happened in the middle of fan PWM debugging (§2.2), so the server model was probably suspected of breaking PWM.

### 2.2 Fan PWM backend and pin
| Commit | Change |
|---|---|
| `1207eb1` | GPIO18 (pin 12, PWM0), 1 kHz. Tries lgpio `tx_pwm`, falls back to RPi.GPIO. Configurable pin, frequency and min/max duty in settings. |
| `7501fdd` | Removed completely (+5 min) |
| `17a25be` | Reimplemented: lgpio only, GPIO18, 1 kHz. A comment says "25kHz typical for 0-10V dimmer modules" while the code uses 1 kHz. |
| `9ab3386` | **gpiozero `PWMOutputDevice`, 2 kHz** |
| `1429b58` | **GPIO12** "matches user's working configuration" |
| `2b3ae1f` | Forces `RPiGPIOFactory` "same as standalone script" |
| `15d3500` | Back to auto-detected factory |
| `ef891d0`, `0d36240`, `ae695b7` | Readback, pin-factory and pin-state debug logging |
| `3fb9931` | Module-global `_pwm_device` "to prevent garbage collection"; **safety timeout set to 0 (disabled)** |
| `7ea6134`, `e421d4e` | **pigpio** (`PiGPIOFactory`, the `pigpiod` service, `pigpio==1.78`) "more reliable under load" |
| `ca270dd` | pigpio removed; back to gpiozero auto (lgpio on a Pi 5) |

**Winner:** gpiozero with its default factory on GPIO12 at 2 kHz. That is software-timed PWM through lgpio, not the hardware PWM peripheral.

**Why:** the messages show PWM working in a standalone script but not inside the service. Garbage collection of the device object and load-induced jitter were both suspected. pigpio does not support the Pi 5 (outside knowledge, consistent with it being dropped the next day). The hardware PWM channel (GPIO12/13/18/19 through the RP1 `pwm-pio`/`dtoverlay=pwm`) was never tried through sysfs.

### 2.3 Fan safety heartbeat
`35fb43b` added a 10 s client-heartbeat timeout. `3fb9931` set `FAN_SAFETY_TIMEOUT = 0  # Disabled` during PWM debugging. **It was never re-enabled.** At HEAD the fan keeps running if the browser or kiosk dies.

### 2.4 GPIO access and permissions for local sensors (Jan 3)
| Commit | Change |
|---|---|
| `8d9f593` | `rpi-lgpio` from pip |
| `ff66f86` | apt `python3-lgpio` and a venv with `--system-site-packages` |
| `e173241`, `c9b0a18` | Detect and recreate venvs that lack system-site-packages |
| `54414a1` | root added to the gpio group |
| `ce321eb` | udev rule 0660 for the gpio group, plus `SupplementaryGroups=dialout gpio` |
| `0b1ed3d` | **0666 world-writable** and `chmod 666` |
| `c405141` | SupplementaryGroups removed |

The service always ran as `User=root`. The lasting side effect is `gpiozero`/`lgpio` coming from system site-packages, so they are not pinned in `requirements.txt`.

### 2.5 Sensor architecture
Generic bus types (`e102b49`) → 8, then 12 specific local Pi drivers (`4206c52`, `e2040cd`) → composite force balance (`edb67f5`) → ESP32 over UDP/WiFi (`98fd35e`, `f6052f7`, `0d017d8`) → real PlatformIO firmware (`9a6bbc4`).

The HX711 moved from the Pi (a Python bit-bang over lgpio, `c82b5b8`, which is timing-fragile on Linux) to an ESP32 two days after the Jan 3 struggle. The SDP811 also ended up on an ESP32. This looks like the main architectural decision: **put timing-sensitive acquisition on microcontrollers and keep the Pi as UI, controller and logger.** The local-driver code was never removed (see §3).

### 2.6 Data logging
CSV with rotation (`89521c0`) plus an in-memory 6 h buffer (`003dced`) → SQLite, about 12 hours later (`cc55360`). The CSV code is still present, commented out ("DISABLED").

### 2.7 PID details
- Feedforward added (`38baf93`) and removed (`610cc1b`) within 5 minutes.
- Autotune gain multipliers changed four times: classic Z-N → ×0.1 (`610cc1b`) → ×0.5 (`74962f9`) → empirical Kp=0.2·Ku, Ki=5.5·Ku/Tu, Kd=0.0065·Ku·Tu (`1d80567`).
- Zero-airspeed guard added (`d496ff5`) then removed (`6ad7f79`).
- Default autotune setpoint: 10 → 3.5 m/s (`e806cbe`) → 10 in the UI (`6ad7f79`).
- Sequence start: required PID to be running → auto-start PID (`f5ac669`) → client check removed (`8632a94`) → the server builds the controller (`47a1997`).

### 2.8 Self-update execution and restart (Nov 26)
Covered in Phase 1: `sudo bash` → `bash` → shell search → `sh` → shell search; and `restart` → `(sleep 3; restart) &` → `nohup restart` → `nohup start`.

### 2.9 Export format
Long format `Timestamp, Sensor ID, Value` (`72af949`) → wide format (`8278b2f`) → wide format with time range and progress (`5b77942`) → added Sequence and Step columns (`96dc57b`).

---

## 3. Features that existed and were removed or abandoned

No files were deleted. Removals happened inside files, and some "abandoned" features are still present as dead weight.

| Feature | Added | Removed or abandoned | Notes |
|---|---|---|---|
| Generic sensor types `gpio_analog`, `i2c`, `spi`, `uart` | `e102b49` | `4206c52` | Replaced by specific drivers |
| "Alert Threshold – High Velocity" (`highVelocity`) | initial settings | `7d1a1d3` | No alerting has existed since |
| JS lift/drag ratio and fixed graph series | `81e499a`/`ea8f250` | `473fafd` | Became a `calculated` default sensor `lift/drag` |
| CSV logging with rotation, "Data Logging" toggle, "Update Interval" setting | `89521c0` | `cc55360` | Code commented out in `app.py` (still there) |
| In-memory 6 h history buffer | `003dced` | `cc55360` | `/api/historical-data` survives, now backed by the DB |
| Configurable fan settings (enable, pin, frequency, min/max duty, PWM→0-10 V scaling) | `1207eb1` | `7501fdd` | Never restored; pin hard-coded at HEAD |
| Fan heartbeat auto-stop | `35fb43b` | `3fb9931` (timeout = 0) | Code present but inert |
| pigpio/pigpiod backend | `7ea6134`, `e421d4e` | `ca270dd` | |
| gunicorn and gevent deployment | several | `228a1a3` | eventlet and gunicorn still pinned in requirements |
| PID feedforward | `38baf93` | `610cc1b` | |
| PID "0.0 = invalid reading" guard | `d496ff5` | `6ad7f79` | See the safety issue in §4 |
| Fake autotune (sleep loop) | `1ab697b` | `2ea3f75` | |
| "Scan & Add Network Sensor" and "View Current Data" buttons | `98fd35e`/`f6052f7` | `3e46169` | Superseded by the Setup Wizard (`0d017d8`) |
| "Configure PID Settings" link on main page | `aab8ade` | `103f695` | |
| Manual UDP sensor creation | `98fd35e` | `0d017d8`+ | `udp_network` hidden from the type dropdown; wizard only |
| Mock sensor in normal mode | `e102b49` | `98ccd03` | Dev mode only |
| CDN socket.io | `81e499a` | `fc18cc5` | Vendored for offline use |
| Ping-based internet check | `1b86f3b` | `999a983` | |
| **Local Pi sensors** (HX711, ADS1115, BMP280, SDP811, DHT22, DS18B20, MCP3008, MPU6050, XGZP6847A, BME280, INA219, VL53L0X) | `4206c52`, `e2040cd` | **Not removed** | Still in `SENSOR_TYPES`/`SENSOR_HANDLERS`, the "Configure Hardware" UI, the help text and `install_sensor_libraries.sh` (which also installs MAX31855, which never had a handler). In practice superseded by the ESP32s. |
| GPIO pin allocator, Pi 5 lgpio/udev setup | `4605b37`, Jan 3 | Not removed | Only matters for local sensors and the fan |

---

## 4. Problems fixed again and again (fragile areas)

1. **Self-update from the web UI.** About 20 commits on Nov 26, and a settings-loss safeguard on Jan 19 (`0edfda4`). Running an updater that restarts its own parent service is inherently fragile.
2. **Server and concurrency model.** Three rounds (§2.1), plus the gunicorn `post_fork` thread-start saga (`fd07747`, `e2d417e`, `b7a43b5`, `203f5c2`). There was also a missing-import fix (`b855e2a`, `socket`; `c00e2ea`, `request`) that a test or lint would have caught.
3. **Fan PWM.** 3 commits on Jan 4 and 12 on Jan 20–21 (§2.2). The root cause is not documented.
4. **GPIO on Pi 5 and the HX711.** 17 commits on Jan 3 (§2.4).
5. **PID and autotune.** About 20 commits in 3 days. Structural problems remain at HEAD:
   - **Autotune reads airspeed from the latest SQLite row** (`SELECT … ORDER BY timestamp DESC LIMIT 1`, from `2ea3f75`) while sampling at 10 Hz. Rows are flushed in batches every 5 s (10 s before `5b77942`), so the relay sees stale, step-like data. That alone can explain why classic Z-N gains were wildly off and needed "empirical" multipliers.
   - The relay has no hysteresis. ESP32 data defaults to **1 Hz** (`sensor_rate=1000`). The main loop samples at 5 Hz while PID runs at 10 Hz.
   - **Stale or missing UDP data reads as 0.0** (`read_udp_sensor`, unchanged since `98fd35e`). `6ad7f79` removed the 0.0 guard, so a dead airspeed sensor makes the PID ramp the fan toward 100 %. The same 0.0 values are logged to the DB as if they were real readings.
   - The e-stop is orchestrated client-side (`stopFan()` in `main.js` calls sequence stop, autotune stop, PID stop and fan stop one after another). `/api/fan/stop` alone does not stop the PID thread, which sets the fan again 100 ms later.
   - Combined with the disabled heartbeat (§2.3), the fan has **no server-side watchdog**.
6. **UDP sensor lifecycle.** Auto-creation from traffic caused deleted sensors to come back (`2aa2e61`, `bc94afd`, `103f695`, `63c8d77`).
   - The HEAD matching loop builds prefixes from `parts[:1]` (for example `"esp32"`). Deleting **any** `esp32_*` sensor therefore blocks auto-creation for **every** `esp32_*` device.
   - `auto_create_udp_sensor` runs on every packet, and `print` runs for every packet, which floods the journal.
   - ESP32 firmware validates `sensorID == ":"` because hand-rolled JSON parsing with `substring` produced bad IDs.
7. **ESP32 management UI.** About 10 commits on Jan 15. The firmware exists in **four or five copies**: embedded in `settings.html`, `esp32_sensor_template.ino`, and `sensor_template.cpp`, `hx711_main.cpp`, `sdp811_main.cpp` in the firmware folder.
8. **WiFi management.** 2 commits on Dec 9 and 6 on Jan 4 (interface detection, root vs sudo, nmcli profiles for WPA).
9. **Graph interaction on touch.** 6 commits on Dec 6, plus cache-busting (`?v=7`, no-cache headers `7918b18`).
10. **Data export and DB growth.**
    - Rotation and size caps (CSV), then SQLite with 24 h retention and an hourly `DELETE` (no `VACUUM`, no WAL).
    - Export went from long to wide format with chunking and progress (`8278b2f`, `5b77942`) because building one row per timestamp is heavy.
    - The `PRIMARY KEY (timestamp, sensor_id)` with `INSERT OR REPLACE` silently overwrites collisions.
    - There is no run or session table: sequences are tagged per row, and system values are mixed in as `_SYSTEM_*` pseudo-sensors.
    - The docstring in `5b77942` claims "Database stores full resolution … up to 200Hz from UDP", which is false. The DB stores a 5 Hz snapshot of last values.
11. **API naming churn.** `105e8eb`, `434431a`, `60a3c43` led to the duplicated keys in `/api/pid/status`.
12. **Documentation drift.**
    - The README was last touched on Nov 26 and still describes gunicorn.
    - The help modal (`b381993`) says UDP ports 5005–5007 (the real default is 5000) and an ISO-8601 export with a metadata header (the real export has raw epoch timestamps and no header).
    - Commit messages often misdescribe their diffs (`6944bbc`, `ca270dd`, `ac9db04`).

---

## 5. Hardware facts recorded in the history

**Raspberry Pi**
- Raspberry Pi 5 ("Designed for Raspberry Pi 5 with a 1080p touchscreen display", README `81e499a`). Pi 5 lgpio work (Jan 3). The CAD mount includes the "Pi 5 Mechanical Reference" model (`e3e2efc`).
- The OS is Raspberry Pi OS / Debian with NetworkManager (nmcli) and raspi-config.

**Fan drive**
- PWM out of the Pi into a **PWM→0-10 V converter/"dimmer" module**: "0-10V PWM modules", "100% for 10V (assuming proper voltage divider)" (`1207eb1`, `17a25be`, `9ab3386`). The fan is therefore driven by a 0-10 V control input, which fits a VFD or EC fan. No ESC, VFD model or fan model is named anywhere.
- No RPM or power feedback was ever implemented; `rpm` and `power` only ever existed as mock data.
- Pin: **GPIO12 (physical pin 32)** at HEAD (`1429b58`), originally GPIO18/pin 12.
- Frequency: **2 kHz** at HEAD (`9ab3386`), originally 1 kHz.
- Minimum fan output under PID is 15 % (`aab8ade`); the help text says "typical 15–20 %".

**Airspeed and plant behaviour**
- Sensirion **SDP811-500Pa** differential pressure sensor on a pitot (`4206c52`). ±500 Pa is about 28–29 m/s at ρ≈1.2, which matches the 0–30 m/s slider and autotune max of 30.
- Example formula: `sqrt(max(0, dp*2/1.225))` (help modal).
- Measured plant data: manual gains that worked were **Kp=2, Ki=3.5, Kd=1**, and the relay test gave **Ku≈9.6, Tu≈15 s** (comment in `1d80567`). This is a slow plant with a period of about 15 s.
- The setpoint rate limit is 3 m/s per second.

**ESP32 nodes** (`9a6bbc4`)
- PlatformIO, `esp32dev`, Arduino framework, 115200 baud. ESPAsyncWebServer on :80 and Preferences (NVS) for configuration.
- SDP811 node: I2C on **SDA=GPIO16, SCL=GPIO5** at 400 kHz. It reads every 1 ms, averages per send, and applies a third-order calibration polynomial (a–d).
- HX711 node (bogde/HX711 0.7.5): **lift DOUT 16/SCK 4, drag DOUT 17/SCK 5, third channel ("temp") DOUT 18/SCK 19**.
- If a sensor is missing, both firmwares **silently send sine-wave fake data**.
- Default ID is `esp32_sensor_1`, or `esp32_sensor_<last MAC chars>`. Firmware version 1.1.0.

**Local Pi sensor defaults (legacy):** HX711 DOUT GPIO5, PD_SCK GPIO6; DHT pin GPIO4; SPI CS GPIO8; I2C1 on GPIO2/3. The SDP811 default address is 0x25 and XGZP6847A 0x6D (`4605b37`, `4206c52`, `e2040cd`).

**Network**
- Web UI on TCP **80**.
- UDP **5555** discovery broadcasts every 3 s, with `{"type":"announcement","sensor_id","ip","mac","sensor_type","firmware","multi_value","sensor_keys":[…]}`.
- UDP **5000** for data, as `{"id","value"}` or `{"id","values":{…}}`. The UDP buffer is 2048 bytes.
- ESP32 HTTP API: `/status`, `/config`, `/start`, `/stop`.
- `udp_monitor.py` listens on 5556.
- The ESP32 firmware joins a dedicated tunnel WLAN; credentials are covered in §6.

**Display:** 1080p touchscreen, kiosk-style UI, European decimal formatting.

**CAD:** an ESP32 + Sensirion enclosure and a touchscreen mount with a Sub-D connector mount.

**Service and deployment**
- systemd `windtunnel.service`, `User=root`, `Restart=always`, `RestartSec=10`, installed in `~/windtunnel-controller`.
- venv with `--system-site-packages`.
- `/etc/udev/rules.d/99-gpio.rules` (gpiochip 0666), `/etc/sudoers.d/windtunnel-wifi` (passwordless nmcli and iwlist).
- UFW opens port 80. The self-updater runs `git pull origin main` from a GitHub URL hard-coded in `install.sh`.

**Runtime files** (none ever committed, and there is no root `.gitignore`): `settings.json` (sensors, PID gains, calibration), `sequences.json`, `deleted_udp_sensors.json`, `sensor_data.db`.

**Database schema history**
- `cc55360`: `sensor_data(timestamp REAL NOT NULL, sensor_id TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY(timestamp, sensor_id))`, with `idx_timestamp` and `idx_sensor_time(sensor_id, timestamp)`.
- `96dc57b`: added `sequence_name TEXT` and `step_number INTEGER` through a PRAGMA check plus `ALTER TABLE`.
- `73c10b7`: added the `_SYSTEM_Fan_Power_%` and `_SYSTEM_PID_Setpoint_m/s` pseudo-sensor rows.
- Retention is 24 h, configurable as `dataRetentionHours` (`1b86f3b`).

**Sample rates:** UI and logging loop 500 ms → 200 ms (`f6d2e1d`); PID 10 Hz; ESP32 default send interval 1000 ms.

---

## 6. Sensitive material in the history

- **Real WiFi credentials (SSID and password, not placeholders, and weak).** They are hard-coded in `esp_firmware/Windtunnel_load_cells/src/hx711_main.cpp` (lines 23–24) and `src/sdp811_main.cpp` (lines 22–23), added in `9a6bbc4` (2026-01-28) and **still present at HEAD**. Values not reproduced here. The other firmware copies (`settings.html` embedded copy, `esp32_sensor_template.ino`, `sensor_template.cpp`) use placeholders. `install.sh` clones over plain HTTPS without credentials, which suggests the GitHub repo is public. **Rotate the tunnel WLAN password** and consider purging it from history.
- **Flask `SECRET_KEY = 'your-secret-key-here'`** placeholder since `81e499a`. It is not a leaked secret, but it means any session signing is forgeable.
- **Personal data:** every commit has the author's personal Gmail address. `9c2861b` ("credits") adds two full names and a class/cohort code to the UI footer. This is fine if intended; just be aware of it if the repo is public.
- **No API keys, tokens or real internal IPs found.** Only `8.8.8.8`, the placeholder `192.168.1.100` and broadcast addresses appear. No `settings.json` or DB was ever committed.
- **Security posture that was committed**, relevant to a rewrite:
  - The service runs as root on :80 with no authentication, and the web "Update" button runs `install.sh` as root after `git pull` from GitHub.
  - Passwordless sudo for nmcli and iwlist (`1b86f3b`). WiFi passwords are passed on the nmcli command line.
  - World-writable `/dev/gpiochip*` (`0b1ed3d`).
  - `cors_allowed_origins="*"` and `allow_unsafe_werkzeug=True`.
  - The ESP32 `/config` HTTP endpoint has no authentication: anyone on the WLAN can redirect sensor data.
  - **Formula evaluation with `eval`:** `ac9db04` ("prevent security risks") actually **removed** the character-whitelist regex and replaced it with `eval(expr, {'__builtins__': {}} + math)`, which is a known-bypassable sandbox. Force-balance formulas still use the regex plus `eval` (`edb67f5`), and the `str(s1)` substitution breaks on scientific notation.

---

## 7. Takeaways for the rewrite

**Requirements the history confirms**
- Runs **offline** on a Pi 5 kiosk with a 1080p touchscreen. It needs touch-friendly graphs, European number formatting, SI internally with display units, and no CDN.
- **Acquisition happens on ESP32 nodes over WiFi/UDP**: an SDP811 pitot node and an HX711 three-load-cell node (lift, drag, third). The design needs discovery, remote configuration (target IP and port, rate, ID, calibration) and multi-value packets. Local Pi sensors were a detour, so drop them or make them a plugin.
- **Derived quantities**: airspeed from Δp, a force balance with tare and calibration (s1–s3 with geometry), and L/D. Use a real expression parser (for example `asteval`/`simpleeval` or a small AST whitelist), not `eval`.
- **Fan via PWM to a 0-10 V module** on GPIO12 at about 2 kHz, with a 15 % minimum under closed loop. Make pin, frequency and duty scaling configuration again, as in `1207eb1`.
- **Closed-loop airspeed PID**: slow plant with Tu≈15 s, known-good gains Kp 2 / Ki 3.5 / Kd 1, setpoint ramping, anti-windup, live setpoint changes, and Manual/PID modes.
- **Sequences** (hold, ramp, step, sine, loop) with each logged sample tagged by sequence and step.
- **Logging and export**: continuous logging with retention, CSV export to USB in wide format with time ranges and sequence columns, and fan and setpoint logged next to the sensors.
- Field maintenance: some way to update. WiFi joining from the UI was wanted.

**Pitfalls to design out**
1. **Choose one concurrency model at the start and keep it.** Three rounds of flip-flopping came from mixing OS threads, blocking I/O, eventlet/gevent and gunicorn forking. Use either a single asyncio process (for example FastAPI/uvicorn or aiohttp, asyncio UDP, a websocket broadcast) or plain threads with a production WSGI/ASGI server and **one worker**. Never start hardware or socket threads at import time.
2. **Safety belongs on the server, in hardware, or both.**
   - Add a watchdog: if airspeed data is stale or missing, or the controlling client disappears, ramp the fan down. Never treat a missing value as 0.0 or let the firmware send sine waves.
   - Make e-stop a single server command that cancels sequence, autotune and PID atomically.
   - Consider a hardware e-stop and a fail-safe default of PWM low → 0 V.
3. **Separate "latest value" from "storage".** The control loop must use an in-memory, timestamped latest-value store with explicit staleness, never the DB. Autotune read the DB, which is the single biggest PID bug.
4. **Fan output abstraction.** Write one small, testable `FanOutput` driver, and verify it on a scope or meter before integrating it. Prefer the Pi 5 hardware PWM (`dtoverlay=pwm-2chan`, sysfs or `rpi-hardware-pwm`) over software-timed lgpio. Hold a strong reference to the device object.
5. **Data model.**
   - Add a run/session table (run_id, sequence, step and metadata) instead of per-row tags and `_SYSTEM_` pseudo-sensors.
   - Store raw ESP32 samples with the ESP's own sequence number or time if full rate matters. Don't claim 200 Hz while sampling a 5 Hz snapshot.
   - Use WAL mode, periodic VACUUM or incremental cleanup, and stream the export.
6. **Device identity.** Use stable IDs (MAC-based) and an explicit "adopt or ignore device" step instead of auto-creating sensors from traffic and then blacklisting them by prefix.
7. **One firmware source of truth** (the PlatformIO project), with:
   - real JSON parsing (ArduinoJson)
   - credentials kept out of the repo (a `secrets.h` that is gitignored, or WiFiManager or a provisioning step)
   - versioned packet schema
   - authenticated or at least LAN-restricted configuration
8. **Deployment.**
   - Don't run as root. Use a dedicated user with `CAP_NET_BIND_SERVICE` or a reverse proxy, gpio group membership and NetworkManager polkit rules instead of sudoers.
   - Pin every dependency, including gpiozero and lgpio.
   - Keep runtime state in `/var/lib/...`, outside the git checkout, and add a `.gitignore`.
   - Make updates an explicit out-of-band step (a script or package) rather than a root `git pull` behind a web button.
9. **Write it down and test it.** Add a few unit tests (PID and formula parser), a smoke test of imports and startup, and lint. Two missing-import commits and many "fix" commits would have been caught early. Keep the README and help in sync with reality, and keep a decision log, because the commit messages proved unreliable.
10. **UI structure.** Split the monolith: 5.3k-line `app.py` and 4k-line `settings.html` with inline JS and an embedded firmware copy. Use one API naming scheme from day one; the PID status endpoint returns every value under two names.
