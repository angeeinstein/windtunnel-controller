# Backend review notes (app.py, install.sh) — raw working notes

## Runtime
- systemd `windtunnel.service`, User=root, `venv/bin/python3 app.py` -> Werkzeug dev server via socketio.run(port 80, allow_unsafe_werkzeug=True), async_mode='threading'.
  README says gunicorn — stale. post_fork gunicorn hook unused.
- venv with --system-site-packages (for python3-lgpio). udev rule makes /dev/gpiochip* 0666. sudoers NOPASSWD for iwlist + nmcli (pointless since root).
- Web "Update" button: git fetch, runs `install.sh auto-update` (git stash + git pull origin main, pip install, restart service via nohup).
- Files (mixed absolute/relative paths!): settings.json (abs), sensor_data.db (abs), sequences.json (CWD-relative), deleted_udp_sensors.json (CWD-relative). No .gitignore at root.
- SECRET_KEY placeholder, CORS *, no auth on any endpoint (fan control, wifi connect, git update, export to arbitrary path).

## Threads
- background_data_updater (started lazily on FIRST Socket.IO client connect!) — 5 Hz (sleep 200ms + work). Calls generate_mock_data() (misnamed: it is THE sensor acquisition function) -> polls every configured sensor, evaluates calculated & force-balance sensors, queues DB rows, emits `data_update` (throttle 10Hz but loop is 5Hz so effectively ~5Hz), flushes DB every 5 s, purges data > retention hourly.
  => With no browser connected after boot, nothing is acquired/logged, UDP listeners not even started, PID has no fresh values.
- check_fan_safety thread — FAN_SAFETY_TIMEOUT = 0 => disabled. Heartbeat infra exists but dead.
- udp_discovery_listener — UDP 5555, JSON {"type":"announcement","sensor_id","ip","mac","sensor_type","firmware","multi_value","sensor_keys"}; devices expire after 60s.
- udp_listener_thread(port) — one per configured port (default 5000), started from init_udp_sensor. JSON single {"id","value"} or multi {"id","values":{k:v}} -> ids "<id>_<k>". Every packet printed (log spam at high rates). Auto-creates sensor config for unknown ids (writes settings.json from the UDP thread, unsynchronised) unless blacklisted in deleted_udp_sensors (fuzzy prefix matching).
- pid_control_loop — 10 Hz, reads sensor_last_values[airspeed_sensor_id] (updated at 5 Hz) -> set_fan_speed(int(output)); emits `pid_update`.
- sequence_execution_thread — 10 Hz, rewrites PID setpoint.
- auto-tune thread (ad hoc, inside request handler).
- /api/data and socket `request_data` call generate_mock_data() concurrently with the background loop (concurrent HX711 bit-banging!).

## Data path / important semantics
- UDP data arrives at whatever rate the ESP sends, stored as latest value only (udp_sensor_data). The 5 Hz loop SAMPLES the latest value — no averaging; DB comment "stores full resolution up to 200Hz" is false. Effective logged rate = 5 Hz, sample-and-hold.
- Stale UDP value (older than timeout, default 5 s) -> read returns 0.0 (not None). sensor_last_values gets 0.0 -> PID sees 0 m/s airspeed -> drives fan up toward 100 %. SAFETY ISSUE: sensor loss = full power. (PID skips only on None.)
- Init failure / read error in most handlers returns 0 -> indistinguishable from real zero.
- DB: SQLite `sensor_data(timestamp REAL, sensor_id TEXT, value REAL, sequence_name, step_number, PK(timestamp,sensor_id))` long format, indexes on timestamp and (sensor_id,timestamp). INSERT OR REPLACE batch every 5 s. Retention default 24 h (setting dataRetentionHours). System pseudo-sensors `_SYSTEM_Fan_Power_%` (only when fan running) and `_SYSTEM_PID_Setpoint_m/s` (only when PID enabled).
- Export: POST /api/export/data -> CSV wide format (Timestamp, Sequence, Step, <sensor ids...>) written to a mounted USB drive path; time range all/last_minutes/last_hours/date_range; progress via `export_progress` socket event; synchronous inside request. Timestamps are raw unix floats.
- Units: everything SI in backend; client converts for display (velocityUnit, temperatureUnit).

## Sensor model (settings.json "sensors": [...])
- {id, name, type, unit, color | chart_color (inconsistent!), enabled, config{}}
- Types: mock, calculated (formula with sensor ids, eval with restricted globals, iterative dependency resolution), force_balance_lift/drag (3 source sensors s1..s3, tare offsets, geometric formula, calibration factor), udp_network, plus 12 Pi-local hardware types (HX711 via lgpio bit-bang, ADS1115, BMP280, SDP811, DHT22, DS18B20, MCP3008, MPU6050, XGZP6847A, BME280, INA219, VL53L0X).
  Local hardware types gated by importable library (check_sensor_library_availability) unless developerMode.
- DEFAULT_SENSORS = 8 mock sensors; GET /api/sensors WRITES defaults to settings.json if list empty.
- Evaluation order: base sensors -> calculated -> force balance. A calculated sensor cannot reference a force-balance sensor (unknown id stays in formula -> NameError -> None).
- Force-balance formula: string replace s1/s2/s3 with str(float) then regex whitelist [\d\s.+-*/()]; a value like 1e-05 contains 'e' -> rejected -> returns 0.0. Also prints 3 lines per read (5 Hz).
- Force-balance calibration flow: start -> tare (avg N=50 samples of sensor_last_values at 20 Hz, but those values update at 5 Hz) -> capture with known force -> factor = F/raw -> save into sensor.config.calibration. Single-point calibration only.
- GPIO pin allocator /api/gpio/available-pins (Pi 5 BCM map), fan pin 12 reserved.

## Fan
- gpiozero PWMOutputDevice(GPIO12, frequency=2000) — comment: "good for most 0-10V PWM modules". So the fan/VFD/ESC is driven by a PWM->0-10 V converter module. Pin factory auto (on Pi 5 -> lgpio, software PWM => jitter).
- set_fan_speed clamps 0..100, sets running = speed>0. Lots of print debug.
- No ramp limiting on manual fan changes. No hardware/watchdog failsafe; if the process dies, PWM output state is whatever lgpio leaves.

## PID
- PIDController: kp 5, ki 0.5, kd 0.1 defaults (settings pid_kp/ki/kd), output clamp [min_fan_speed (15), 100] %, setpoint rate limit 3 m/s per s, derivative on measurement, conditional-integration anti-windup + integral clamp.
  - Output computed twice (raw for anti-windup decision then final); fine but messy. dt from wall clock.
  - Because min_output = 15 %, PID can never stop the fan; stop = separate endpoint.
  - set_fan_speed(int(output)) -> 1 % quantisation.
- Settings changes applied live to running controller.
- /api/pid/start, /stop (stop also sets fan 0), /status (duplicate keys for compat: running/enabled, target_speed/target_airspeed...), /setpoint (live change), /settings GET/POST.
- Auto-tune (/api/pid/autotune): relay method at 70/85/100 % of a target (default 3.5 m/s), base fan speed heuristic, relay ±20 %, 5–12 cycles, 30–150 s per setpoint. Ku = 4d/(πa), Tu from every-other zero crossing. Tuning rule "empirical": Kp=0.2Ku, Ki=5.5Ku/Tu, Kd=0.0065KuTu (comment: matched manual Kp=2, Ki=3.5, Kd=1 vs Ku≈9.6, Tu≈15 s).
  - BUG: reads airspeed from SQLite (latest row) which is flushed only every 5 s -> the relay acts on data up to 5 s old. This adds a large artificial dead time; the "Tu≈15 s" is very likely dominated by this artefact => empirically-fudged multipliers compensate for a bug.
  - `amplitude` may be undefined at first logged cycle if <20 samples -> NameError -> abort.
  - Results only in memory (pid_state.auto_tune_*); UI must apply/save. Overwrites pid_state.airspeed_sensor_id without saving.
  - pid_start doesn't check auto_tuning -> both could drive the fan.

## Sequences (sequences.json, dict name -> {steps:[...]})
- Step types: hold {airspeed, duration}, step {airspeed,duration} (identical to hold; setpoint rate limit makes it non-instant anyway), ramp {start_airspeed,end_airspeed,duration}, sine {center_airspeed, amplitude, period, duration}. Optional servo_angle placeholder (servo_state never enabled).
- Server-side execution thread; start auto-starts PID with first step's setpoint; loop option; pause toggles (BUG: elapsed time keeps running during pause, step_start_time not shifted -> steps get skipped on resume); stop doesn't stop PID/fan (fan keeps running at last setpoint) — check UI.
- If PID is stopped while sequence runs, sequence keeps "running" doing nothing.
- DB rows tagged with sequence_name + step_number (1-based) for export.
- Events: sequence_progress (10 Hz), sequence_loop, sequence_complete.

## System endpoints
- WiFi: /api/wifi/status (iw), /scan (iwlist), /connect (nmcli, hardcoded wlan0). Internet check (8.8.8.8:53).
- /api/update (git + install.sh auto-update, streams `update_progress`), /api/version (git hash/date).
- /api/logs/clear (DELETE all data), /api/settings/reset.
- /esp32-code serves root esp32_sensor_template.ino (relative path).
- /api/test-sensor, /api/refresh-sensor-libraries, /api/sensor-status/<id>.
- ESP32 HTTP control: /api/udp/discover, configure-device (POST /config {target_ip,target_port,sensor_rate,sensor_id}), start-device (/start), stop-device (/stop), device-status (/status), setup-device (wizard: configure + create sensors + start).
  Pi IP found via UDP connect to 8.8.8.8 (fails on an offline network -> 0.0.0.0 in one copy, hostname fallback in other).

## Socket.IO events (server)
emit: data_update, pid_update, sensor_added, settings_updated, export_progress, update_progress, sequence_progress, sequence_loop, sequence_complete, fan_emergency_stop (dead)
on: connect, disconnect, heartbeat, request_data

## Dead code / leftovers
- CSV logging (commented ~200 lines), log file endpoints (commented), servo_state, FAN_SAFETY_TIMEOUT=0, check_fan_safety, get_directory_size_mb, post_fork, duplicate imports, `return False` twice, updateInterval "Fixed at 500ms" comment vs 200, import math twice, init_database called twice.
