# 3. Known issues in the current implementation

These are the issues that matter for the rewrite: what *not* to carry over.
Every item was checked against the code at `9a6bbc4`. Line references are to
that commit. Issues are ordered by severity.

## 3.1 Safety (fan may run when it should not)

| # | Issue | Where |
|---|---|---|
| S1 | **Lost airspeed signal → fan goes to full power.** A stale, unknown or erroring UDP channel reads **0.0**, never "no value". The PID only skips `None`, so it sees 0 m/s and winds the fan up toward 100 %. The same zeros are logged as real data. A guard against this was added (`d496ff5`) and later removed (`6ad7f79`). | `app.py:1928-1954`, `1026-1037` |
| S2 | **Nodes stream fake data when hardware is missing.** The SDP811 node sends a 0–100 Pa sine wave (≈0–13 m/s after the airspeed formula), and the PID would chase it. The HX711 node sends sine forces. Nothing in the packet marks them as simulated. | `sdp811_main.cpp:533-563`, `hx711_main.cpp:526-548` |
| S3 | **No watchdog.** The heartbeat auto-stop exists but `FAN_SAFETY_TIMEOUT = 0` disables it, yet the UI shows "🛡️ Safety Active". If the browser, kiosk or network dies, the fan keeps running. If the Python process dies, the PWM pin's state is undefined. | `app.py:441`, `978-995` |
| S4 | **STOP is not atomic.** The dashboard STOP sends four HTTP requests one after another before the fan-stop request. It does not stop an auto-tune started from the settings page, because `window.pidAutoTuning` only exists there and auto-tune drives the fan itself. `/api/fan/stop` alone does not stop the PID thread, which re-sets the fan 100 ms later. | `main.js:1244-1296` |
| S5 | **No interlock between controllers.** Manual fan, PID, sequence and auto-tune can all write the fan at the same time. `pid_start` does not check whether auto-tune is running. A sequence keeps "running" after PID is stopped. | `app.py:3207+`, `3378+`, `5097+` |
| S6 | **Sequence stop and completion leave the fan running** at the last setpoint (PID stays on). | `app.py:4946-4949`, `5201-5222` |
| S7 | **The UI can lie about state.** `pid_update` is only emitted while PID is enabled, so if PID stops for any other reason the dashboard shows "PID: ACTIVE" with frozen numbers. Manual fan state is never reloaded on page load. | `main.js`, `app.py:1051` |
| S8 | **Anyone on the network can drive the fan.** There is no authentication. Data packets can also be spoofed: anyone on the WLAN can inject airspeed values into the PID. | everywhere |

## 3.2 Measurement correctness

| # | Issue |
|---|---|
| M1 | **Logged data is a 5 Hz sample-and-hold snapshot**, not the sensor stream. Faster packets are overwritten, and nothing is averaged. A docstring claims "full resolution up to 200 Hz", which is false. |
| M2 | **Auto-tune works on stale data.** It reads airspeed from the newest SQLite row, but rows are only flushed every 5 s. This adds seconds of artificial dead time, which very likely explains the odd "empirical" tuning multipliers and the Tu≈15 s. (`app.py:3473-3487`) |
| M3 | **Airspeed ignores air density.** The suggested formula uses a fixed ρ = 1.225 kg/m³, with no temperature or pressure correction, even though the node sends temperature. The only density model is in the dead Pi-side SDP811 driver, which uses the wrong class name (`Sdp8xxI2cDevice`), wrong method names and the wrong I²C address (0x25 instead of 0x26). |
| M4 | **Load cells send raw ADC counts**, but the setup wizard labels them as N. The third cell is keyed `temp` and labelled °C. Tare happens only at node boot, and there is no remote tare. |
| M5 | **Force-balance calibration is single-point.** It "averages 50 samples at 20 Hz" from a cache that only updates at 5 Hz. The formula substitution `str(value)` breaks on scientific notation (`1e-05` fails the regex, so the result is 0). |
| M6 | **HX711 node timing.** One packet takes about 3 s, the three channels are skewed by up to about 2 s from each other, and the configured rate is meaningless. |
| M7 | **SDP811 node accumulators grow while not streaming**, so the first packet after `/start` averages the whole idle period. If a send interval has no successful read, the node sends 0 Pa / 0 °C. |
| M8 | **Errors read as zero** (init failure, read exception, division by zero) instead of NaN/None in most handlers. Zeros are indistinguishable from real readings. |
| M9 | **Pi IP selection is fragile.** The IP the ESP is told to send to comes from the "connect to 8.8.8.8" trick, with fallbacks `0.0.0.0` or `127.0.1.1`. On a Pi with Ethernet plus WiFi, or with no default route, nodes stream into the void. |
| M10 | **Channel ID collisions.** Both firmwares default to `esp32_sensor_1` and both send `temp`, so two fresh nodes overwrite each other's values. |
| M11 | `INSERT OR REPLACE` on `PRIMARY KEY(timestamp, sensor_id)` silently overwrites collisions. NaN from a node (`nan`) is invalid JSON, so the whole packet is dropped. |

## 3.3 Functional bugs

| Bug | Where |
|---|---|
| Acquisition, logging and UDP reception only start after the **first browser connects**. | `app.py:4840-4852` |
| Sequence **pause** doesn't freeze the step clock, so steps are skipped or shortened on resume. `hold` and `step` behave identically, and the setpoint rate limit makes "step" a ramp anyway. | |
| **Deleted-channel blacklist** prefix-matches on `"esp32"`, so deleting one default-named channel blocks auto-creation for every ESP node. | `app.py:1587-1600` |
| `x \|\| default` patterns turn 0 into the default (`decimalPlaces`, Ki, Kd, HX711 offset). Auto-tune reports failure when Ki or Kd is 0. | settings.html, main.js |
| **Downloadable ESP32 template doesn't compile.** The copy embedded in settings.html doesn't compile either, and its instructions refer to removed buttons. | |
| `udp_monitor.py` listens on the wrong port. | |
| History graph refetches in an endless loop when the window extends past the oldest data. Closing the graph mid-fetch leaves a 60 fps redraw loop running. | main.js |
| Dark mode does nothing, and many CSS variables are undefined. Toasts render under modals. "No WiFi adapter" clears the sensor modal. | settings.html |
| Export has no confirmation or cancel. The date-range option has no UI. Timestamps are raw unix floats, but the help text says ISO-8601. | |
| "Reset to defaults" silently wipes channels, PID gains and calibration. | |
| Settings writes from the UDP thread (auto-create) race with HTTP writes. Transient UI fields (`status`, `last_value`) get persisted into `settings.json`. | |

## 3.4 Security

* The service runs as root on port 80 with no authentication, `cors_allowed_origins="*"` and a placeholder `SECRET_KEY`.
* The web "Update" button runs a root `git pull` plus installer. NOPASSWD sudo is granted for `nmcli`/`iwlist`, and the WiFi password is passed on the command line. `/dev/gpiochip*` is world-writable (0666).
* `eval` is used for formulas. Commit `ac9db04`, titled "prevent security risks", actually **removed** the character whitelist.
* User- and network-supplied strings are injected unescaped into HTML/`onclick`: channel names, SSIDs and ESP announcement fields. Any device on the LAN can broadcast an announcement.
* `/api/export/data` writes to any path the client supplies. `/api/udp/*-device` makes the Pi send HTTP to any IP the client supplies.
* The ESP32 HTTP API has no authentication, so anyone on the WLAN can redirect a node's data. The parser ignores Content-Type, which makes it CSRF-able from any browser on the LAN.
* **Real tunnel-WLAN credentials are committed** in `esp_firmware/Windtunnel_load_cells/src/hx711_main.cpp` and `sdp811_main.cpp` (commit `9a6bbc4`). The repository is **public**. Rotate that password, and consider purging it from history.

## 3.5 Maintainability

* **One 5 300-line module**, global mutable state, 155 `print` calls mixed with 112 `logger` calls (including one per UDP packet and three per force-balance read at 5 Hz), and a lot of commented-out dead code (CSV logging, log endpoints).
* **Dead features still present:**
  * 12 Pi-local sensor drivers and their installer,
  * a GPIO pin allocator,
  * mock sensors,
  * the servo placeholder,
  * gunicorn `post_fork`,
  * unused gunicorn/eventlet dependencies.
* **Four or five copies of the ESP32 firmware:**
  * the embedded string in `settings.html`,
  * the root `.ino`,
  * `sensor_template.cpp`,
  * `hx711_main.cpp`,
  * `sdp811_main.cpp`.
* **Inconsistent API:** different response envelopes, duplicated keys (`running`/`enabled`, `target_speed`/`target_airspeed`), and `color` vs `chart_color`.
* **No tests, no CI, no type hints**, and dependencies are unpinned or come from system site-packages.
* **Stale documentation:** the README (gunicorn, mock data, "future enhancements" that already exist) and the help modal.
