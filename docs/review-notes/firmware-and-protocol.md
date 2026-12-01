# Wind tunnel controller: ESP32 firmware and device protocol review

Scope: `esp_firmware/Windtunnel_load_cells/` (PlatformIO project), the root `esp32_sensor_template.ino`, `udp_monitor.py`, `install_sensor_libraries.sh`, the receiving and commanding side in `app.py` (plus the parts of `templates/settings.html` and `templates/index.html` that drive it), and `cad/`. The review was read-only; no repo files were changed.

All paths below are relative to the repository root. Line numbers refer to the current HEAD (`9a6bbc4`, "Added ESP32 code for load cells, sensirion pressure sensor and a template for fut…", 2026-01-28).

---

## 0. TL;DR (most important findings)

1. **Stale or missing ESP data reads as `0.0`, not as "no data"** (`app.py:1940-1948`). The PID loop skips only `None` (`app.py:1026-1032`). So if the pressure ESP goes quiet for more than 5 s, the PID sees airspeed 0 and drives the fan toward its maximum output. This is the most important safety bug at the protocol boundary.
2. **When a sensor is missing, both firmwares send fake sine-wave data with no flag.** The SDP811 board sends 0–100 Pa (`sdp811_main.cpp:538-542`), which becomes 0–13 m/s on the Pi. The PID will happily chase this fake signal.
3. **The ESP does not compute airspeed.** It sends differential pressure (Pa), the sensor temperature (°C), and a meaningless `flow = pressure*0.1` (`sdp811_main.cpp:566-574`). Airspeed has to be a user-defined "calculated" sensor on the Pi. The UI suggests `sqrt(max(0, dp*2/1.225))` with constant density (`templates/index.html:503`). There is no temperature or density compensation in that path.
4. **The HX711 board sends raw ADC counts**, because the calibration factors are hard-coded to 1.0 and are not configurable (`hx711_main.cpp:68-70`). The tare runs only once, at boot. There is no tare or calibrate command over the network. The third load cell is named `temp`, and the Pi labels it °C (`app.py:4224-4227`).
5. **The HX711 reads block, and can block forever.** Each packet costs 3 load cells × `get_units(10)`. At the HX711's default 10 SPS that is about 3 s per packet (≈0.33 Hz), far below the configured rate. If a cell is unplugged mid-run, `HX711::read()` waits forever in `wait_ready()` (bogde 0.7.5).
6. **Both firmwares default to `sensor_id = "esp32_sensor_1"` and both send a `temp` key.** Two freshly flashed boards therefore collide on `esp32_sensor_1_temp` on the Pi.
7. **The root `esp32_sensor_template.ino` does not compile.** It looks like a botched merge, yet `/esp32-code` serves it as the downloadable template (`app.py:2487-2497`). A third, older and also broken copy is embedded in `templates/settings.html:805-1105`.
8. **Real WiFi credentials are hard-coded and committed** in `hx711_main.cpp:23-24` and `sdp811_main.cpp:22-23` (values intentionally not reproduced here). The HTTP config API on the ESP has no authentication, and the UDP data has no authentication or integrity check.
9. **How the Pi picks its own IP for the ESP is fragile.** It uses the "connect to 8.8.8.8" trick, with fallbacks to `'0.0.0.0'` (`app.py:4019`) or `gethostbyname(hostname)`, which is often `127.0.1.1` on Raspberry Pi OS (`app.py:1851`). On a Pi with two interfaces, or with no default route, the ESP gets told to send data to an address it cannot reach.
10. **UDP data listeners start only after the first browser connects over Socket.IO** (`app.py:4851`, then `background_data_updater`, then `generate_mock_data`, then `init_udp_sensor`). After a reboot, nothing is received until someone opens the UI.

---

## 1. Firmware inventory and build system

### 1.1 PlatformIO project `esp_firmware/Windtunnel_load_cells/`

| File | Purpose |
|---|---|
| `platformio.ini` | Two environments: `loadcells` and `sdp811` |
| `src/hx711_main.cpp` (549 lines) | Force balance: 3× HX711 |
| `src/sdp811_main.cpp` (574 lines) | Airspeed: Sensirion SDP811 differential pressure sensor |
| `src/sensor_template.cpp` (465 lines) | Generic template for future sensors. **No env builds it.** |
| `lib/arduino-i2c-sdp-master/` | Vendored Sensirion SDP library |
| `test/README`, `include/README`, `lib/README` | PlatformIO boilerplate only |
| `.vscode/extensions.json`, `.gitignore` | Boilerplate |

**How a single `main` is selected.** Every `.cpp` in `src/` defines its own `setup()`/`loop()`, so each env excludes the others with `build_src_filter`:

- `[env:loadcells]` (`platformio.ini:14-24`): `+<*> -<sdp811_main.cpp> -<simple_example.cpp> -<sensor_template.cpp>`
- `[env:sdp811]` (`platformio.ini:29-40`): `+<*> -<hx711_main.cpp> -<simple_example.cpp> -<sensor_template.cpp>`

You build with `pio run -e loadcells` or `pio run -e sdp811`. Notes on this setup:

- `simple_example.cpp` does not exist; the exclusion is a leftover.
- `sensor_template.cpp` is excluded from both envs and no env builds it, so it is never compiled and could rot unnoticed.
- The approach is fragile: adding any new `.cpp` to `src/` silently breaks both envs (duplicate `setup`/`loop`) until every filter is edited.
- The project folder is called `Windtunnel_load_cells` but also holds the SDP firmware.

**Dependencies.**

- `platform = espressif32` is unpinned, so the Arduino-ESP32 core version floats. Builds are not reproducible, and the behaviour of things like `setHostname` and `macAddress` before WiFi init changes between core 1.x, 2.x and 3.x.
- `board = esp32dev` (WROOM-32 class).
- `loadcells`: `bogde/HX711@^0.7.5`, `me-no-dev/AsyncTCP@^1.1.1`, `https://github.com/me-no-dev/ESPAsyncWebServer.git` (unpinned git HEAD of an archived, unmaintained repo).
- `sdp811`: `Wire`, `sensirion/Sensirion Core@^0.7.0`, AsyncTCP, ESPAsyncWebServer (same caveat). The SDP driver itself comes from `lib/` through the Library Dependency Finder (LDF); it is not in `lib_deps`.
- Common settings: `monitor_speed = 115200`, `upload_speed = 921600`.

**Vendored library `lib/arduino-i2c-sdp-master`.**

- This is Sensirion's `arduino-i2c-sdp`, `library.properties` version `0.1.0` (initial release 2021-09-03, per `CHANGELOG.md`). It depends on "Sensirion Core".
- I compared it with upstream GitHub:
  - `src/SensirionI2CSdp.cpp` is byte-identical to both tag `0.1.0` and `master`.
  - `src/SensirionI2CSdp.h` is byte-identical to upstream `master`. It differs from tag `0.1.0` only by one doc-comment line (`@param i2cBus …` instead of `@param serial …`).
  - **Conclusion:** the library is an unmodified copy of upstream `master` (hence the `-master` folder name). It could be replaced by a pinned `lib_deps` entry (`sensirion/Sensirion I2C SDP`).
- Relevant library behaviour:
  - `readMeasurement()` divides raw pressure by the scale factor that the sensor reports in the third word (60 Pa⁻¹ for the SDP8x1-500Pa), and temperature by 200.
  - `readMeasurementRaw()` contains a `delay(1)`, so every read costs at least 1 ms.
  - The start-continuous commands contain `delay(10)`.

### 1.2 Older templates outside PlatformIO

- **`esp32_sensor_template.ino`** (repo root, 582 lines, last changed in `0edfda4`, 2026-01-19). Served by `GET /esp32-code` (`app.py:2487-2497`) when you click "Download Code" (`templates/settings.html:755`, `2895-2898`). Section 3 covers why it is broken.
- **Third copy:** `templates/settings.html:804-1105`, a `<textarea id="esp32Code">` with a "Copy Code" button (`settings.html:1107`, `3464`). This is the oldest variant: no validation, no mDNS, `preferences.begin(...,false)`, unconditional `beginPacket`. It also has syntax errors: a stray line `: random temperature between 18-25°C` at `settings.html:1069`, and a missing `;` at `settings.html:1097`, followed by unreachable code.

---

## 2. Firmware details

### 2.1 `hx711_main.cpp`: force balance (env `loadcells`)

**Hardware and pins** (`hx711_main.cpp:55-61`). Three HX711 boards, each on its own DOUT/SCK pair:

| Channel (key) | DOUT | SCK | Comment |
|---|---|---|---|
| `lift` | GPIO16 | GPIO4 | GPIO16/17 are not usable on WROVER modules (PSRAM); OK on `esp32dev`/WROOM |
| `drag` | GPIO17 | GPIO5 | GPIO5 is a strapping pin. Harmless as SCK (HX711 powers down if SCK stays high >60 µs), but avoid it in a redesign |
| `temp` | GPIO18 | GPIO19 | **This is a third load cell, not a temperature sensor**, despite the variable names `scaleTemp`/`LOADCELL_TEMP_*` and the comment "If using a third load cell" |

- Library: bogde HX711 ^0.7.5, default gain 128 (channel A).
- The sample rate is set in hardware by the HX711 RATE pin (10 SPS on most breakout boards, 80 SPS if RATE is tied high). The firmware does not know which.

**Detection** (`hx711_main.cpp:190-243`). For each cell: `begin()`, then `wait_ready_timeout(1000)`, then `read()`. A cell counts as connected if the reading is not `0` and not `-1`. In that case the firmware calls `set_scale(calibration)` and `tare()` (bogde default: 10 readings). Detection happens only at boot, **after** WiFi has connected.

**Calibration** (`hx711_main.cpp:67-70`):

- `calibrationLift = calibrationDrag = calibrationTemp = 1.0`. These are hard-coded, not stored in NVS, and not settable over HTTP.
- So `get_units()` returns `(raw_avg − tare_offset) / 1.0`, i.e. **raw 24-bit ADC counts**, not Newtons. The firmware comments ("5N ± 8N") and the Pi's unit map (`'lift': 'N'`) are therefore wrong.
- Tare happens only at boot. If the balance is loaded or touched at power-on, every value carries an offset until the next reboot. There is no `/tare` endpoint.
- On the Pi side, the force-balance "calculated" types do their own tare offsets and calibration factor (`app.py:1509-1568`), so in practice calibration lives on the Pi. The firmware just ships counts.

**Sampling and filtering** (`hx711_main.cpp:252-282`, `521-549`):

- In `loop()`, once `millis() - lastReading > sensorRate`, the firmware reads the three cells **sequentially**, each with `wait_ready_timeout(200)` followed by `get_units(10)` (an average of 10 conversions).
- Real per-packet time: about 3 s at 10 SPS, or about 375 ms at 80 SPS. The configurable rate (minimum 5 ms) is meaningless; the HX711 is the bottleneck.
- The three channels are skewed in time by up to about 2 s relative to each other.
- The only filtering is a 10-sample boxcar average.
- `get_units(10)` calls `read()` 10 times, and in bogde 0.7.5 `read()` calls `wait_ready()` with no timeout (`HX711.cpp:107-110`, `192-213`). **If a cell disconnects after the initial ready check, `loop()` hangs forever.** The async HTTP server keeps answering, but announcements stop and the device drops out of discovery after 60 s.
- The `delay(1)` at the end of the loop and the "up to 200Hz" comment are misleading.

**Fallback (simulated) data** (`hx711_main.cpp:526-548`). If a cell is not connected, the firmware sends a sine wave (`lift` 5±8, `drag` 4±3, `temp` 22±2.5). Nothing in the packet marks it as simulated.

**Single-value mode** (`MULTI_VALUE_MODE=false`, `hx711_main.cpp:29`, `273-274`). This calls `readSensor()`, which **always** returns a fake 20±3 sine (`hx711_main.cpp:515-519`) and never real data.

**Network identity:**

- Hostname and mDNS name `ESP-HX711` (`hx711_main.cpp:137`, `161-164`). Two HX711 boards would clash on mDNS.
- `sensorType = "force_balance"`, `firmwareVersion = "1.1.0"`.
- A leftover `Serial.println("Received POST /config (no body handler)")` sits **outside** any lambda (`hx711_main.cpp:304`), so it prints once during setup.

### 2.2 `sdp811_main.cpp`: airspeed / differential pressure (env `sdp811`)

**Hardware** (`sdp811_main.cpp:194-231`):

- I²C on **SDA = GPIO16, SCL = GPIO5** (GPIO5 is a strapping pin and outputs a signal at boot), at 400 kHz (`Wire.begin(16, 5); Wire.setClock(400000)`).
- There is no explicit pull-up handling; the firmware relies on the breakout's pull-ups.
- **I²C address 0x26.** That is correct for the SDP8x1 variants (SDP811), while SDP8x0 uses 0x25.
- By contrast, the Pi-side direct-attach SDP811 driver defaults to 0x25 (`app.py:298`), which is wrong for an SDP811.
- Sensor range per the Pi metadata: "SDP811-500Pa", i.e. ±500 Pa, roughly ≤ 28–29 m/s with ρ≈1.2.

**Initialisation:**

1. `delay(25)` for power-up.
2. `stopContinuousMeasurement()`.
3. `startContinuousMeasurementWithDiffPressureTCompAndAveraging()` (command 0x3615: differential-pressure temperature-compensated mode with on-chip averaging).
4. `delay(8)`, then a `readMeasurementRaw()` to confirm the sensor responds.
5. On success, set `sensorConnected = true` and print the scale factor.

There is no re-detection after boot. If the sensor is missing at boot, the firmware sends a sine wave forever, even if the sensor is plugged in later.

**Sampling and filtering** (`sdp811_main.cpp:243-279`):

- Every pass of `loop()` (≥1 ms apart: `MIN_READ_INTERVAL=1`, plus `delay(1)`, plus the library's `delay(1)`), the firmware calls `sdp.readMeasurement(pressure, temp)` and adds to `pressureSum`, `tempSum`, `sampleCount`. That is about 300–500 reads/s.
- When it is time to send (`>= sensorRate`), it sends the **boxcar mean over the whole send interval**. With the default 1000 ms that is a 1 Hz signal with about 0.5 s group delay, plus the sensor's own on-chip averaging. That is slow for a PID loop.
- **The accumulators are reset only when a packet is sent.** While `sendingData == false` they keep growing for hours: float precision degrades, and `int sampleCount` overflows after about 50 days at 500/s. The first packet after `/start` is then the mean of the whole idle period.
- If `sensorConnected` but no read succeeded during the interval (`sampleCount == 0`), `readPressure()` returns `calibration_d` (default **0 Pa**) and `readTemperature()` returns **0.0 °C** (`sdp811_main.cpp:536-563`). These are silent zeros that look like real data.
- There is no I²C error counter, no bus recovery, and no re-init.

**Calibration** (`sdp811_main.cpp:39-43`, `89-100`, `544-548`):

- A third-order polynomial `y = a·x³ + b·x² + c·x + d` is applied to the averaged pressure in Pa. Defaults are `a=b=d=0`, `c=1` (pass-through).
- The coefficients are stored in NVS (`cal_a`…`cal_d`) and can be set through `POST /config` (`cal_a`…`cal_d` keys, `sdp811_main.cpp:362-385`), and are reported in `GET /status` under `"calibration":{a,b,c,d}`.
- **`app.py` never sends or reads these keys.** Grepping `app.py`, `settings.html` and `main.js` for `cal_a` returns nothing, so this feature is unreachable from the UI.
- The polynomial is also applied to the fake sine fallback.
- There is no zero-offset (tare) command for the pressure sensor. A zero-flow offset can only be removed by setting `cal_d` by hand.

**Airspeed computation: not on the ESP.**

- Packet keys are `pressure` (Pa, after the polynomial), `temp` (°C, the SDP's internal temperature), and `flow`.
- `flow = readPressure() * 0.1` is an "arbitrary scaling factor" placeholder (`sdp811_main.cpp:566-574`). It is not airspeed and not physically meaningful, but the Pi auto-creates a sensor for it.
- In practice, airspeed on the Pi is a "calculated" sensor whose formula the user types. The in-app help suggests `sqrt(max(0, differential_pressure * 2 / 1.225))` (`templates/index.html:503`): Bernoulli/pitot `v = √(2·Δp/ρ)` with fixed ISA sea-level density 1.225 kg/m³. That means no temperature, absolute-pressure or humidity correction, even though the ESP already sends `temp`.
- The only place with a density model is the Pi direct-I²C driver `read_sdp811()` (`app.py:1164-1187`):
  - It assumes dry air: `ρ = p/(287.05·T)`.
  - It derives `p` from altitude using the ISA barometric formula and the SDP temperature.
  - It applies signed square-root handling for negative Δp.
  - **That path is dead code.** `app.py:1143` imports `Sdp8xxI2cDevice` from `sensirion_i2c_sdp`, but the PyPI package (v0.1.1) only exports `SdpI2cDevice`. The methods called (`start_continuous_measurement_with_averaging`, `start_continuous_measurement`, `app.py:1154-1156`) do not exist either; the real names are `start_continuous_measurement_with_diff_pressure_t_comp_and_averaging` and similar.
- Sensirion documents an absolute-pressure dependence for these thermal flow-through sensors (calibrated near 966 mbar). I have not verified whether this applies in Δp mode, so check the datasheet. It is a few-percent effect worth handling in a rewrite.

**Network identity:** hostname and mDNS name `ESP-SDP811`, `sensorType = "pressure_sensor"`, `firmwareVersion = "1.1.0"` (the same version string as the HX711 firmware and the old template).

### 2.3 `sensor_template.cpp` (PlatformIO generic template)

- Same skeleton as the two mains: NVS config, STA WiFi, mDNS, announcements, HTTP API, and JSON over UDP.
- It has placeholder credentials (`YourWiFiSSID`), keys `value1/2/3`, a `TODO` hostname `ESP-YourSensor`, and `firmwareVersion = "1.0.0"`.
- Rate minimum is 5 ms, and the loop ends with `delay(1)`.
- All `readSensorN()` functions return sine waves, because `sensorConnected` is forced to `false` (`sensor_template.cpp:179`).
- This is the **current** template (committed together with the two mains on 2026-01-28), but it is never compiled.

### 2.4 Common to all firmwares

**WiFi:**

- Station mode only: `WiFi.mode(WIFI_STA)`, `setHostname`, `setSleep(false)`, `begin(ssid,password)`.
- The firmware then blocks in `while (WiFi.status() != WL_CONNECTED) delay(500);` with no timeout, no fallback AP, no captive portal and no WiFiManager. If the AP is missing, the board sits in `setup()` forever and never initialises its sensor.
- There is no explicit reconnect logic. It relies on the core's default `autoReconnect`. mDNS is not restarted after a reconnect.
- The root `.ino` header *claims* "auto-reconnect", but it has none either.
- Credentials are hard-coded constants (see §5 Security).

**Configuration storage:**

- Uses `Preferences` (NVS) namespace `"sensor-config"`.
- Keys: `sensor_id` (String), `target_ip` (String), `target_port` (Int), `sensor_rate` (Int, ms), `sending_data` (Bool), and on the SDP board also `cal_a`, `cal_b`, `cal_c`, `cal_d` (Float).
- Because `sending_data` is persisted, a board resumes streaming to the stored target after a power cycle. That is good for unattended use, but it keeps sending to a stale IP if the Pi's DHCP address changes.

**Boot-time sanitising** (`hx711_main.cpp:98-126` and equivalents):

- Clears `sending_data` if `target_ip` is empty or equal to `":"`.
- Regenerates `sensor_id` if it is empty, `":"` or `": "`. These magic values are evidently scars from the old broken JSON parser.
- The regenerated ID is `"esp32_sensor_" + WiFi.macAddress().substring(12)` with colons removed. That gives the **last 2 bytes (4 hex chars)**, not "last 6 chars" as the comment says.
- It is called before `WiFi.mode()`. On some core versions `macAddress()` returns `00:00:00:00:00:00` before WiFi is initialised.

**Units sent:**

- HX711: raw counts (labelled N on the Pi).
- SDP: Pa and °C.
- `flow`: arbitrary.
- All values are formatted with `String(value, 2)`, i.e. 2 decimals, which is fine for Pa and m/s.

---

## 3. Wire protocol (both ends)

### 3.1 Transports and ports

| Channel | Transport | Direction | Port | ESP code | Pi code |
|---|---|---|---|---|---|
| Discovery / announcement / heartbeat | UDP broadcast to `255.255.255.255` | ESP → LAN | **5555** (ESP binds local 5555 as source too) | `sendAnnouncement()` `hx711_main.cpp:450-477`, interval 3000 ms (`:45`) | `udp_discovery_listener()` `app.py:1709-1786`, `UDP_DISCOVERY_PORT=5555` (`app.py:422`); started in `init_background_threads()` `app.py:4888-4891` |
| Measurement data | UDP unicast | ESP → Pi | configurable `target_port`, default **5000** (UI default 5000, `settings.html:3641`) | `sendSensorData()` / `sendMultiSensorData()` `hx711_main.cpp:479-513` | `udp_listener_thread(port)` `app.py:1632-1706`, one thread per port, started lazily by `init_udp_sensor()` `app.py:1897-1926` |
| Control / config | HTTP/1.1, JSON | Pi → ESP | TCP **80** on the ESP | `setupHTTPAPI()` `hx711_main.cpp:284-448` (ESPAsyncWebServer) | `send_esp32_command()` `app.py:1789-1835` (`requests`, 5 s timeout) |
| mDNS | `_http._tcp` on 80, host `ESP-HX711.local` / `ESP-SDP811.local` | ESP advertises | 5353 | `hx711_main.cpp:161-164` | **Not used by the Pi** |

The Flask/Socket.IO app itself listens on TCP 80 (`app.py:5279`), so there is no clash with UDP 5000 or 5555.

### 3.2 Discovery announcement (ESP → broadcast:5555, every ~3 s)

The announcement is hand-built JSON (`hx711_main.cpp:450-468`), one compact line. Example from the SDP board:

```json
{"type":"announcement","sensor_id":"esp32_sensor_1","ip":"192.168.4.23","mac":"24:6F:28:AA:BB:CC","sensor_type":"pressure_sensor","firmware":"1.1.0","multi_value":true,"sensor_keys":["pressure","temp","flow"]}
```

From the HX711 board: `"sensor_type":"force_balance"`, `"sensor_keys":["lift","drag","temp"]`. In single-value mode: `"multi_value":false,"sensor_keys":["value"]`.

How the Pi handles it (`app.py:1729-1777`):

- Requires `type == "announcement"` and a non-empty `sensor_id`.
- Stores the device under key `f"{sensor_id}_{addr[0]}"` with `ip` (the packet's `ip` field takes priority over the source address), `mac`, `sensor_type`, `firmware`, `multi_value`, `sensor_keys`, and `last_seen`.
- Purges entries not seen for more than 60 s, but only when `recvfrom` times out, i.e. only when the port is quiet for a second (`app.py:1767-1777`).
- `GET /api/udp/discover` marks an entry `is_stale` if it is older than 10 s (`app.py:3980`).

The announcement is the **only** heartbeat. The Pi never probes the ESPs.

Timing caveat: on the HX711 board the announcement runs in the same `loop()` as the blocking reads, so the real interval is 3 s plus up to about 3 s. Announcements continue even while not streaming, which is fine.

### 3.3 Data packets (ESP → Pi:target_port)

**Single value** (`hx711_main.cpp:479-493`):

```json
{"id":"esp32_sensor_1","value":23.47}
```

**Multi-value** (`hx711_main.cpp:495-513`; SDP variant at `sdp811_main.cpp:515-531`):

```json
{"id":"esp32_sensor_1","values":{"lift":-1234.00,"drag":5678.00,"temp":12.00}}
{"id":"esp32_sensor_1","values":{"pressure":87.31,"temp":24.12,"flow":8.73}}
```

What the packets lack: a timestamp, a sequence number, a units field, a status or validity flag, a "simulated" flag, a MAC, or a version.

How the Pi handles them (`app.py:1646-1692`):

- `recvfrom(1024)`, then `json.loads`.
- If `values` is a dict, then for each key it stores `udp_sensor_data[f"{id}_{key}"] = {value: float(v), timestamp: time.time(), port, source_ip}` and calls `auto_create_udp_sensor(...)`.
- Otherwise, if `id` and `value` are present, it stores `udp_sensor_data[id]`.
- The timestamp is the Pi's receive time.
- Every packet is `print()`ed (`app.py:1667`, `1683`), which floods journald at higher rates.
- **Reading** (`read_udp_sensor`, `app.py:1928-1954`): it returns `0.0` if the ID is unknown, if the data is older than `timeout` (default 5 s, `app.py:1617`, `4245`), or on any exception. It never returns `None`.
- `background_data_updater` samples this cache only every 200 ms (`UPDATE_INTERVAL_MS=200`, `app.py:37`, `2433-2475`). Packets arriving faster are overwritten, not logged, despite the docstring's "Database stores full resolution … up to 200Hz from UDP" (`app.py:2440`).
- The PID loop runs at 10 Hz on `sensor_last_values` (`app.py:997-1060`), but those values refresh only at 5 Hz, and the default ESP rate is 1 Hz.

**Auto-creation** (`app.py:1576-1630`):

- Any unknown `{id}_{key}` creates a new `udp_network` sensor in `settings.json` and emits `sensor_added`.
- It checks against a blacklist of deleted sensors (`deleted_udp_sensors`, persisted in `deleted_udp_sensors.json`).
- **The blacklist matching is over-broad.** For `i=0` the base pattern is the first underscore-token (`"esp32"`), and `deleted_id.startswith("esp32_")` matches any deleted ESP sensor. So deleting a single `esp32_sensor_XXXX_*` sensor blocks auto-creation for **every** device that uses the default naming.
- Auto-creation only works on ports that already have a listener. A listener exists only if some `udp_network` sensor on that port is already configured **and** the data updater thread is running (which needs a browser connection, `app.py:4840-4852`). The very first device therefore has to go through the setup wizard.

### 3.4 HTTP command API on the ESP (Pi → ESP:80)

| Method / path | Request body | Success response | Error response |
|---|---|---|---|
| `GET /status` | – | `200 {"status":"success","sensor_id","sensor_type","firmware","ip","mac","target_ip","target_port","sensor_rate","sending_data"[, "calibration":{"a","b","c","d"}]}` (calibration only on SDP) | – |
| `POST /config` | JSON with any of `target_ip` (str), `target_port` (int), `sensor_rate` (int ms), `sensor_id` (str); SDP also `cal_a..cal_d` (float) | `200 {"status":"success","message":"Configuration updated"}` | `400 {"status":"error","message":"Invalid target IP" \| "Invalid port (must be 1-65535)" \| "Invalid rate (must be >= 5ms for 200Hz max)" \| "Invalid sensor ID"}` |
| `POST /start` | ignored | `200 {"status":"success","message":"Data transmission started"}` | `400 {"status":"error","message":"No valid target IP configured"}` |
| `POST /stop` | ignored | `200 {"status":"success","message":"Data transmission stopped"}` | – |

There is **no** tare, calibrate, zero, reboot, identify/blink, factory-reset, OTA, WiFi-change or "read once" command. The sample rate is set through `/config` → `sensor_rate`.

Example of what the Pi sends (`configure_esp32_sensor`, `app.py:1855-1879`, via `requests.post(url, json=...)`):

```http
POST /config HTTP/1.1
Host: 192.168.4.23
Content-Type: application/json

{"target_ip": "192.168.4.1", "target_port": 5000, "sensor_rate": 1000, "sensor_id": "pitot"}
```

**How the ESP parses `/config`** (`hx711_main.cpp:306-410`): a hand-written substring parser.

1. It concatenates the chunk, ignoring `index`/`total`, so multi-chunk bodies would be truncated.
2. It strips **all** spaces, tabs and newlines. This also strips them from string values, so `"my sensor"` becomes `mysensor`.
3. It finds `"key":"` or `"key":` and cuts at the next `"` or `,`/`}`.
4. The offsets are correct for compact keys.
5. A `null` or non-string `target_ip` makes `indexOf` return −1, so the value is read from offset 12 and garbage is accepted.
6. Validation:
   - Port must be 1–65535.
   - Rate must be ≥ 5 ms (the root `.ino` requires ≥ 100 ms).
   - Target IP is not validated as an IP; `"0.0.0.0"` passes.
   - The sensor ID is not checked for `"` or `\`, so a quote in the ID breaks every JSON packet afterwards.
7. The response is sent only from the body callback, so a `POST /config` with an empty body never gets a reply (the client hits its 5 s timeout).

**Pi-side wrapper** (`send_esp32_command`, `app.py:1789-1835`):

- Uses POST when `data is not None`; `/start` and `/stop` send `{}`.
- Uses GET for `/status`.
- On a 4xx it maps the ESP's `message` into `device_error`.
- Success is detected by `status == "success"`, which matches the firmware.

**Flask routes that relay commands:**

- `GET /api/udp/discover` (`:3957`)
- `POST /api/udp/configure-device` (`:3999`; body `device_ip`, `target_port`, `sensor_rate`, `sensor_id`)
- `POST /api/udp/start-device` (`:4042`)
- `POST /api/udp/stop-device` (`:4064`)
- `POST /api/udp/device-status` (`:4086`)
- `GET /api/udp/devices` (`:4141`; live data cache, stale after 5 s)
- `POST /api/udp/setup-device` (`:4171`; wizard: configure, create sensors with a unit map, start)

**End-to-end flow:**

1. The ESP boots and broadcasts announcements.
2. The user opens Settings and the wizard calls `/api/udp/discover`.
3. `/api/udp/setup-device` → ESP `POST /config` (with Pi IP from `get_local_ip()`, port, rate, and `sensor_id = device_id`).
4. Sensors `{device_id}_{key}` are created on the Pi.
5. ESP `POST /start`.
6. The ESP streams UDP to `Pi:port`.

### 3.5 Mismatches and inconsistencies between firmware and app (important)

1. **Stale means 0.0, not None.** As a result:
   - The PID loop (`app.py:1026-1037`) treats a dead pressure sensor as airspeed 0 and winds the fan up. Calculated airspeed then gives `sqrt(0)` = 0 as well.
   - Renaming a device via `/config` (`sensor_id`) has the same effect: the old sensor IDs go stale and read 0.
2. **Fake data is indistinguishable from real data.** Both firmwares silently stream sine waves when hardware is missing, and the packet format has no field to say so.
3. **ID collisions.** Both production firmwares default to `sensor_id = "esp32_sensor_1"` and both have a `temp` key. Two fresh boards give `esp32_sensor_1_temp` from both, so the values overwrite each other. Discovery keys on `sensor_id + ip` and still shows two devices, which hides the problem.
4. **Units.**
   - The HX711 sends raw counts, but `unit_map` labels `lift`/`drag` as N (`app.py:4224-4232`).
   - The HX711's third load cell is keyed `temp`, so it gets labelled **°C**.
   - The SDP sends Pa (`unit_map` says Pa), but `generate_mock_data`'s docstring says pressure is kPa (`app.py:2052`), and the default mock pressure sensor is kPa (`app.py:201`).
   - `flow` gets no unit and is a placeholder.
5. **Rate limits disagree.**
   - Firmware accepts ≥ 5 ms (claims 200 Hz).
   - The root `.ino` accepts ≥ 100 ms.
   - The UI enforces 100–10000 ms in the wizard (`settings.html:3646`) and 100–60000 ms in the manage modal (`settings.html:3794`).
   - The Pi samples at 5 Hz anyway.
   - The HX711 can physically deliver only about 0.3–2.7 packets/s.
6. **Target IP selection on the Pi.**
   - `/api/udp/configure-device` uses an inline 8.8.8.8 trick with fallback `'0.0.0.0'` (`app.py:4011-4019`). The ESP accepts `0.0.0.0`.
   - `/api/udp/setup-device` uses `get_local_ip()`, with fallback to `gethostbyname(gethostname())`, which is typically `127.0.1.1` on Debian/Raspberry Pi OS, else `127.0.0.1` (`app.py:1838-1853`).
   - If the Pi has both Ethernet (university LAN, default route) and WiFi (the wind tunnel SSID), the route to 8.8.8.8 picks the Ethernet address and the ESP streams into the void.
   - The correct source of truth is the Pi interface that received the announcement. On the ESP side, it is the remote IP of the HTTP request that configured it (`request->client()->remoteIP()`).
7. **Device lookup by ID convention in the UI.** `manageESP32()` derives the base device ID as `split('_').slice(0,3)` (`settings.html:2662`), which assumes IDs look like `esp32_sensor_XXXX`. With custom IDs (`pitot_pressure`) or IDs that contain more underscores, it cannot find the device's IP.
8. **Unused firmware features.** The SDP calibration polynomial (`cal_a..d`) and `/status.calibration` are never used by the app. mDNS is advertised but never used.
9. **Downloadable template.** `/esp32-code` serves the root `.ino`, which does not compile and does not match the current PlatformIO firmware (see §4).
10. **NaN/Inf.** `String(NAN,2)` produces `nan`, which `json.loads` rejects. Python accepts only `NaN`, and either way it is non-standard JSON, so one bad channel drops the whole multi-value packet.
11. **Listener lifecycle.** UDP data listeners start only when `generate_mock_data()` first initialises a `udp_network` sensor, which happens only after the first Socket.IO client connects (`app.py:4840-4852`). Until a browser is open, ESP data is dropped. The PID cannot start without the UI anyway, but logging and headless operation are affected.
12. **`udp_monitor.py` listens on the wrong port** (see §4).

---

## 4. The root `esp32_sensor_template.ino` versus PlatformIO `sensor_template.cpp`, and which is current

**Status.** The PlatformIO files (`src/*.cpp`, 2026-01-28) are current. The root `.ino` (last touched 2026-01-19 in `0edfda4`, when the download endpoint was added) is older. It is a half-merged hybrid of the generic Arduino-IDE template and the HX711 code, and **it will not compile**:

- `esp32_sensor_template.ino:67-100`: `readSensor()`, `readLiftSensor()`, `readDragSensor()` and `readTemperatureSensor()` are defined *before* the globals they use (`scaleLift`, `liftSensorConnected` …, which are declared at `:102-107`).
- `readTemperatureSensor()` has **no closing brace** (`:93-100`), so the following global declarations and function definitions end up nested inside it.
- `readLiftSensor()` and `readDragSensor()` are defined twice (`:73`/`:123`, `:83`/`:131`). The second versions are pure simulations (`static phase`). There is also an unused `readTemperature()` (`:138-143`).
- `LOADCELL_*_DOUT/SCK` and `calibrationLift/Drag/Temp` are used (`:493-543`) but never declared.

**Behavioural differences** (if it compiled) compared with `hx711_main.cpp` and `sensor_template.cpp`:

| Aspect | root `.ino` | PIO `sensor_template.cpp` / mains |
|---|---|---|
| Credentials | placeholders `YOUR_WIFI_SSID` | template: placeholders; mains: real values hard-coded |
| Hostname / mDNS | none (no `ESPmDNS`) | `setHostname` + `MDNS.begin(...)` |
| Min `sensor_rate` | **100 ms** (`:307-311`) | **5 ms** |
| Loop delay | `delay(10)` | `delay(1)` |
| Keys | `lift/drag/temp` | template `value1/2/3`; HX711 `lift/drag/temp`; SDP `pressure/temp/flow` |
| Calibration | – | SDP only: `cal_a..d` |
| `firmwareVersion` | `1.1.0` | template `1.0.0`; both mains `1.1.0` |
| Header claims | "auto-reconnect", "HX711 automatic detection" | – |
| Wire protocol | identical (same announcement, data JSON, HTTP API, NVS keys) | identical |

The settings page carries a third, older copy (`templates/settings.html:805-1105`), described in §1.2.

**Recommendation:** delete both legacy copies. If a template download is still wanted, serve a compiled `.bin` or link to the PlatformIO project.

---

## 5. `udp_monitor.py` and `install_sensor_libraries.sh`

### `udp_monitor.py` (55 lines)

- A debug sniffer: it binds `0.0.0.0:UDP_PORT` with `SO_BROADCAST` and `SO_REUSEADDR`, prints the raw bytes and pretty-prints any JSON.
- **The docstring says port 5555, but `UDP_PORT = 5556`** (`udp_monitor.py:3`, `11`). The comment says this avoids a conflict with the service. Since the ESPs broadcast only to 5555, the monitor as committed **sees nothing**.
- On Linux, because the app's discovery socket also sets `SO_REUSEADDR` (`app.py:1717`), both could bind 5555 and both would receive broadcasts. To sniff data instead, you would need the data port (5000).
- Uses a bare `except:`. It is not used by anything else.

### `install_sensor_libraries.sh` (185 lines)

This is Pi-side only; it has nothing to do with the ESP firmware. `install.sh` calls it (`install.sh:290-315`, `705-774`). It:

1. Picks pip: `$VIRTUAL_ENV/bin/pip`, then `./venv/bin/pip`, then system `pip3`.
2. Runs `apt-get update` and installs `python3-pip`, `python3-smbus`, `i2c-tools`, `python3-dev` and `build-essential`.
3. If `raspi-config` exists, enables I²C, SPI and 1-Wire (`do_i2c`, `do_spi`, `do_onewire`).
4. Upgrades pip and installs, with 3 retries each and all output suppressed:
   - I²C: `adafruit-circuitpython-bmp280`, `-bme280`, `-ads1x15`, `sensirion-i2c-driver`, `sensirion-i2c-sdp`, `adafruit-circuitpython-mpu6050`, `smbus2` (for the XGZP6847A), `adafruit-circuitpython-ina219`, `-vl53l0x`.
   - "SPI": `hx711`, `adafruit-circuitpython-mcp3xxx`, `-max31855`.
   - 1-Wire/GPIO: `w1thermsensor`, `RPi.GPIO`, `adafruit-circuitpython-dht`.
   - Base: `adafruit-blinka`, `adafruit-platformdetect`.
5. Always `exit 0`, even if every install failed.

Issues:

- No version pins.
- Output is hidden, so failures cannot be diagnosed.
- System `pip3` on Bookworm hits PEP 668 (`externally-managed-environment`).
- `RPi.GPIO` does not work on a Pi 5 (the CAD confirms the target is a Pi 5).
- The `hx711` PyPI package is installed but **not used**; the app drives the HX711 through `lgpio` directly (`app.py:650+`).
- `sensirion-i2c-sdp` (v0.1.1) is installed, but the app's import and method names do not match it (§2.2), so the direct-attach SDP811 path is broken.
- The script supports a long list of sensors that the core concept (ESP32 velocity + force) does not need.

---

## 6. `cad/` folder

STEP AP214 files, added in `e3e2efc` (2026-01-27):

| File | Size | Contents |
|---|---|---|
| `cad/windtunnel-sensirion-esp32-case.step` | 116,562 B | Product "Windtunnel Sensirion + ESP32 case": the enclosure for the SDP811 + ESP32 board (3 solid bodies) |
| `cad/windtunnel-touchscreen-mount.step` | 3,694,840 B | Assembly "Windtunnel" with about 70 bodies. Includes the Raspberry Pi **5** mechanical reference model (RP-004882-DD) and a "Sub D Connector Mount v4", i.e. a touchscreen/Pi mount with a D-sub connector panel |

There is no CAD for the load-cell balance or its ESP enclosure, and no native CAD source files (only STEP exports).

---

## 7. Bugs, robustness, security, code quality (consolidated)

### Safety-relevant

- **S1. A stale or missing sensor gives 0.0, and the PID winds up the fan** (`app.py:1940-1948` together with `1026-1037`). The PID should treat missing data as a fault: hold or ramp the fan down, and alarm.
- **S2. Simulated sine data is sent as real data** (`sdp811_main.cpp:538-542`, `hx711_main.cpp:526-548`). An unplugged pitot sensor produces a plausible-looking airspeed between 0 and 13 m/s.
- **S3. `sampleCount==0` sends 0 Pa or `cal_d`, and 0 °C** (`sdp811_main.cpp:536-563`).
- **S4. Unauthenticated UDP.** Any host on the network can inject `{"id":"…_pressure","value":…}` and steer the PID. The Pi does not check that the source IP matches the configured device.

### Robustness

- **R1.** The WiFi connect loop has no timeout and no fallback (`hx711_main.cpp:141-144` and equivalents). The sensor is never initialised if WiFi is down, so serial debugging of the sensor alone is impossible.
- **R2.** Reconnect relies on core defaults. mDNS is not restarted, nothing tracks an IP change, and the ESP never learns that the Pi is gone, so it streams forever to a stored IP.
- **R3.** HX711 reads block (≈3 s per packet at 10 SPS) and can hang forever on disconnect (bogde `read()` uses an unbounded `wait_ready()`). The reads are not simultaneous. Use one task per HX711 with DOUT-ready polling (or an interrupt), timeouts, and timestamps per sample.
- **R4.** The SDP accumulators grow while idle, and the first packet after `/start` is a mean over hours (`sdp811_main.cpp:244-276`).
- **R5.** No sensor re-detection or I²C bus recovery after boot.
- **R6.** Tare only at boot (HX711). The SDP has no zero-offset routine.
- **R7.** The `AsyncWebServer` callbacks run on the `async_tcp` task and modify `String` globals (`targetIP`, `sensorID`) and `Preferences` while `loop()` reads them. That is a data race and a possible heap corruption or crash, and there is no mutex.
- **R8.** `Serial.println` runs for every packet (about 60–90 chars at 115200 baud, roughly 6–8 ms). At high rates the UART TX buffer blocks the loop. The Pi also `print`s every packet into journald.
- **R9.** Unread datagrams pile up on the ESP's port-5555 socket. `udpDiscovery.begin(5555)` binds a receive socket that never reads, so other ESPs' broadcasts fill lwIP buffers. Use an unbound or ephemeral socket for sending.
- **R10.** `lastReading = millis()` after the work means the send period drifts to `rate + processing`; `>` versus `>=` is inconsistent between files. `millis()` wrap-around is handled correctly by the unsigned subtraction.
- **R11.** `sendingData` is persisted, so devices may stream to a dead IP after a Pi IP change. The Pi rediscovers the device but does not reconfigure it automatically.
- **R12.** The discovery purge runs only on `socket.timeout`. On a busy port-5555 segment, stale devices are never purged.
- **R13.** Auto-create blacklist matching is over-broad (`app.py:1587-1600`). Delete one default-named ESP sensor and auto-creation stops for all of them.
- **R14.** The SSRF-ish relay: `/api/udp/*-device` accepts any `device_ip` from the browser and makes the Pi send HTTP to it. Paths are fixed and the port is 80, but there is no allow-list (for example "only discovered devices").

### Security

- **Sec1. Hard-coded, non-placeholder WiFi credentials** are committed in `esp_firmware/Windtunnel_load_cells/src/hx711_main.cpp:23-24` and `src/sdp811_main.cpp:22-23`, and they are in git history. The values are intentionally not reproduced here. Rotate them if the repo is or was public (`README.md` points to a GitHub URL), and move them to an untracked `secrets.h`, build flags, or on-device provisioning.
- **Sec2.** The ESP HTTP API has no authentication. Anyone on the LAN can redirect the data stream (`target_ip`), rename devices, change the SDP calibration polynomial, or stop streaming.
  - The body parser ignores `Content-Type`, so a cross-site `fetch(..., {mode:'no-cors', body: '...'})` or a form POST from any web page opened on a LAN machine can reconfigure a sensor (CSRF).
- **Sec3.** No JSON escaping in any firmware-built JSON. A `sensor_id` containing `"` corrupts every announcement, status and data packet.
- **Sec4.** No integrity, authentication or replay protection on UDP data (see S4).
- **Sec5.** No OTA. That shrinks the attack surface, but it also means updates need USB access to boards mounted inside the tunnel.

### Code quality

- Three near-identical copies of about 300 lines of network code (HX711, SDP, template), plus two legacy copies (root `.ino`, `settings.html`). There is no shared library or component, so a fix has to be applied five times.
- Hand-rolled JSON building and parsing instead of ArduinoJson.
- Magic "corruption" checks (`":"`, `": "`) are workarounds for old parser bugs.
- Misleading comments, for example "200Hz", "5N ± 8N", the `Temp` load cell, "last 6 chars of MAC", and "auto-reconnect".
- The same `firmwareVersion` for different firmwares. There is no build ID or git hash.
- Unpinned platform and libraries; ESPAsyncWebServer is taken from an archived git HEAD.
- Dead or leftover code: `simple_example.cpp` exclusions, the stray `Serial.println` at `hx711_main.cpp:304`, single-value modes that only send fake data, and the never-built template.
- No tests, no CI build of the firmware, and no protocol documentation apart from an info string in `app.py:252`.

---

## 8. Recommendations for a clean device protocol in the rewrite

Keep the concept: Pi PID on airspeed, with WiFi ESP32 nodes for velocity and force. Fix the boundary as follows.

### 8.1 Responsibilities

- **The ESP owns raw acquisition, timing and signal validity.**
  - It samples on a hardware timer or in a dedicated FreeRTOS task, never in `loop()` alongside networking.
  - It timestamps every sample.
  - It computes a per-packet `status` and never fabricates data. A simulation mode must be explicit and must be flagged in every packet (for example `"sim":true`), and the Pi must refuse to run PID on simulated data unless it is in a dev mode.
- **Physics and calibration: pick one place and document it.** The recommended split:
  - The ESP sends SI-unit, factory-scaled quantities: Pa and °C for the SDP; raw counts *and* calibrated N for the HX711.
  - The ESP stores tare and scale in NVS and accepts `tare` / `set_calibration` commands.
  - **The Pi computes airspeed** from `Δp`, `T` and a configured or measured `p_abs` (for example a BME280 on the pitot ESP, or a Pi-side barometer): `ρ = p_abs / (R_specific · T)`, optionally humid-air corrected; `v = √(2·Δp/ρ)` with a pitot coefficient `C_p` and signed handling near zero. Make this a first-class, tested function, not a user-typed formula.
  - Optionally, the ESP can also send `v` for display. Control should use one well-defined implementation.

### 8.2 Transport and discovery

- **Data:** keep UDP unicast for low latency, at a fixed, documented port (one port for all devices). Alternatively use one persistent connection per device (WebSocket or MQTT over TCP) if you prefer delivery guarantees over latency. For a 10–50 Hz PID, UDP with sequence numbers is fine.
- **Discovery:** use **mDNS/DNS-SD** (`_windtunnel._udp` with TXT records `id`, `type`, `fw`, `channels`), or keep a broadcast announcement. Either way:
  - Announce with a stable **device ID derived from the full MAC** (for example `wt-24a1b2c3d4e5`), plus an optional human-friendly *label* stored on the Pi, not on the device. Data association then never breaks on rename.
  - Let the Pi *also* probe: a broadcast "who is there" request with a unicast reply.
- **Target selection:** do not compute the Pi's IP via 8.8.8.8. Either the device replies to the source IP/port of the Pi's subscribe request, or the Pi sends `subscribe {port}` and the ESP uses `remoteIP()` of that request. Subscriptions should **expire**: the Pi renews every N seconds, and the ESP stops streaming when no renewal arrives. That gives a heartbeat in both directions.

### 8.3 Message format

Versioned JSON, or CBOR/MessagePack if bandwidth matters, with an explicit schema. Example data frame:

```json
{"v":1,"dev":"wt-24a1b2c3d4e5","seq":18342,"t_us":912345678,
 "status":"ok",
 "ch":{"dp":{"val":87.31,"unit":"Pa","n":25},
       "t":{"val":24.12,"unit":"degC"}}}
```

- `seq` detects loss and reordering.
- `t_us` is the device monotonic time; pair it with the Pi's receive time for latency estimation, or use NTP/PTP-lite.
- `status` is per device and/or per channel: `ok`, `stale`, `sensor_error`, `sim`, `saturated` (|Δp| > 500 Pa).
- `n` is the number of samples averaged.
- Units are explicit; no NaN (use `null` together with a status).

Configuration and commands as request/response with an `id` for correlation (HTTP REST or JSON-over-UDP/WebSocket):

- `GET /info`: id, type, fw, git hash, channels with units and ranges, capabilities.
- `GET /config` and `PUT /config`, validated with ArduinoJson. Unknown keys are rejected and errors say which field was wrong.
- `POST /tare` (optionally per channel and number of samples), `POST /calibrate {channel, known_value}`, `POST /zero` (SDP offset at no flow).
- `POST /stream {port, rate_hz}`, `DELETE /stream`.
- `POST /reboot`, `POST /identify` (blink an LED), and optional OTA behind authentication.

### 8.4 Timing and health

- Define the rate in Hz with a firmware-enforced range that matches what the sensor can do. The SDP can easily do 50–100 Hz; the HX711 can do 10 or 80 Hz depending on the RATE pin, so expose RATE as a GPIO if possible.
- Have the Pi keep the full stream: log every packet with its timestamp, not a 5 Hz resample. Feed the PID from the newest valid sample along with its age.
- **Fault policy on the Pi:** a missing sample, stale data older than about 3× the period, or a non-`ok` status means the PID is suspended and the fan ramps to a safe level, with a UI alarm. Never substitute 0.

### 8.5 Security and provisioning

- No credentials in source: provision WiFi via a captive portal or BLE on first boot, or a gitignored `secrets.h` or `platformio_override.ini`.
- Run a dedicated tunnel SSID (WPA2/3) with client isolation off. The Pi could host it, which removes the IP guessing entirely.
- Use a per-installation shared key: HMAC-SHA256 over each UDP frame (truncated to 8–16 bytes) plus `seq` for replay protection, and the same key as a bearer token for the HTTP or command API. ESP32 mbedTLS makes this cheap.
- Only send commands to devices that are discovered and adopted, never to an arbitrary IP supplied by the browser.

### 8.6 Firmware structure

- One PlatformIO project with a **shared `lib/wt_node`** (WiFi, provisioning, discovery, command API, framing, NVS config), and per-sensor `src_dir` folders or envs that each implement a small `Sensor` interface (`begin`, `sample`, `tare`, `calibrate`, `channels`).
- Pin the `platform` and library versions, and use a maintained AsyncWebServer fork (or plain `WebServer`/`esp_http_server`).
- FreeRTOS tasks: a sampling task (timer-driven, with a queue), a networking task, and a command handler. Use mutex-protected config and a watchdog.
- Add CI: `pio run -e <each env>`, plus a Python protocol test harness that replays and simulates devices against the Pi.
- Remove `esp32_sensor_template.ino`, the `settings.html` embedded sketch, `simple_example.cpp` references and the unused Pi sensor libraries. Document the protocol in one versioned spec file.
