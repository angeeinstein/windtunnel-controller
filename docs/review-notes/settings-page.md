# Review: `templates/settings.html` (3921 lines, read in full)

## 0. File anatomy

| Lines | Content |
|---|---|
| 1-7 | Head; loads `static/css/style.css` |
| 8-623 | Inline `<style>`, about 615 lines (page, toggles, notifications, spinner, sensor modal, hardware modal, status badges) |
| 625-1151 | Page body: 6 `settings-section` cards plus a "Save All Settings" button |
| 804-1106 | **About 300 lines of Arduino C++ embedded in a `<textarea>`** (ESP32 sketch) |
| 1153-3501 | Main `<script>`, about 2350 lines, 58 functions, all global |
| 3503-3571 | Second `<script>`: Socket.IO, plus a **duplicate** DOMContentLoaded settings loader |
| 3573-3914 | 8 modals as static HTML (Sensor config, Setup Wizard, Hardware config, WiFi, Calibration, ESP32 Control, Fan/PID) |
| 3916-3918 | A **second** `#notificationContainer` (duplicate id) |

The page has no tabs. It is one long scrolling page of "cards", and most functions open modals. Counts: 292 inline `style="..."` attributes, 6 `cssText` blocks, 40 `innerHTML` assignments, 20 `console.log`/`location.reload` calls, 4 `prompt()` calls. There is no templating beyond two `url_for` calls (lines 7 and 3504). The page does **not** load `main.js`, so it does not share code with the dashboard.

---

## 1. Sections, modals and configurable fields

### 1.1 Page cards (main page)

**Display Settings** (638-680)
| UI | id | Type | Default (HTML) | Validation | Persisted key |
|---|---|---|---|---|---|
| Dark Mode | `darkMode` | div toggle (`.toggle-switch.active`) | off | none | `darkMode` (bool) |
| Developer Mode | `developerMode` | div toggle | off | none | `developerMode` (bool). Description: "Enable mock sensors and make all hardware sensors available for testing (even without GPIO)" |
| Show Decimal Places | `decimalPlaces` | number | 2 | HTML min 0, max 5. Backend clamps 0-5 | `decimalPlaces` (int) |
| Data Retention Period (hours) | `dataRetentionHours` | number | 24 | HTML min 1, max 720. No JS check | `dataRetentionHours` (int) |

**Measurement Settings** (683-713)
| UI | id | Options | Key |
|---|---|---|---|
| Velocity Unit | `velocityUnit` | `ms` (m/s), `kmh`, `mph` (the description says only "m/s or km/h") | `velocityUnit` |
| Temperature Unit | `temperatureUnit` | `c`, `f`, `k` | `temperatureUnit` |

`main.js` also supports `knots` (main.js:137, 151), but this page does not offer it.

**System Settings** (716-778)
- System Name `systemName`, text, default "Wind Tunnel Alpha", saved as `systemName`. Nothing outside the settings page appears to read it (grep of `main.js` and `index.html` finds no use).
- Buttons: **Configure Sensors** → `openSensorConfig()`, **Setup Wizard** → `openSetupWizard()`, **Download Code** → `downloadESP32Code()`, **PID Settings** → `openFanPIDSettings()`, **Check for Updates** → `updateSystem()`.

**Network Settings** (781-793): **Configure WiFi** → `openWiFiModal()`.

**ESP32 Network Sensor Code** (796-1123): a read-only textarea `#esp32Code` holding an Arduino sketch, a "Copy Code" button (`copyESP32Code()`), and setup instructions.

**Danger Zone** (1126-1148): **Reset to Defaults** → `resetSettings()`, **Clear Logs** → `clearLogs()`.

**Save All Settings** (1150) → `saveSettings()`. This button saves only the 7 fields above. Sensors, PID and calibration each have their own separate save paths.

### 1.2 Sensor Configuration modal `#sensorModal` (3574-3601; JS 1333-1806)
- The sensor list is rendered with `renderSensorList()` (1379). Each sensor card has:
  - Up/down reorder buttons (`moveSensor`) and **Delete** (`deleteSensor`, which asks for confirmation).
  - **Sensor ID (for formulas)**: text, placeholder "e.g., lift, temp1".
  - **Sensor Name**: text.
  - **Sensor Type**: select built from `/api/sensor-types`. `udp_network` is hidden unless the sensor already has that type ("via Setup Wizard"). Unavailable types are labelled "⚠️ (library not installed)" and disabled.
  - **Unit**: free text.
  - **Graph Color**: color input, default `#3498db`.
  - **Enabled**: Yes/No select, stored as bool `enabled`.
  - **Show on Dashboard**: Yes/No, stored as bool `showOnDashboard`. Hint: "Hide sensor from main dashboard (still available for formulas)".
  - A type-specific block from `renderSensorConfigFields()` (1451), described in section 3.
- **Add New Sensor** (`addNewSensor`, 1626) creates `{id: "sensor_<Date.now()>_<counter>", name: "New Sensor N", type: "mock", unit: "", color: "#3498db", enabled: true, config: {}}`.
- **Save Sensors** (`saveSensorConfig`, 1671) runs client-side validation:
  - IDs must not be duplicated or empty, and must match `/^[a-zA-Z_][a-zA-Z0-9_]*$/` (1689).
  - Calculated sensors must have a non-empty formula and must not reference themselves (word-boundary regex).
  - Every identifier in the formula must be another sensor's ID or one of the whitelist `e, pi, abs, min, max, sqrt, pow`.
  - Formula characters must match `/^[a-zA-Z0-9_\s\.\+\-\*\/\(\)\^]+$/`. Commas are not allowed (see the bugs section).
  - The formula must not contain division by a literal 0.
  - No operator may appear at the start (except `-`) or at the end, no two operators may be consecutive (`**` and `^` excepted), and no operator may sit right inside a parenthesis.
  - If validation passes, the page GETs `/api/settings`, sets `.sensors = sensors`, POSTs the **whole settings object** back, then reloads the page after 1 s.

### 1.3 Hardware Configuration modal `#hardwareModal` (3664-3687; JS 1808-2028)
This form is generated dynamically from `sensorTypes[type].fields`. The renderer `generateHardwareField` (1840) supports these field `type`s:
- `gpio_select`: calls `/api/gpio/available-pins` and builds a select. Each option shows "(Used by X)", "(Shared with X)" or "(Not compatible)" as applicable, and the response's `note` is shown underneath. If the fetch fails, it falls back to a number input (min 2, max 27).
- `info`: read-only `field.value` text.
- `sensor_select`: dropdown of other sensors from the in-memory `sensors` list. It is filtered by `field.sensor_type` if that is set, otherwise it shows all enabled sensors. Option label: `name (TYPE)`.
- `select`: `field.options`, which can be strings or `{value, label}` objects.
- `number`: `min`, `max` and `step` are passed through; step defaults to "any". The value is `parseFloat`'d on save.
- Anything else becomes a text input with a placeholder.
- When the field is `formula` and the type is `force_balance_*`, a tip appears about using the placeholders `s1`, `s2`, `s3`.

The renderer shows `field.description` but **not `field.help`**, even though most backend field definitions use `help` (see bugs).

Footer buttons: **Test Connection** (`testHardwareConnection`), Cancel, and **Save Configuration** (`saveHardwareConfig`). The Save button immediately calls `saveSensorConfig()`, which closes the sensor modal and reloads the page.

### 1.4 Force Balance Calibration modal `#calibrationModal` (3745-3765; JS 2207-2474)
This is a 3-step wizard, described in section 3.4.

### 1.5 UDP Sensor Setup Wizard `#setupWizardModal` (3604-3661; JS 2892-3340)
- Step 1 discovers devices through `GET /api/udp/discover` and lists them all, including stale ones. Each device card shows IP, MAC, type, firmware and sensor keys, with a "Select →" button.
- Step 2 has:
  - **UDP Port** `wizardPort`: default 5000, HTML min 1024, max 65535.
  - **Update Rate (ms)** `wizardRate`: default 1000, min 100, max 10000, step 100.
  - Per sensor key: **Display Name** (default `"<device_id> - <key>"`, or just the device id for single-value devices), **Chart Color** (palette `#FF6384, #36A2EB, #FFCE56, #4BC0C0, #9966FF, #FF9F40`), and a **Show on Dashboard** checkbox.
  - Sensor IDs are derived as `<device_id>_<key>` for multi-value devices, or `<device_id>` for single-value ones.
- **Finish** POSTs to `/api/udp/setup-device`, then reloads the page. There is no JS validation of port or rate (`parseInt` can produce NaN, which becomes `null` in JSON).

### 1.6 ESP32 Control modal `#esp32ControlModal` (3768-3822; JS 2648-2808)
- Read-only **ESP32 IP Address** `esp32IP`. It is filled by re-running discovery and matching by `sensor_id`.
- **Sensor Rate (ms)** `esp32Rate`: default 1000, min 100, max 60000. It is **not** loaded from the device.
- **New Sensor ID (optional)** `esp32NewID`.
- Buttons: Get Status, Start, Configure, Stop Data Transmission (Stop also closes the modal).

### 1.7 WiFi modal `#wifiModal` (3690-3742; JS 2050-2205)
Shows the current connection (SSID, signal %, dBm, signal bars), an Internet check ("Check Now"), and a network scan list. Clicking a network asks for the password with `prompt()` if it is encrypted, then connects.

### 1.8 Fan & PID modal `#fanPIDModal` (3825-3914; JS 2900-3113)
Every style in this modal is inline. It is a different visual design from the other modals (gradient header, ×-button), described in section 4.

### 1.9 Ad-hoc dynamic overlays
- `confirmAction()` (1192): a custom confirm dialog (z-index 3000) built with inline `cssText`.
- `showNotification()` (1155): toast system. Toasts auto-dismiss after 5 s, except those with a spinner, which the caller must remove.
- `showDiscoveryModal()` (2506) and `showUDPDevices()` (2811) build "modals" out of `.notification` divs. Both are **dead code** (section 7).

---

## 2. Backend API surface used by settings.html (complete)

### 2.1 HTTP calls

| # | Method + URL | Called from (line) | Request payload | Response fields used | Notes |
|---|---|---|---|---|---|
| 1 | `GET /api/settings` | DOMContentLoaded 3485 **and** 3548 (duplicate), `saveSensorConfig` 1784 | — | whole settings object: `decimalPlaces, dataRetentionHours, velocityUnit, temperatureUnit, systemName, darkMode, developerMode` (and `sensors`, round-tripped) | uses `x \|\| default`, so 0 values are lost |
| 2 | `POST /api/settings` | `saveSettings` 1275 | `{darkMode, developerMode, decimalPlaces:int, dataRetentionHours:int, velocityUnit, temperatureUnit, systemName}` | `status ('success'\|else), message` | backend does `current_settings.update(new)` (merge) |
| 3 | `POST /api/settings` | `saveSensorConfig` 1787 | **entire** settings object with `sensors: [...]` replaced | `status, message` | page reloads after 1 s; backend diffs sensor IDs and cleans up removed hardware instances, and blacklists removed UDP sensor IDs |
| 4 | `POST /api/settings/reset` | `resetSettings` 1298 | none | `status, message, settings{...}` | UI repopulates fields from `settings`; the backend also wipes **sensors and PID** (DEFAULT_SETTINGS has `sensors: []`) |
| 5 | `GET /api/sensor-types` | toggle handler 1250, `openSensorConfig` 1341 | — | map `typeKey → {name, category?, description?, fields[], available}` | `available` depends on server-side `developerMode` and library presence |
| 6 | `GET /api/sensors` | `openSensorConfig` 1345, `loadAirspeedSensors` 2934 | — | array of sensor objects | backend returns DEFAULT_SENSORS (mock velocity/lift/drag…) if none are configured |
| 7 | `GET /api/sensor-status/<sensor_id>` | `openSensorConfig` 1354 (only for `category==='hardware'`) | — | `status ('connected'\|'disconnected'\|'unknown'), last_value` | fired sequentially, one await per sensor |
| 8 | `GET /api/gpio/available-pins?sensor_type=&current_sensor_id=&pin_field=` | `generateHardwareField` 1852 | query string | `pins[{gpio, label, available, occupied, shareable, occupied_by}], note` | — |
| 9 | `POST /api/test-sensor` | `testHardwareConnection` 1998 | `{sensor_type, sensor_id, config:{...field values}}` | `status ('success'\|'warning'\|other), message` | "warning" is treated as "library only, no hardware" |
| 10 | `POST /api/logs/clear` | `clearLogs` 2034 | none | `status, message` | backend runs `DELETE FROM sensor_data` (SQLite) |
| 11 | `GET /api/wifi/status` | `loadWiFiStatus` 2062 | — | `no_adapter, message, connected, ssid, signal_percent, signal_level` | — |
| 12 | `GET /api/wifi/scan` | `scanWiFi` 2106 | — | `error?` or `networks[{ssid, signal_percent, encrypted, is_current, security}]` | no `status` field |
| 13 | `POST /api/wifi/connect` | `connectToNetwork` 2161 | `{ssid, password}` | `status, message` | password comes from `prompt()` |
| 14 | `GET /api/internet/check` | `checkInternet` 2187 | — | `connected (bool), message` | no `status` field |
| 15 | `POST /api/sensor/<id>/calibration/tare` | `captureTare` 2377 | `{num_samples: 50}` | `status, tare_offsets[3], message` / `error` | — |
| 16 | `POST /api/sensor/<id>/calibration/capture` | `captureCalibrationPoint` 2414 | `{applied_force: N, tare_offsets: [3], num_samples: 50}` | `status, calibration_factor, raw_result, message` / `error` | backend: factor = applied_force / raw_result |
| 17 | `POST /api/sensor/<id>/calibration/save` | `saveCalibration` 2449 | `{tare_offsets, calibration_factor}` | `status, message` / `error` | page reloads |
| 18 | `GET /api/udp/discover` | `scanNetworkSensors` 2481 (dead), `manageESP32` 2670, `scanForDevices` 3132 | — | `status, devices[{device_id, sensor_id, ip, mac, sensor_type, firmware, multi_value, sensor_keys[], last_seen (s ago), is_stale (>10 s)}], count` | — |
| 19 | `POST /api/udp/configure-device` | `addNetworkDevice` 2577 (dead), `sendESP32Command('configure')` 2745 | `{device_ip, target_port, sensor_rate, sensor_id\|null}` | `status, message` / `error`, `device_error`, `details` | backend works out the Pi IP (UDP connect to 8.8.8.8) and POSTs `/config` to the ESP32 |
| 20 | `POST /api/udp/start-device` | `addNetworkDevice` 2597 (dead), `sendESP32Command('start')` | `{device_ip}` | `status, message/error` | maps to ESP32 `POST /start` |
| 21 | `POST /api/udp/stop-device` | `sendESP32Command('stop')` | `{device_ip}` | `status, message/error` | maps to ESP32 `POST /stop` |
| 22 | `POST /api/udp/device-status` | `sendESP32Command('status')` | `{device_ip}` | `status, sensor_id, firmware, sending_data, sensor_rate` | maps to ESP32 `GET /status` |
| 23 | `POST /api/sensors` | `addNetworkDevice` 2625 (**dead**) | `{id, name, type:'udp_network', enabled, config:{udp_port, sensor_id, timeout:5}}` | `status, error` | **this route does not exist** (only `GET /api/sensors`) |
| 24 | `GET /api/udp/devices` | `showUDPDevices` 2815 (**dead**) | — | expects `status`, `devices[{sensor_id, value, port, source_ip, last_seen, is_stale}]`, `active_ports[]` | backend returns no `status` key, so the UI would always show an error |
| 25 | `GET /esp32-code` (navigation, not fetch) | `downloadESP32Code` 2896 | — | file download of `esp32_sensor_template.ino` | — |
| 26 | `GET /api/pid/settings` | `openFanPIDSettings` 2907 | — | `kp, ki, kd, min_fan_speed, airspeed_sensor_id` | — |
| 27 | `POST /api/pid/settings` | `saveFanPIDSettings` 2999 | `{kp, ki, kd, min_fan_speed, airspeed_sensor_id}` | `status`, `error` | backend returns `message` on error, but the UI reads `error` |
| 28 | `POST /api/pid/autotune` | `startAutoTune` 3045 | `{sensor_id, setpoint}` | `status==='started'`, `error` | — |
| 29 | `GET /api/pid/status` | `checkAutoTuneStatus` 3074 (2 s poll) | — | `auto_tuning, auto_tune_cycles, kp, ki, kd` | — |
| 30 | `POST /api/udp/setup-device` | `wizardFinish` 3308 | `{device_ip, device_id, sensor_keys[], sensor_configs[{key, name, color, visible}], port:int, rate:int}` | `status, sensors[] (length used), error` | backend also emits `sensor_added` |
| 31 | `POST /api/update` | `updateSystem` 3354 | none (Content-Type json, no body) | `status ('success'\|'info'\|other), message` | `info` = already up to date (git fetch + rev-list) |
| 32 | `GET /api/version` | update poll 3385 (1 s, 2 s abort, up to 45 tries) | — | only `response.ok` | used purely as a liveness probe; the version is never displayed |
| 33 | `POST /api/refresh-sensor-libraries` | after the update completes, 3401 | none | ignored | — |

**Backend routes in this domain that the settings UI never calls:** `/api/pid/autotune/stop` (only `main.js` calls it), `GET /api/sensor/<id>/calibration`, `POST /api/sensor/<id>/calibration/start`, `DELETE /api/sensor/<id>/calibration`, `/api/historical-data`, `/api/export/*`, `/api/fan/*`, `/api/pid/start|stop|setpoint`, `/api/sequence/*`, `/api/data`.

### 2.2 Socket.IO

| Direction | Event | Line | Payload | Handling |
|---|---|---|---|---|
| listen | `connect` | 3509 | — | console.log |
| listen | `disconnect` | 3513 | — | console.log |
| listen | `settings_updated` | 3518 **and** 3541 (duplicate) | full settings object | console.log only; the UI is never refreshed ("Optionally reload the page or update UI") |
| listen | `update_progress` | 3524 | `{step: string, type: 'info'\|'success'\|'warning'\|'error'}` | appends a line to `#progressLog` inside the update toast |
| emit | none | — | — | the page never emits anything |

The backend also emits `sensor_added`, `pid_update`, `data_update`, `export_progress`, `fan_emergency_stop` and the `sequence_*` events. The settings page ignores all of them. For example, it does not react to `sensor_added` after the wizard finishes; it reloads instead.

### 2.3 Response-convention inconsistency (important for the rewrite)
The page has to cope with at least five response styles:
- `{status:'success'|'error', message}` (settings, logs, wifi/connect)
- `{status, error}` (udp/*, pid/autotune)
- `{error}` with no `status` (calibration errors, setup-device errors)
- no envelope at all (`wifi/scan`, `udp/devices`, `internet/check` → `connected`)
- special status values `'started'` (autotune), `'info'` (update) and `'warning'` (test-sensor)

The UI reads `.error` in some places and `.message` in others, and messages get lost as a result. Example: a PID save error comes back as `message`, but the UI reads `result.error`.

---

## 3. Sensor configuration model as seen from the UI

### 3.1 Sensor object (persisted in `settings.sensors[]`)
```
{ id, name, type, unit, color, enabled, showOnDashboard,
  config: { ...type-specific fields..., calibration?: {is_calibrated, ...} },
  // transient fields the UI adds, which saveSensorConfig then PERSISTS:
  status, last_value }
```
`id` doubles as the formula variable name and the dashboard key. Order in the array is the display order (reordered with the ↑/↓ buttons).

### 3.2 Sensor type categories (from `/api/sensor-types`, rendered by `renderSensorConfigFields`)
1. **`mock`** (no category, no fields). This is what new sensors default to. The backend marks it unavailable unless developer mode is on.
2. **`calculated`** (no category). One inline text field, `formula`. The UI shows a table of the other sensor IDs and examples (`lift / drag`, `velocity ** 2`, `velocity^2`, `(lift + drag)/2`). Formula validation is described in 1.2.
3. **`force_balance_lift` / `force_balance_drag`** (category `calculated`).
   - Fields: `source_sensor_1..3` (`sensor_select`), `formula` (uses `s1, s2, s3`, which should include lever arms and unit conversions), and `calibration_info` (an info field).
   - The card shows a status of Calibrated / Configured (Not Calibrated) / Not Configured, based on `config.calibration.is_calibrated` and whether all 3 sources are set.
   - Buttons: "Configure Settings" (hardware modal) and "Calibrate Force Balance" / "Re-Calibrate" (disabled until all 3 sources are set).
4. **`udp_network`** (category `network`).
   - Fields: `udp_port` (default 5000, 1024-65535), `sensor_id` (must equal the `id` the ESP32 sends), `timeout` (default 5 s, 1-60), plus 3 info fields describing the packet format: `{"id":..,"value":..}` or `{"id":..,"values":{..}}`. Multi-value packets create IDs `base_id_<key>`.
   - These sensors cannot be created manually; the type is hidden in the select. They come only from the Setup Wizard.
   - The card shows Sensor ID / Port / Timeout and the buttons "Local Config" (hardware modal) and "ESP32 Control".
5. **Hardware (Pi-local GPIO/I2C/SPI)**, category `hardware`. These come from the backend's `SENSOR_TYPES`:
   - **HX711**: `dout_pin` (gpio_select, 5), `pd_sck_pin` (6), `channel` (A-128 / A-64 / B-32), `reference_unit` "Calibration Factor" (1), `offset` "Zero Offset" (0)
   - **ADS1115**: address 0x48-0x4B, channel 0-3, gain, data_rate
   - **BMP280**: address, sea_level_pressure
   - **SDP811**: address 0x25/0x26, averaging, altitude
   - **DHT22**: pin
   - **DS18B20**: address
   - **MCP3008**: cs_pin, channel 0-7, vref
   - **MPU6050**: address, output
   - **XGZP6847A**: address, pressure_range, output, altitude
   - **BME280**: address, output, sea_level_pressure
   - **INA219**: address, output
   - **VL53L0X**: address, mode
   - I2C and SPI types include `info` fields with the shared bus pins (SDA GPIO2 / SCL GPIO3; MISO 9 / MOSI 10 / SCLK 11).
   - The card shows Connected / Disconnected / Not Configured (Not Configured = empty `config`) and one button, "Configure Hardware Settings". The modal includes "Test Connection".
   - Type availability comes from `available` (library installed). Developer mode overrides it.

So the UI knows about three families: Pi-local hardware drivers, UDP network sensors (ESP32) and derived sensors (calculated, force balance). All of them share one flat list and one ID namespace.

### 3.3 ESP32 discovery, configuration and protocol (as seen from this page and its embedded sketch)
- **Discovery**: each ESP32 broadcasts UDP JSON to `255.255.255.255:5555` every 3 s: `{type:"announcement", sensor_id, ip, mac, sensor_type, firmware, multi_value, sensor_keys[]}`. The backend caches these, and `GET /api/udp/discover` exposes them (stale after 10 s).
- **Configuration**: the Pi calls the ESP32's HTTP API on port 80:
  - `GET /status` → `{status, sensor_id, sensor_type, firmware, ip, mac, target_ip, target_port, sensor_rate, sending_data}`
  - `POST /config` with JSON `{target_ip, target_port, sensor_rate, sensor_id?}`. The ESP32 stores it in NVS Preferences namespace `sensor-config`.
  - `POST /start` and `POST /stop` toggle `sending_data` (also persisted).
  - The real firmware (`esp_firmware/.../hx711_main.cpp`, `sdp811_main.cpp`, `sensor_template.cpp`) exposes the same 4 endpoints. **There is no tare or calibration command on the ESP32**; the UI never sends one.
- **Data**: UDP to `target_ip:target_port` (default 5000), with payload `{id, value}` or `{id, values:{lift, drag, temp}}`.
- **Wizard flow**: discover, pick a device, choose a name/color/visibility per key plus port and rate, then `POST /api/udp/setup-device`. The backend configures the ESP32, starts it and creates the sensors.
- **ESP32 Control flow** (`manageESP32`, 2649):
  - The IP is **not stored** in the sensor config. It is rediscovered on every open by matching `sensor.config.sensor_id`, then falling back to a heuristic "base ID" `split('_').slice(0,3).join('_')` (2662). That heuristic assumes IDs shaped like `esp32_sensor_063C_<key>`.
  - If no IP is found, the IP field gets placeholder text, and commands are blocked by an IPv4 regex check (2725).

### 3.4 Calibration flows
- **Force-balance calibration wizard** (the only guided calibration):
  1. **Tare**: live readings are shown (but see below). "Capture Tare" sends `POST .../calibration/tare {num_samples:50}` and gets back 3 offsets (LC1-LC3). The text says "50 samples (~2.5 seconds)".
  2. **Known force**: the user enters the applied force in N (step 0.01, min 0.01; JS requires > 0). `POST .../capture {applied_force, tare_offsets, num_samples:50}` returns `raw_result` and `calibration_factor`. This is **single-point linear** calibration: factor = F / formula(tared s1..s3).
  3. **Review**: shows the offsets, force, raw result and factor. "Save Calibration" → `POST .../save {tare_offsets, calibration_factor}`, then the page reloads.
  - The **live readings are a placeholder**. `startLiveReadings()` (2332) runs every 200 ms but only writes "Reading..." text. The comment says: "In real implementation, you'd fetch actual sensor values / For now, show placeholder" (2344-2345). Unfinished.
- **HX711 on the Pi**: no guided flow. The user types `reference_unit` (Calibration Factor) and `offset` (Zero Offset) by hand.
- **SDP811 / airspeed**: no zero-offset flow in the UI, only address, averaging and altitude.
- **Calibration state is not shown in the hardware modal.** The `calibration_info` info field always shows the static backend text "Not calibrated - use Calibrate button…", even after calibration. Only the sensor card badge reflects the real state.

---

## 4. Fan / PWM / PID / auto-tune / sequence settings

The Fan & PID modal is the only place for these settings.

| Field | id | Default (UI fallback) | Validation (JS) | Payload key |
|---|---|---|---|---|
| Kp | `pidKp` | 5.0, step 0.1 | number, ≥ 0 | `kp` |
| Ki | `pidKi` | 0.5, step 0.01 | ≥ 0 | `ki` |
| Kd | `pidKd` | 0.1, step 0.01 | ≥ 0 | `kd` |
| Minimum Fan Speed (%) | `pidMinSpeed` | 15, 0-100 | 0-100 | `min_fan_speed` |
| Control Sensor ID | `pidSensorId` | — | required | `airspeed_sensor_id` |
| Auto-tune Target Setpoint (m/s) | `autoTuneSetpoint` | 10, step 0.5, min 1, max 30 | > 0 | `setpoint`, sent to `/api/pid/autotune` (not persisted) |

- **Airspeed sensor selection is a name heuristic.** `loadAirspeedSensors` (2930) keeps only sensors whose id or name contains "velocity" or "airspeed". A correctly configured sensor named, say, "pitot" cannot be selected.
- **Auto-tune** ("relay method"):
  - Start calls `POST /api/pid/autotune`. Then `/api/pid/status` is polled every 2 s and shows `auto_tune_cycles`.
  - When `auto_tuning` turns false and kp, ki and kd are all truthy, the results go into the inputs (`toFixed(2/3/3)`). The user still has to press Save.
  - The info text promises "3 different speeds with 5+ cycles each… 3-5 minutes".
  - The settings page has **no Stop Auto-Tune button**.
- Not exposed here: max fan speed or output limit, PWM frequency or pin, PID sample time, anti-windup or derivative filter, setpoint ramping, emergency-stop thresholds, and **sequences** (sequences are implemented in `app.py` `/api/sequence/*` and presumably in the dashboard UI, but have no settings here).
- `updateInterval` (500 ms) is fixed server-side and not shown.

---

## 5. Data logging / export / database UI
- **Data Retention Period** (`dataRetentionHours`, 1-720 h, default 24): how long SQLite keeps `sensor_data`. It sits under "Display Settings", which is the wrong section.
- **Clear Logs** (Danger Zone) → `POST /api/logs/clear` (`DELETE FROM sensor_data`).
- Nothing else. There is no export, no USB-drive selection, no logging rate, no log file list and no DB size or stats on this page. The backend has `/api/export/usb-drives`, `/api/export/data` (with `export_progress` socket events) and commented-out `/api/logs*` routes (app.py ~4757-4835). Those are dashboard or abandoned features.

---

## 6. System-level features
- **System Update** (`updateSystem`, 3344):
  1. Confirm, then `POST /api/update`. The backend runs `git fetch origin main` and `rev-list` to check for new commits, then runs `install.sh` in "auto-update mode", streaming output via `update_progress`.
  2. The UI shows a spinner toast with a live log. It polls `/api/version` every 1 s; once it has seen the server down and then up again, it calls `/api/refresh-sensor-libraries` and reloads. It gives up after 45 polls and reloads anyway.
  3. `status: 'info'` means "Already Up to Date".
  - A client-side `updateInProgress` flag blocks double clicks.
  - Caveats: if the server restarts faster than the 1 s poll, `serverWasDown` is never set and the page waits the full 45 s. `location.reload(true)` uses a non-standard argument.
- **WiFi management**: status, scan, connect (password via `prompt()`), and an Internet check. There is no forget-network, no hidden-SSID entry, no AP/hotspot mode and no IP/hostname display.
- **Reset to Defaults**: resets *everything*, including the sensor list (the backend sets `sensors: []`, so the next `GET /api/sensors` re-creates the mock defaults), PID gains, the airspeed sensor and calibrations. The confirmation text does not warn about this.
- **ESP32 code**: download (`/esp32-code` → `esp32_sensor_template.ino`) and an embedded copy-paste textarea. These are **two different versions** (section 7).
- **Not present**: restart service, reboot or shutdown Pi, uninstall, version/commit display (although `/api/version` exists), log viewer, backup/restore or import/export of the settings JSON, time/NTP, hostname, user auth.

---

## 7. Code quality, bugs and inconsistencies (with line numbers)

### 7.1 Real bugs
1. **Notifications hidden behind modals (z-index).** `#notificationContainer` is z-index 2100 (183). The hardware and WiFi modals are 3000 (525), and the Fan/PID modal is 10000 (3825). Every toast raised while those modals are open (Test Connection progress and result, WiFi "Connecting", PID validation errors, auto-tune messages) renders *under* the 70 % black overlay.
2. **WiFi "no adapter" branch wipes the wrong modal.** `document.querySelector('.sensor-modal-body')` (2074) returns the *first* `.sensor-modal-body` in the DOM, which belongs to `#sensorModal` (3586), not the WiFi modal (3702). On a Pi without WiFi, this destroys the sensor list container and the "Add New Sensor" button until reload.
3. **The embedded ESP32 sketch in the textarea does not compile.**
   - `\\"` escapes (920-1054) are copied verbatim from a textarea. They look like they came from a JS string, and C++ sees a backslash followed by the end of the string.
   - `"\\nWiFi connected!"` (868).
   - Line 1069 `: random temperature between 18-25°C` is missing the `//`.
   - Line 1097 is missing a `;`, followed by unreachable code (1098-1104).
   - The instructions say sensorID/sensorType are on "lines 15-16" (1117); they are actually on lines 20-21 of the snippet.
   - The instructions tell the user to click a **"Scan & Add Network Sensor" button that no longer exists** (1120; removed in commit 3e46169).
   - It is also a stale, divergent copy of `esp32_sensor_template.ino` (582 lines, with HX711 support), which is what "Download Code" serves.
4. **The Developer Mode toggle refresh is ineffective** (1247-1258). It re-fetches `/api/sensor-types`, but availability depends on the *server-side* `developerMode`, which has not been saved yet. The handler also only runs if `#sensorModal` is visible, and the full-screen modal covers the toggle, so in practice it never runs.
5. **`saveHardwareConfig` (1941-1974) always shows the success toast**, even when `saveSensorConfig()` (called un-awaited) fails validation, for example because of an unrelated bad formula on another sensor. On success it closes the modal and reloads the page, so the toast's advice to 'Click "Test Connection" to verify' cannot be followed.
6. **Transient UI state is persisted.** `sensor.status` and `sensor.last_value` (1356-1358, 1965, 2013-2026) are written into the sensor objects, and `saveSensorConfig` POSTs them into the settings file.
7. **UDP sensors always show "No Data Received" in the sensor modal.** `openSensorConfig` fetches `/api/sensor-status` only for `category==='hardware'` (1352), but the UDP badge depends on `sensor.status` (1530).
8. **Falsy-zero bugs.** These `||` defaults replace legitimate 0 values:
   - `settings.decimalPlaces || 2` (3488, 3558), so 0 decimals cannot be shown, and re-saving turns 0 into 2 (`main.js` 175 and 222 have the same bug).
   - `config.kp || 5.0` and the same for ki and kd (2910-2913), so Ki=0 or Kd=0 shows the default.
   - Auto-tune success check `status.kp && status.ki && status.kd` (3086) reports a valid tune with Ki=0 or Kd=0 as "failed".
   - `sensor.config?.[field.name] || ''` (1610) and `config[field.name] || field.default || ''` (1841), so a saved value of 0 (for example HX711 offset=0) is replaced by the default.
9. **Formula validation contradicts itself.** It whitelists `min, max, pow` (1724), but the character whitelist (1735) forbids commas, so those functions cannot be used. `lift * -1` is rejected as "consecutive operators" (1761-1766). The validator is also a pile of regexes rather than a parser.
10. **`downloadESP32Code` arguments are swapped** (2897): `showNotification('success', 'ESP32 code template downloaded')` makes the title "success".
11. **The calibration live-readings interval leaks.** `closeCalibrationModal` (2231) does not call `stopLiveReadings()`. It also resets `calibrationState` without the `raw_result` and `applied_force` keys.
12. **The auto-tune poll keeps running after the modal closes.** `closeFanPIDSettings` (2923) does not clear `autoTuneInterval`. Closing the modal or leaving the page does not stop the backend auto-tune either; there is no stop button. `window.pidAutoTuning` (3042) is meaningless on this page, because `main.js` checks its own window, not this one.
13. **`sendESP32Command` catch block** (2804) removes `document.querySelector('.notification')`, which is the *first* toast on screen and not necessarily the spinner toast (that `const` is out of scope in the catch). A `const` is also declared inside a `case` without a block (2742).
14. **Changing a sensor's type does not clear `config`** (1406). Stale config keys carry over, and hardware sensors then show "Disconnected" instead of "Not Configured" (1461).
15. **The force-balance badge colours are swapped.** "Configured (Not Calibrated)" gets the red `disconnected` pill with a yellow dot, and "Not Configured" gets the yellow `unconfigured` pill with a red dot (1492-1494).
16. **ESP32 Control "Configure" on a multi-value sub-sensor** (for example `X_lift`) can rename the *device* (`sensor_id: newId`, 2750). That breaks all sibling sensors (`X_drag`, `X_temp`), whose IDs in the settings are not updated. The rate field defaults to 1000 and is not read from the device, so pressing Configure silently resets the rate.
17. **The `help` text from the backend is never shown.** `generateHardwareField` renders only `field.description` (1845), but most backend fields (udp_port, sensor_id, source sensors, formula) use `help`. `required: true` is also ignored.
18. **Undefined CSS variables.** `--danger` (7 uses), `--success`, `--error-color`, `--card-bg` (7), `--bg-color` (3), `--bg-secondary` (9), `--bg-primary`, `--input-bg` and `--warning-color` are not defined in `style.css`, which defines only primary, secondary, accent, success, background, card-background, text-*, border and shadow. Error texts lose their red colour, and the yellow instruction box (1112) has no background.
19. **Dark Mode does nothing.** It is saved, but no CSS or JS (`style.css`, `main.js`, `index.html`) implements it. Several surfaces are hard-coded white (`.hardware-config-content` 529, `.notification` 194, confirm dialog 1209, PID inputs `background: white; color: #333`).
20. **Duplicate IDs and handlers.**
    - `id="notificationContainer"` appears at 626 and 3918.
    - Two DOMContentLoaded loaders (3483 and 3546) fetch `/api/settings` twice; the second omits `dataRetentionHours`.
    - Two `settings_updated` listeners (3518 and 3541).
    - `.spinner` and `@keyframes spin` are defined twice with conflicting styles (261-275 vs 287-300); the second wins (a white spinner on a white toast is nearly invisible).
21. **`resetSettings`** clears sensors, PID and calibration with only the warning "reset all settings" (1297). The backend does a shallow `DEFAULT_SETTINGS.copy()`, so the `sensors` list object is shared with the defaults.
22. **Injection / XSS.** The page interpolates untrusted strings into `innerHTML` and inline `onclick` everywhere:
    - Sensor names and IDs (1398-1402, 1590), as `value="${...}"`, so a name containing `"` breaks the input.
    - WiFi SSIDs in `onclick="connectToNetwork('…')"` (2123). An SSID with `'` breaks it, and a crafted nearby SSID could inject script.
    - ESP32 announcement fields (`sensor_id`, `sensor_type`, `firmware`, `mac`) in the wizard and dead modals (2522-2532, 3172-3179). Any device on the LAN can broadcast these.
    - The wizard key goes unescaped into a querySelector (3287).
    - `showNotification` puts `message` into `innerHTML`.
23. The **Update poll** can miss a fast restart (see section 6) and always waits up to 45 s.

### 7.2 Dead or abandoned code
- `scanNetworkSensors` (2477), `showDiscoveryModal` (2506), `addNetworkDevice` (2562) and `showUDPDevices` (2811), about 400 lines. Their buttons were removed in commit `3e46169` ("Remove unused network sensor configuration buttons"), but the functions remain. They are broken anyway:
  - `addNetworkDevice` POSTs to a non-existent `POST /api/sensors` and calls an undefined `loadSensors()` (2637).
  - `showUDPDevices` expects a `status` field that `/api/udp/devices` does not return.
  - Both "modals" use `className='notification'`, which has `opacity:0` until `.show` is added, so they would be invisible.
- `esp32ControlTitle` id (3781) and `.wizard-step` class (3617) are unused.
- The `settings_updated` handlers are no-ops.
- The `udp_network` type's info field tells users to "Visit /api/udp/devices", which is a remnant of the removed view.
- Section comments are misplaced. `// ==== SETUP WIZARD ====` (2892) is followed by `downloadESP32Code` and then the whole Fan & PID block, and the wizard functions themselves come later (3115).

### 7.3 Structure and style
- One 3.9k-line file holding CSS, HTML, 2.35k lines of global-scope JS and a C++ sketch. There are no modules, no component reuse with `main.js` (the dashboard re-implements notifications and similar pieces), and 58 global functions plus globals `sensors`, `sensorTypes`, `calibrationState` and `wizardSelectedDevice`. `loadAirspeedSensors` shadows the global `sensors` with a local one (2935).
- 292 inline `style=""` attributes. The same select/input style string is copy-pasted about 20 times (e.g. 1855, 1897, 1913, 1924, 1926, 3641, 3646, 3788-3800, 3844-3896). The SVG gear icon is pasted 3 times (1476, 1506, 1556) and the close-× SVG 6 times.
- There are **three modal systems**: `.sensor-modal` (z 2000), `.hardware-config-modal` (z 3000), and the fully inline Fan/PID modal (z 10000). There are also ad-hoc overlays (confirm 3000, discovery 10000), each with different header and close-button styling. The ESP32 Control header re-specifies `.sensor-modal-header` inline (3770).
- `save-btn` is reused for non-save actions (Configure Sensors, Download Code, PID Settings, Check for Updates, Get Status, Start) with inline overrides. The PID button uses `--accent-color` (red, the danger colour).
- **Mixed save models**:
  - Global settings save only on "Save All Settings".
  - Sensors save on "Save Sensors", which round-trips the *whole* settings object fetched fresh. That clobbers server state with stale values if something else changed in between.
  - Hardware config auto-saves and reloads.
  - PID saves on its own endpoint.
  - The wizard and calibration save server-side and then reload.
  - Leaving via "Back to Dashboard" gives no unsaved-changes warning.
- Re-rendering the whole sensor list on each ID or type change loses focus and scroll. The ID `onchange` renders twice (1398 + 1644).
- `openSensorConfig` makes N sequential `/api/sensor-status` requests.
- The UI uses blocking `prompt()` for the WiFi password (2155) and, in the dead code, for port, rate and ID (2564-2570). This is poor on a touchscreen kiosk.
- Toggle switches are clickable `div`s with no keyboard or ARIA support, and labels are not associated with inputs.
- Naming is inconsistent:
  - Settings keys are camelCase (`decimalPlaces`, `showOnDashboard`), but PID keys are snake_case (`min_fan_speed`, `airspeed_sensor_id`, persisted as `pid_kp`), and so are config keys.
  - URLs mix `/api/sensor/<id>/calibration/...`, `/api/sensor-status/<id>`, `/api/sensors`, `/api/test-sensor`, `/api/refresh-sensor-libraries` and `/api/udp/device-status` (which is a POST for a read).
  - "sensor_id" means several things: the dashboard sensor id, the UDP packet id in `config.sensor_id`, and the ESP32 device id.
  - The wizard says "Display Name", "Chart Color" and "Show on Dashboard"; the sensor list says "Sensor Name", "Graph Color", "Show on Dashboard"; the backend uses `visible` (wizard) vs `showOnDashboard`.
- About 20 `console.log` debug lines remain (for example in `manageESP32`, 2650-2701, and `wizardFinish`, 3300).
- `copyESP32Code` uses the deprecated `document.execCommand('copy')` first.
- Unit handling: the auto-tune setpoint is always m/s (3865), regardless of the `velocityUnit` setting. The applied force is always N.
- Text: the Measurement Settings description says "m/s or km/h" but mph is also offered (689).

---

## 8. Hints of intended but unfinished features
- **Live readings during calibration** are an explicit placeholder (2344-2345, "In real implementation, you'd fetch actual sensor values").
- **Calibration lifecycle**: the backend has `GET /calibration`, `/calibration/start` and `DELETE /calibration`, with no UI. There is no "clear calibration", no multi-point calibration, and no per-load-cell calibration (only one factor on the combined formula).
- The **`settings_updated` live sync** handler says "Optionally reload the page or update UI".
- **Dark mode**: a toggle with no implementation.
- **System Name**: stored but never displayed.
- **`/api/version`** exists but is only used as a ping. Showing the current version/commit was probably intended.
- **Auto-tune stop**: the endpoint exists and `main.js` uses it, but this page does not.
- **Manual "Scan & Add Network Sensor" / "View Current Data"**: removed from the UI, but the code and instructions remain, so the cleanup is half done.
- **ESP32 remote management** is thin: no persisted device IP, no firmware/OTA, no remote tare, and no reading of the current rate.
- **Developer mode** promises "mock sensors… even without GPIO", but the live-refresh path is broken (bug 4).
- **The `HX711` `sensor_select` filter** (`field.sensor_type`, 1892) is supported in the UI, but the backend force-balance fields no longer set it ("Any sensor type").
- **Fan/PWM settings** stop at Minimum Fan Speed. There are no max limit, ramp, PWM config, or sequence editor, and the modal is titled "Fan & PID Control Settings" with a "Fan Control Limits" section containing one field.
- **Export / USB / data management** is absent from settings, although the backend supports it.
- The **airspeed sensor** picker relies on naming conventions instead of a sensor "role/quantity" attribute, which is a missing concept in the sensor model.
