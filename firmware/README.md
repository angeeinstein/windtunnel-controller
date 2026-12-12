# Windtunnel node firmware

One generic firmware for all ESP32 nodes of the wind tunnel controller. What a
node measures or drives is set at runtime by a config that the Pi pushes over
the node link; adding a sensor needs no reflash. Specs:
[node-firmware](../docs/spec/node-firmware.md),
[node-protocol](../docs/spec/node-protocol.md) (protocol v1),
[network-and-time](../docs/spec/network-and-time.md).

* ESP-IDF 5.5.3 through PlatformIO (platform `espressif32@9.0.0` with ESP-IDF 5.5.3
  pinned, see [`platformio.ini`](platformio.ini)), C++17
* Chips: ESP32, ESP32-S2, ESP32-S3, ESP32-C3, ESP32-C5, ESP32-C6, each with 4 MB
  flash or more; one PlatformIO environment per chip, named by the chip
* Version: [`VERSION`](VERSION) (reported as `fw.version`)

## Supported chips

The same firmware is built for every chip; what differs is in the chip's pin
table ([`src/core/board.cpp`](src/core/board.cpp)), its
`sdkconfig.defaults.<chip>` and the status LED default.

| Chip (environment) | Board it is set up for | Cores | Status LED (default) | I²C buses | Servo and PWM outputs | RGB LED strips | ADC1 pins |
|---|---|---|---|---|---|---|---|
| `esp32` | ESP32-DevKitC (ESP-WROOM-32) and clones | 2 | plain LED, GPIO 2 | 2 | 8 | 8 | 32-36, 39 |
| `esp32s2` | ESP32-S2-Saola-1 | 1 | RGB, GPIO 18 | 2 | 8 | 4 | 1-10 |
| `esp32s3` | ESP32-S3-DevKitC-1 | 2 | RGB, GPIO 38 | 2 | 8 | 4 | 1-10 |
| `esp32c3` | ESP32-C3-DevKitM-1 | 1 | RGB, GPIO 8 | 1 | 6 | 2 | 0-4 |
| `esp32c5` | ESP32-C5-DevKitC-1 | 1 | RGB, GPIO 27 | 1 | 6 | 2 | 1-6 |
| `esp32c6` | ESP32-C6-DevKitC-1 | 1 | RGB, GPIO 8 | 1 | 6 | 2 | 0-6 |

Not supported: the ESP32-H2 and P4 (no WiFi) and the ESP32-C2 (too little
memory). The ESP32-S3-DevKitC-1 has its RGB LED on GPIO 38 from board version
1.1 on and on GPIO 48 before; set 48 in menuconfig for a v1.0 board. The C5
always uses 2.4 GHz WiFi only (the tunnel's access point is 2.4 GHz). The
bootloader needs ESP32-C5 revision v1.0 or later and ESP32-C3 v0.3 or later:
early engineering samples of the C5 DevKit do not start. On the ESP32-S2 the
ADC's millivolt values need the calibration stored in the chip; a chip without
it reports its `mv` samples as invalid.

Servos (`servo_pwm`) and PWM outputs (`pwm_out`) share the chip's LED PWM:
one channel each, and one of its 4 timers per frequency (all servos share
one at 50 Hz). A `pwm_out` goes down to 1 Hz on the ESP32, C5 and C6, and to
5 Hz on the S2, S3 and C3, whose timers have 14 bits instead of 20.

RGB LED strips (`rgb_led`) each take one of the chip's RMT channels that can
send (the "RGB LED strips" column). An RGB status LED takes one of them too,
unless a component uses its pin: on a C3, C5 or C6 with the status LED on,
one `rgb_led` is left; put the `rgb_led` on the status LED's pin (the board's
own RGB LED) and there are two.

## Build

```sh
uv tool install platformio        # or: pip install --user platformio
cd firmware
pio run -e esp32s3                # one chip
pio run                           # every chip, one after the other
```

The first build of a chip downloads its toolchain (Xtensa for the ESP32,
S2 and S3, RISC-V for the C3, C5 and C6), ESP-IDF and the managed components
(`espressif/esp_websocket_client`, `espressif/mdns`;
versions locked in `dependencies.lock.<chip>`, one file per chip because the
component manager records the chip in it). Outputs in `.pio/build/<chip>/`:

| File | Flash offset | What |
|---|---|---|
| `bootloader.bin` | `0x1000` (ESP32, S2), `0x0` (S3, C3, C6), `0x2000` (C5) | Bootloader (with app rollback) |
| `partitions.bin` | `0x8000` | Partition table ([`partitions.csv`](partitions.csv)) |
| `ota_data_initial.bin` | `0xF000` | Empty OTA selection: boot `ota_0` |
| `firmware.bin` | `0x20000` | The app; this same file is the OTA image |

`flasher_args.json` in the same folder has the offsets ESP-IDF chose; tools
read them from there instead of assuming them.

Settings that differ from the ESP-IDF defaults are in
[`sdkconfig.defaults`](sdkconfig.defaults) (every chip) and
`sdkconfig.defaults.<chip>` (one chip: the second core's watchdog on the
ESP32 and S3, the log on the chip's own USB port on the S3, C3, C5 and C6).
`sdkconfig.<chip>` is generated from them on the first build and is not
committed; delete it after changing the defaults, otherwise the old values stay.

### Release package

```sh
pio run && python3 tools/package_release.py --out dist
```

builds every chip and writes `dist/node-firmware-<version>.zip` and
`dist/SHA256SUMS`. The zip holds the four images of each chip with the chip
as prefix (`esp32s3-bootloader.bin`, `esp32s3-partitions.bin`,
`esp32s3-ota_data_initial.bin`, `esp32s3-firmware.bin`) and `manifest.json`:

```jsonc
{"version": "1.0.5",
 "chips": {
   "esp32s3": {
     "flash_settings": {"flash_mode": "dio", "flash_size": "4MB", "flash_freq": "80m"},
     "images": [  // flash order: bootloader first, partition table second, app last
       {"role": "bootloader", "file": "esp32s3-bootloader.bin", "offset": "0x0", "size": 20912, "sha256": "…"},
       {"role": "partition-table", "file": "esp32s3-partitions.bin", "offset": "0x8000", …},
       {"role": "otadata", "file": "esp32s3-ota_data_initial.bin", "offset": "0xf000", …},
       {"role": "app", "file": "esp32s3-firmware.bin", "offset": "0x20000", …}],
     "app": {"file": "esp32s3-firmware.bin", "size": 1115360, "sha256": "…"},  // the OTA image
     "partitions": [{"label": "nvs", "type": "data", "subtype": 2, "offset": "0x9000", "size": 24576}, …]},
   "esp32": {…}, …}}
```

The script takes offsets and flash settings from each chip's
`flasher_args.json` and checks that the images are for that chip, do not
overlap, have the same flash settings in bootloader and app, that the app
fits its slot, and that every chip has the same partition table. The release
workflow (`.github/workflows/firmware-release.yml`) runs exactly this; CI runs
it on every pull request that touches the firmware.

### Host unit tests

The pure logic in `src/core/` (config validation, catalogue JSON, canonical
JSON and hash, data batching, ring buffer, failsafe lease, rate limiting,
sensor decoding, signal generator, message reassembly, JSON size limits,
the boot-loop guard's crash and brownout counts)
builds with the system `g++`:

```sh
cd firmware/test_host
make            # builds with -Wall -Wextra -Werror and ASan/UBSan, runs the tests
```

It also checks the node's `config_hash` against the Python reference
[`test_host/config_hash.py`](test_host/config_hash.py). cJSON is taken from the
ESP-IDF package that `pio run` installs; set `CJSON_DIR` to use another copy.

`./build/tests --catalog` prints the exact driver catalogue JSON and its hash.
The backend's simulated nodes offer the same catalogue from
`backend/windtunnel/sim/catalog.json`, and `make` checks that the file is still
the first line of that output: after a catalogue change, run
`./build/tests --catalog | head -n 1 > ../../backend/windtunnel/sim/catalog.json`.

## Flash layout

The same layout on every chip. It fills 4 MB; a chip with more flash uses
only the first 4 MB.

| Partition | Type | Offset | Size | Content |
|---|---|---|---|---|
| `nvs` | data/nvs | 0x9000 | 24 KiB | Config |
| `otadata` | data/ota | 0xF000 | 8 KiB | Active slot |
| `phy_init` | data/phy | 0x11000 | 4 KiB | RF calibration |
| `ota_0` | app | 0x20000 | 1.75 MiB | Firmware slot A |
| `ota_1` | app | 0x1E0000 | 1.75 MiB | Firmware slot B |
| `prov` | data/nvs | 0x3A0000 | 24 KiB | Provisioning (survives factory reset) |
| `coredump` | data/coredump | 0x3B0000 | 64 KiB | Crash dumps |

## Provisioning

A node needs WiFi credentials, the server address and the node token. They
live in the NVS partition `prov`, namespace `prov`:

| Key | Required | Meaning |
|---|---|---|
| `ssid` | yes | WiFi network (the Pi's AP) |
| `psk` | no | WiFi password; empty = open network |
| `server` | no | `host` or `host:port` of the backend, default `10.42.0.1` (port 80) |
| `token` | yes | Node token (`/etc/windtunnel/secrets/node_token` on the Pi) |
| `name` | no | Name, only shown in the node's own log |

Example CSV (`prov.csv`):

```csv
key,type,encoding,value
prov,namespace,,
ssid,data,string,windtunnel
psk,data,string,<ap passphrase>
server,data,string,10.42.0.1
token,data,string,<node token>
name,data,string,Force balance
```

Build the 24 KiB image with
[esp-idf-nvs-partition-gen](https://pypi.org/project/esp-idf-nvs-partition-gen/):

```sh
pip install esp-idf-nvs-partition-gen
python -m esp_idf_nvs_partition_gen generate prov.csv prov.bin 0x6000
```

### First flash (new node)

Find out which chip the board has: `esptool.py -p /dev/ttyUSB0 chip_id`
prints e.g. `Connected to ESP32-S3 on /dev/ttyUSB0:`; the environment is that
name in lower case without the dash (`esp32s3`). Then, with the bootloader
offset and flash speed of that chip (from `.pio/build/<chip>/flasher_args.json`,
or the release's `manifest.json`):

```sh
B=.pio/build/esp32s3
esptool.py --chip esp32s3 -p /dev/ttyACM0 -b 460800 \
  --before default_reset --after hard_reset \
  write_flash --flash_mode dio --flash_freq 80m --flash_size 4MB \
  0x0 $B/bootloader.bin 0x8000 $B/partitions.bin 0xF000 $B/ota_data_initial.bin \
  0x20000 $B/firmware.bin 0x3A0000 prov.bin
```

For the ESP32: `--chip esp32`, `--flash_freq 40m` and the bootloader at
`0x1000`; ESP32-S2 `0x1000`, C5 `0x2000`, S3/C3/C6 `0x0`. Boards with
the chip's own USB port (S3, C3, C5, C6) show up as `/dev/ttyACM0` there, a
USB-serial chip as `/dev/ttyUSB0`. (esptool 5 also accepts `write-flash`.)
To re-provision only, write `0x3A0000 prov.bin`. To start from a blank chip,
run `esptool.py erase_flash` first; that also erases the provisioning.

A node without provisioning logs, every 30 s, that it is not provisioned and
how to fix it, and keeps running its stored config (no fallback AP in v1).

### Development without a provisioning image

`pio run -e <chip> -t menuconfig` → *Windtunnel node* has `WT_DEV_SSID`,
`WT_DEV_PSK`, `WT_DEV_SERVER`, `WT_DEV_TOKEN`. They are used only when the
`prov` partition has no SSID, are empty by default and end up only in the
git-ignored `sdkconfig.<chip>`. Never put real credentials in
`sdkconfig.defaults`. The same menu sets the status LED (below) and the board
name reported in `hello`.

## Source layout

```
src/main.cpp        start-up order
src/core/           pure C++ (host-tested): catalogue, config validation, pin tables of every
                    chip (board), canonical JSON,
                    sha256, batch encoder, sample ring, lease/rate limit, codecs, sim generator,
                    the arithmetic of the ADS1115, BME280 and AS5600 drivers,
                    boot_guard (crash and brownout counts, when to boot in safe mode)
src/app/            ESP-IDF modules: link (WebSocket, discovery, session), commands, net (WiFi,
                    mDNS), timesync (SNTP), config_service, components (component layer,
                    acq_poll), actuate, sampler (link_tx), ota, node_status (LED patterns,
                    state), status_led (plain or RGB LED),
                    safe_mode (boot-loop guard), watchdog (time limits of link and
                    link_rx), logfwd, prov, store, device
src/drivers/        driver interface, registry and one file per driver
test_host/          host unit tests
tools/              package_release.py (the release zip of every chip)
```

Tasks: WiFi/lwIP (pinned to core 0)/WebSocket, `link`, `link_rx` (commands), `link_tx` (batches,
events, logs), `status` on core 0; `acq_<component>` (HX711), `acq_ads_<address>`
(one per ADS1115 chip), `acq_poll` (polled drivers) and `actuate` (100 Hz) on
core 1. On the single-core chips
(S2, C3, C5, C6) all of them run on core 0, ordered by their priorities
([`src/app/tasks.hpp`](src/app/tasks.hpp)); the HX711 then holds the core for
its 70 µs read, which WiFi tolerates. All long-running tasks are
watched by the task watchdog: a task that hangs restarts the node (reset
reason `task_wdt`). The time limit is 10 s, except for `link` and `link_rx`,
which can legitimately wait longer (connecting and waiting for `welcome` take
up to 10 s each, a command or config change a few seconds): they have 60 s
each, and `link` 5 minutes while it closes a connection, which can wait until
TCP gives up when WiFi or the server has gone. They report to a timer
(`src/app/watchdog.cpp`) that feeds the task watchdog for them only while
they keep their own limit. Every hardware wait has a timeout. `acq_poll` polls without the lock that `actuate` and setpoints
take (it has its own, which a config change also takes before it stops a
driver), so a stuck sensor delays only the other polled sensors. A config
that keeps crashing the node is stopped by the boot-loop guard
([Safe mode](#safe-mode)).

## Protocol notes for the backend

These are the choices made where the protocol spec leaves room. The backend
should match them.

### Connection

* URL `ws://<host>:<port>/api/nodes/ws`, text frames with JSON only. `hello`
  advertises `"encodings": ["json"]`; a `welcome.encoding` other than `json`
  is logged and ignored. The server must not fragment a message over several
  WebSocket frames; messages up to 20 KiB are accepted. A message nested
  more than 16 levels deep or with more than 1024 values (objects, arrays,
  strings, numbers) is ignored before it is parsed, so that it cannot
  overflow the stack or use up the heap; a `config.set` with 16 components
  needs 6 levels and fewer than 300 values. A larger message is dropped whole.
* Discovery, one candidate per attempt: provisioned `server` → DHCP gateway
  (same port) → mDNS `windtunnel.local` (same port). Backoff after a failed
  attempt: 1, 2, 5, then every 10 s; after a session ends the first retry is
  after 1 s and starts again at the provisioned server.
* The client pings every 5 s and closes after 15 s without a pong; the node
  also closes after 15 s without any received frame (server pings count).
* After connecting the node sends `hello` and waits 10 s for `welcome`,
  otherwise it closes and retries.

### hello

As in the spec, with these details:

* `config_hash` is `null` when the node has no (valid) config. In
  [safe mode](#safe-mode) it is the hash of the stored config, which is not
  running.
* `fw.build` is the compile time as `YYYY-MM-DDTHH:MM:SSZ`; `fw.idf` e.g.
  `"v5.5.3"`; `fw.partition` `"ota_0"`/`"ota_1"`.
* `hw.chip` is the chip (`esp32`, `esp32s2`, `esp32s3`, `esp32c3`, `esp32c5`,
  `esp32c6`: the name of its image in the release), `hw.cores` its number of
  cores (1 or 2), `hw.rev` its major revision (3 for ESP32 v3.x); `hw.board`
  comes from Kconfig (e.g. `esp32-devkitc`, `esp32-s3-devkitc-1`).
* `reset_reason`: `poweron`, `external`, `software`, `panic`, `int_wdt`,
  `task_wdt`, `wdt`, `deepsleep`, `brownout`, `sdio`, `usb` (reset through
  the chip's own USB port, e.g. by esptool), `jtag`, `efuse`, `power_glitch`,
  `cpu_lockup`, `unknown`.
* `time_synced` is true only after an SNTP sync.

### welcome

* `server_time_us` sets the node clock if SNTP has not synced yet (so sample
  timestamps are plausible right away; `state.time_source` is then
  `"welcome"`). SNTP then runs against the same host, re-syncing every 10 min.
  The first SNTP result steps the clock. After that, a correction under
  100 ms is slewed (the clock runs up to 1/64 faster or slower until it is
  right), so sample timestamps never jump or go backwards; a larger one steps
  the clock at once. `time_offset_us` is the
  last correction.
* `adopted`: an un-adopted node keeps running but sends **no `data`**. A
  `config.set` also marks the node adopted for the rest of the connection, so
  adoption does not need a reconnect.
* `need_catalog: true` → event `catalog` (below), before the config is applied.
* `config` (object or null) → validate, store, apply, then event
  `config.applied`. `welcome` also confirms a pending OTA image.
* `seq` of `data` restarts at 0 after each `welcome`, and samples acquired
  before it are discarded.

### Envelopes

```jsonc
{"t":"reply","re":42,"ok":true,"result":{...}}
{"t":"reply","re":42,"ok":false,"error":{"code":"invalid_config","msg":"aoa: pins.signal: ...","details":[...]}}
{"t":"event","kind":"ota.progress","ts":1796457600123456,"data":{...}}
```

* `error.details` is always an array (empty when there is nothing per
  component). Config issues are `{"component": "aoa" | null, "field": "pins.signal", "msg": "..."}`;
  `component` is `null` for the document itself and `"#<index>"` when the
  component has no valid id. `error.msg` summarises the first issue.
* A `cmd` without a numeric `id`, or a message with an unknown `t`, gets a
  `reply` with `"re": null` (or the message's `id` if it has one).
* Every event carries `ts` (Unix µs) and its payload in `data`.

### Events

| `kind` | `data` |
|---|---|
| `catalog` | `{"catalog_hash": "sha256:…", "drivers": [ …catalogue… ]}` |
| `config.applied` | ok: `{"ok": true, "config_hash", "changed", "warnings": [issues], "components": {status}}`; rejected: `{"ok": false, "error": {"code", "msg", "details"}}` |
| `component.error` | `{"component", "msg"}`, sent when a component goes from ok to error (recovery shows in `state`) |
| `actuator.failsafe` | `{"component", "action": "hold\|value\|disable", "reason": "timeout\|link_down", "value"?}` |
| `ota.progress` | `{"state": "start\|download\|verify\|done\|error", "bytes", "size", "pct", "msg"?}` |
| `log` | `{"level": "error\|warn\|info\|debug", "tag", "msg", "dropped"?}` (max 10/s; `dropped` counts lines lost since the last one) |

Events are only sent during a session (after `welcome`); others are dropped.
`config.applied` follows a config in `welcome`, and also a `config.set` that
changed or rejected the config (after its reply).

### state

Sent every 5 s and within 250 ms of a change, during a session:

```json
{"t":"state","ts":1796457600123456,"uptime_s":3600,"heap_free":180000,"heap_min":150000,
 "rssi":-55,"time_synced":true,"time_source":"sntp","time_offset_us":-1200,
 "config_hash":"sha256:…","adopted":true,"ota":"valid","problem":false,
 "components":{
   "drag":{"driver":"hx711","state":"ok","rates":{"raw":0.625}},
   "aoa":{"driver":"servo_pwm","state":"failsafe","lease":"failsafe","driving":true,"angle":7.5,"target":7.5},
   "pitot":{"driver":"sdp8xx","state":"error","error":"no valid reading from the sensor at 0x26 (ESP_FAIL)"}}}
```

Component `state`: `ok`, `error` (with `error`), `stopped`, `failsafe`
(actuator in failsafe). Actuators add `lease`: `idle` (no setpoint since
start), `active`, `failsafe`. A `note` says something about a component that
works, in plain words (a `bme280` that found a BMP280: "BMP280: no humidity
sensor"); an `ads1115` adds the `data_rate` it converts at (conversions per
second). `rates` gives the rate in Hz that each input
channel is guaranteed to send at, as configured (HX711: `rate_hz / avg`;
gpio_in: `1000 / report_ms`, changes come in addition); the server judges a
channel stale only after about three missed samples plus one batch. `problem` is true on any component error or
active failsafe, and in safe mode (the LED then shows short-long).

`safe_mode` is present only while the node is in [safe mode](#safe-mode)
(absent otherwise):

```json
"safe_mode":{"reason":"3 crashes in a row (panic)","crashes":3,"brownouts":0}
```

`reason` is a plain-words sentence for the UI, shown as it is. It names each
count that is not 0: the number of crashes in a row and the kinds seen among
them (`panic`, `task watchdog`, `interrupt watchdog`, `watchdog`), e.g.
`"4 crashes in a row (panic, task watchdog)"`, and the brownouts, e.g.
`"the node lost power 5 times in a row soon after starting (brownout)"`; both
are joined with `; `. `crashes` and `brownouts` are the counts (safe mode at
3 crashes or 5 brownouts). `components` is then `{}`.

### Config and config_hash

* Validation follows the spec; see [`src/core/config.cpp`](src/core/config.cpp).
  Rules beyond the spec: `schema` must be 1; `batch_ms` 20–1000 (default 100);
  `name` ≤ 64 chars; at most 16 components; `id` is 1–32 chars, a letter then
  letters/digits/`_` (no `.` or `-`: channels are `<node>.<id>.<channel>`, and formulas refer to them by name);
  unknown pins, params and `uses` keys are errors; unknown other fields are
  warnings; `version`, if given, must equal the driver's version; pins are
  checked against the node's chip ([pin rules](#pin-rules-per-chip));
  duplicate I²C address on one bus (two `gp8403` at one address are the
  chip's two outputs: they must use different `output`s and the same
  `range_v`); at most as many `i2c_bus` as the chip
  has I²C controllers, as many `servo_pwm` and `pwm_out` together as it has
  LED PWM channels, and as many different PWM frequencies as it has LED PWM
  timers (4; every servo runs at 50 Hz), as many `rgb_led` as it has RMT
  channels that can send, less one for an RGB status LED whose pin no
  component uses ([Supported chips](#supported-chips));
  a `pwm_out` frequency the chip cannot make (below 5 Hz on the S2, S3 and
  C3). Warnings: strapping pins, console
  pins, the status LED pin (the LED is then switched off), an actuator without
  `failsafe` (default `{"timeout_ms": 1000, "action": "hold"}`), HX711 `dout`
  on a pin without internal pull-up (ESP32 GPIO 34–39, ESP32-S2 GPIO 46: fit an
  external one).
* `failsafe` is only allowed on drivers with an output channel:
  `timeout_ms` 50–600000 (default 1000), `action` `hold|value|disable`,
  `value` required for `value` (servo: within min_deg..max_deg; gpio_out: 0 or 1;
  pwm_out and gp8403: 0–100; rgb_led: 0–100, the brightness).
* **config_hash** = `"sha256:"` + hex SHA-256 of the **canonical JSON** of the
  config object as received:
  * object keys sorted (UTF-8 byte order = code point order), no whitespace;
  * numbers: whole numbers with |x| < 2^53 as integers (`100.0` → `100`), all
    others in the shortest form that round-trips (Python `repr(float)`, e.g.
    `9007199254740992.0`, `1e+16`). The node cannot tell a JSON integer from
    a float, so the hashes agree for such large numbers only when the server
    holds them as floats;
  * strings escaped like `json.dumps(..., ensure_ascii=False)`.

  In Python (see [`test_host/config_hash.py`](test_host/config_hash.py)):

  ```python
  def canon(o):
      if isinstance(o, float) and o.is_integer() and abs(o) < 2**53: return int(o)
      if isinstance(o, dict): return {k: canon(v) for k, v in o.items()}
      if isinstance(o, list): return [canon(v) for v in o]
      return o
  text = json.dumps(canon(cfg), sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
  config_hash = "sha256:" + hashlib.sha256(text.encode()).hexdigest()
  ```

  The node stores exactly this canonical text (max 8 KiB) as a blob in NVS
  `nvs`/`wt`/`config`; `config.get` returns it parsed, with the hash.
  Defaults are not filled into the stored config.
* Applying a config changes only what changed, without a reboot: a component
  whose own entry is unchanged (same id, driver, pins, params, `uses`,
  failsafe) keeps running, with its output, lease and samples, unless it uses
  a component that changed or `batch_ms` changed. The others are stopped
  (users before buses) and configured anew (buses first). A stopped
  component's pins are left floating, with no pull resistors. A config whose
  hash equals the running one is not re-applied (`changed: false`), except
  in safe mode (below). A valid config is stored before it is applied, so
  one that crashes the node while it is being applied is the one it boots
  with, and the boot-loop guard catches it. If a stored config no longer
  validates after a firmware update, the node reports `config_hash: null`, so
  the server sends it again and sees the errors.
* A component that validates but fails in hardware (sensor missing) is still
  part of the applied config: it shows `state: error` and its channels send
  `null` samples with a status.

### Safe mode

The node applies its stored config at boot, before WiFi. A config that
crashes the node later (a driver, an interrupt handler, a stack overflow, a
watchdog) would make it reboot for ever, and the server would never send
another one, because the hash still matches. A config whose servo or ESC
draws so much current at start-up that the supply voltage drops too low (a
brownout) loops the same way. So the node counts crashes and brownouts in a
row, each on its own, in RTC memory that survives a reset (checked with a
magic value, so the garbage after power-on reads as 0). ESP-IDF restarts the
chip by software after a brownout, so the memory survives that too.

| Reset (`reset_reason`) | Crashes | Brownouts |
|---|---|---|
| `panic` (exception, abort, stack overflow), `cpu_lockup`, `int_wdt`, `task_wdt`, `wdt` | + 1 | unchanged |
| `brownout`, `power_glitch` (C5/C6: the same kind of supply dip) | unchanged | + 1 |
| `poweron` (also the EN button and esptool), `external`, `usb`, `jtag` (esptool through the chip's own USB port), `software` (OTA, `node.reboot`, `node.factory_reset`), `deepsleep` | back to 0 | back to 0 |
| anything else | unchanged | unchanged |

Both counts go back to 0 once the config has run **60 s with a session to
the server that has lasted at least 30 s** (so a crash that only shows once
data flows is still counted), or 10 minutes without a server; and whenever
a config from the server is applied. A single brownout may just be a weak
supply, so brownouts have a higher limit than crashes.

After **3 crashes in a row**, or **5 brownouts in a row**, the node boots in
safe mode:

* The stored config is **not applied** (no components; its pins are released at boot, so no output stays driven, see below)
  and **stays in NVS** unchanged.
* The node connects as usual and reports `state.safe_mode`; `problem` is
  true and the LED shows short-long.
* `hello`, `state` and `config.get` report the **stored** config and its
  hash. The server therefore sees the hash it expects and does not send the
  same config straight back into the crash.
* Safe mode ends when a config from the server is applied: `config.set`
  with a changed config (the operator fixes it on the Nodes screen), a
  `welcome` that carries a different config (it was changed on the server
  meanwhile), or `config.set` with the **same** config (the operator retries
  it, e.g. after fixing the wiring; it is applied although its hash is the
  same, `changed: true`). The counts then start from 0, so a config that
  still crashes brings the node back to safe mode after 3 more crashes (or
  5 more brownouts). A
  `welcome` that carries the same config as the stored one does not end
  safe mode (`changed: false`).
* A restart (`node.reboot`, power cycle) also leaves safe mode and retries
  the stored config. A crash or brownout while in safe mode (not caused by
  the config) keeps it in safe mode and counts on.
* **Outputs after a crash.** A crash restart (`esp_restart`) resets only a
  few peripherals: the LED PWM keeps sending a servo's last pulse (and a
  PWM output its duty) and a GPIO output keeps its level. So at every boot the pins the stored config names
  are released first (output off, no pulls), before the config is applied or
  safe mode is entered; a component then takes its pins again.
* A config that cannot be **stored** (NVS full, flash error) is not applied
  either (`config.applied` reports the error): the node would boot the old
  one and get this one sent again with every `welcome`, a loop the guard
  would never see.

### Pin rules per chip

A config's pins are checked against the table of the node's chip
([`src/core/board.cpp`](src/core/board.cpp), from the ESP-IDF chip headers
and the datasheets). Pins that some module variants wire to flash or PSRAM
are refused on every variant, so a config that works on one board works on
all boards with that chip.

| Chip | Refused (any use) | Refused as input (boot mode) | Refused as input/io (flash voltage) | Input-only | Warnings: strapping / console |
|---|---|---|---|---|---|
| ESP32 | 6–11 (flash), 37, 38 (not on WROOM-32) | 0 | 12 | 34–39 (no pulls) | 0, 2, 5, 12, 15 / 1, 3; 16, 17 (wired inside WROVER and PICO modules) |
| ESP32-S2 | 27–32 (flash), 26 (PSRAM on WROVER) | 0 | 45 | 46 (no pulls) | 0, 45, 46 / 43, 44; 19, 20 (USB) |
| ESP32-S3 | 26–32 (flash, PSRAM), 33–37 (octal PSRAM or flash on N8R8, N16R8 and similar), 19, 20 (USB) | 0 | 45 | – | 0, 3, 45, 46 / 43, 44; 47, 48 (1.8 V on the "V" modules) |
| ESP32-C3 | 11 (flash supply), 12–17 (flash), 18, 19 (USB) | 9 | – | – | 2, 8, 9 / 20, 21 |
| ESP32-C5 | 15–22 (flash, PSRAM), 13, 14 (USB) | 28 | – | – | 2, 3, 7, 25–28 / 11, 12 |
| ESP32-C6 | 24–30 (flash), 12, 13 (USB) | 9 | – | – | 4, 5, 8, 9, 15 / 16, 17 |

"Boot mode": a device holding the pin low while the node starts puts the chip
into download mode. "Flash voltage": a device or pull-up holding it high
selects 1.8 V for the flash, and the node does not start. An `io` pin (I²C)
may be a boot-mode pin: the pull-ups hold it high, the normal level. The USB
pins of the S3, C3, C5 and C6 are those of the port the node is flashed and
logs through; a device on them would cut it. `analog` pins must be on ADC1
(ADC2, where the chip has one, does not work while WiFi is on).

The tunnel's existing node templates use ESP32 pins; they are for ESP32
nodes. GPIO 16 and 17 of the classic ESP32 are only a warning, not refused:
the tunnel's nodes (WROOM-32) use them, while WROVER modules and PICO boards
wire them to PSRAM or flash.

`hello` reports what this table allows (`hw.pins`: the GPIOs each role may
use, and the remarks with their pins), so the setup screen offers exactly
those pins for the node's chip.

### Catalogue

Shape as in the spec, plus:

* pin `role`: `input`, `output`, `io` (bidirectional/open-drain, e.g. I²C;
  needs an output-capable pin) or `analog` (ADC1 pin). The catalogue is the
  same on every chip; which pins fit a role depends on the chip
  ([pin rules](#pin-rules-per-chip));
* `uses`: `[{"name": "bus", "driver": "i2c_bus", "required": true}]`, present
  only on drivers that reference another component;
* param/arg `type`: `int`, `float`, `bool`, `enum` (`values` are numbers or
  strings), `string` (with `max_len`); `int`/`float` always have `min`, `max`;
* output channels (`dir: "out"`) have no `nominal_rate_hz`; for inputs it is
  the rate with default params;
* `actions[].args` use the param shape; actions without args have `"args": []`.
* `catalog_hash` = `"sha256:"` + SHA-256 of the exact `drivers` array bytes as
  sent; treat it as an opaque cache key.

### Data

```json
{"t":"data","seq":0,"t0":1796457600000000,
 "ch":{"lift_front.raw":{"dt":[0,100012,200009],"v":[81234,81240.5,null],"st":[0,0,2]},
       "drag.raw":{"dt":[3100,103110],"v":[-4410,-4402]}},"drops":0}
```

* Sent every `batch_ms`, or earlier when a channel buffer is ¾ full; only in
  a session and when adopted. Channels without new samples are left out;
  a batch without samples is not sent (unless `drops` > 0, then with `"ch": {}`).
* `t0` = the earliest sample time in that message; `dt` are integers ≥ 0 (µs).
* `v`: float32 values in the shortest round-trip decimal form (integers
  without a fraction); `null` = no valid value.
* `st` is omitted when every sample in that channel is 0.
* Messages are ≤ 16 KiB; a larger batch is split into several messages with
  consecutive `seq`; `drops` is in the first of them.
* While the link is slow (a send had to wait more than 0.2 s for room in the
  TCP send buffer, within the last second), data messages are skipped rather
  than queued behind it: their `seq` is missing, which the server counts as
  dropped batches. Other messages wait, at most about 6 s per message; one
  that cannot be sent completely in that time closes the connection.
* `drops`: samples lost to full buffers since the previous batch.
* A sample is timestamped at the middle of the time it measured, so channels
  from different sensors line up: an `sdp8xx` reading with averaging at the
  middle of the time since the previous reading (the sensor averages over
  it), an `hx711` sample at the middle of its `avg` conversions, 2 conversion
  periods (2/`rate_hz`) before their data-ready: its filter settles in 4
  periods, so it weighs the input around 2 periods back (not yet checked
  with a step test on the bench), an `adc`
  sample at the middle of its `avg` back-to-back conversions. Other samples
  are timestamped when they are read.

### set

* `{"t":"set","v":{"aoa.angle":7.5}}`: keys are `<component>.<channel>` of an
  output channel; values are numbers. Unknown keys are ignored (rate-limited
  log line).
* Every `set` message (including `{}`) renews the lease of all actuators that
  are active. An actuator in failsafe only resumes with a `set` that carries
  a value for it.
* `set` counts only within a session. One that arrives before the node has
  handled `welcome` (the server sends them right behind it after a
  reconnect) is ignored; the next one is applied like any other, so a servo
  that held its position in failsafe moves on rate-limited.
* Limits are applied on the node: servo angles are clamped to
  min_deg..max_deg and rate-limited by `max_rate_deg_s`; gpio_out treats
  values ≥ 0.5 as 1; pwm_out and gp8403 clamp to 0–100 % and fade at
  `max_rate_pct_s`; rgb_led clamps `level` and `sat` to 0–100 % and wraps
  `hue` into 0–360° (360 is 0, −90 is 270). A value that is not a number is
  refused.
* A servo is not driven (no pulses) after start until its first setpoint; the
  first setpoint is applied directly (the real position is unknown), later
  ones are rate-limited. Failsafe `disable` stops the pulses again. A servo
  keeps driving across a config change that leaves its own entry unchanged;
  one whose entry changed starts again undriven.
* A PWM output (`pwm_out`) runs at `initial` from start until its first
  setpoint. 0 % and 100 % are steady levels without pulses. Failsafe
  `disable` stops the pulses and lets the pin float (high impedance, like
  gpio_out), so a pull resistor decides the level; the next setpoint fades up
  from 0 %.
* An analogue output (`gp8403`) is set to `initial` at start, before the
  first setpoint. Failsafe `value` goes to the value (faded like a
  setpoint; at once with `max_rate_pct_s` 0), `disable` sets 0 V at once;
  the next setpoint fades up from 0 %. When the component stops (removed or
  changed by a new config, or the node stopping its components) the output
  is set to 0 V first. The chip itself is not reset when the node restarts,
  so at every boot, before the stored config is checked (and also when it
  is then not applied: safe mode, a config this firmware refuses), every
  `gp8403` output the stored config names is set to 0 V (see **gp8403**
  below).
* RGB LEDs (`rgb_led`) show white at `initial` from start until the first
  setpoint; every change shows at once, without a fade. Failsafe `hold` keeps
  the colour, `value` sets the brightness (`level`) and keeps hue and
  saturation, `disable` turns the LEDs off (black) but keeps driving the data
  line low (a floating data line can make the LEDs show noise as colours);
  the next setpoint, for any of the three, turns them on again.
* The commanded value is reported as input channel `aoa.angle_cmd` at 10 Hz
  (`gpio_out`: `state_cmd` on change and every 1 s; `pwm_out`: `duty_cmd` on
  change, at most every 100 ms while it fades, and every 1 s; `gp8403`:
  `level_cmd` likewise, the level the chip took; `rgb_led`:
  `level_cmd`, `hue_cmd` and `sat_cmd`, each on change and every 1 s); `null`
  while the output is not driven (`rgb_led`: `level_cmd` while failsafe
  `disable` has turned the LEDs off; `gp8403`: while its writes fail).

### Commands

| `op` | `args` | `result` |
|---|---|---|
| `node.info` | – | `hello` fields (without `t`, `token`) + `uptime_s`, `heap_free`, `heap_min`, `rssi`, `ip`, `ssid`, `server`, `adopted`, `name` (from welcome), `log_level`, `time{source,last_offset_us,last_sync_us,now_us}`, `partitions{running,boot,next_update,ota_state,slot_size}` |
| `node.reboot` | `{delay_ms=500}` (0–60000) | `{}`, then reboot |
| `node.identify` | `{seconds=10}` (0–600; 0 stops) | `{}` |
| `node.factory_reset` | `{keep_provisioning=true}` | `{"kept_provisioning", "rebooting": true}`; erases the config (and `prov` if false), then reboots |
| `config.get` | – | `{"config": {…} \| null, "config_hash": "sha256:…" \| null}` |
| `config.set` | `{config}` | `{"config_hash", "changed", "warnings": [issues], "components": {status}}`; errors: `invalid_config` with `details` |
| `catalog.get` | – | `{"catalog_hash", "drivers": […]}` |
| `component.action` | `{component, action, args}` | driver-specific, e.g. scan `{"addresses": [38]}`; unknown component `invalid_args`, unknown action `unsupported` |
| `ota.start` | `{url, sha256, size, version}` | see OTA |
| `wifi.set` | `{ssid, psk, server?}` | `{"revert_after_s": 60}` |
| `log.level` | `{level}`: `none\|error\|warn\|info\|debug` (default `warn`); `debug` also shows debug lines on the serial console | `{"level"}` |

Unknown `op` → `unsupported`. While an OTA update runs, `config.set`,
`component.action`, `ota.start`, `wifi.set`, `node.reboot` and
`node.factory_reset` answer `busy`. Commands are handled one at a time in
arrival order.

A reply goes back only on the connection its command came on, because the
server numbers commands per connection (from 1 again after a reconnect). A
command still waiting when its connection closes is dropped unhandled, and a
reply whose connection has closed (for example `ota.start` finishing after a
reconnect) is not sent.

### OTA

1. `ota.start {url, sha256, size, version}`. `url` may be absolute
   (`http://…`) or a path (`/firmware/node-1.0.1.bin`, fetched from the
   server the node is connected to). `sha256` is 64 hex digits (a `sha256:`
   prefix is accepted) of the whole `.bin` file; `size` its length in bytes
   (≤ slot size, 1.75 MiB).
2. The node downloads into the inactive slot with `esp_https_ota`, sends
   `ota.progress` every 5 % (or 2 s), checks the HTTP length and the
   downloaded length against `size`, then reads the slot back and compares
   its SHA-256 with `sha256` (`state: verify`).
3. **The reply comes at the end**: `ok: true` with
   `{"version", "bytes", "rebooting": true}` once the image is written,
   verified and selected, then the node reboots after 1 s. On failure:
   `ok: false` (`invalid_args` for size/hash mismatch, `hw_error` for
   download/flash errors) plus `ota.progress` `state: error`; the old firmware
   keeps running. The backend's timeout for `ota.start` must therefore be long
   (minutes); progress events show it is alive.
4. The new image boots pending verification. It marks itself valid once it
   has kept a session (`welcome` received, connection open) for 45 s without
   a restart; if that has not happened 150 s after start, it reboots and the
   bootloader rolls back. A crash or reset before then also rolls back, so an
   image that connects but crashes soon after does not stay.
   `state.ota` / `node.info.partitions.ota_state` show `pending_verify` until
   then (a node that has just come back with the new version is not yet
   confirmed).

### wifi.set

The new `ssid`/`psk`/`server` (server optional: keeps the current one) are
staged in the `prov` partition, the reply is sent, and the node reconnects
with them. If it gets a `welcome` within 60 s, they become permanent;
otherwise (also across a reboot) they are dropped and the node goes back to
the old network.

### Status LED

Set in menuconfig (*Windtunnel node* → *Status LED*): a plain LED on a GPIO,
an addressable RGB LED (WS2812, as on Espressif's S2/S3/C3/C5/C6 boards,
sent by the RMT with the same code as `rgb_led`), or none. The
defaults per chip are in [Supported chips](#supported-chips). A plain LED
shows the blink pattern, an RGB LED the same pattern in a colour (dimmed; a
WS2812 at full power is glaring):

| Pattern | Colour | Meaning |
|---|---|---|
| Fast blink (100/100 ms) | blue | Connecting to WiFi, or not provisioned |
| Double blink | yellow | WiFi OK, server not connected |
| Short flash every 2 s | green | Connected, adopted, running |
| Solid | cyan | Connected, not adopted |
| Rapid flash (50/50 ms) | bright white | `node.identify` |
| Short-long | red | Component error, failsafe active, or safe mode |

A config may use the LED's pin for a component (with a warning): the LED is
then switched off and its pin released (an RGB LED is set dark first, since
a WS2812 keeps its colour), and taken back when the pin is free again. So
the board's own RGB LED can be an `rgb_led` component: put it on the status
LED's pin (ESP32-S3-DevKitC-1: GPIO 38 on board version 1.1, 48 on 1.0;
ESP32-C3-DevKitM-1 and ESP32-C6-DevKitC-1: GPIO 8; ESP32-C5-DevKitC-1:
GPIO 27).

## Drivers

Channels are `<component id>.<channel>`. Values are raw sensor units.

| Driver | Pins | Params (default) | Channels | Actions |
|---|---|---|---|---|
| `i2c_bus` | `sda`, `scl` (io) | `freq_hz` 10k–1M (400000), `pullup` (true) | – | `scan` |
| `sdp8xx` | – (`uses.bus`) | `address` 37/38 = 0x25/0x26 (37), `rate_hz` 1–500 (100), `averaging` (true) | `dp` Pa, `temp` degC | – |
| `ads1115` | – (`uses.bus`) | `address` 72–75 = 0x48–0x4B (72), `input` a0/a1/a2/a3 (against GND), a0-a1/a0-a3/a1-a3/a2-a3 (difference) (a0), `range_v` 6.144/4.096/2.048/1.024/0.512/0.256 (4.096), `rate_hz` 1–250 (10), `avg` 1–64 (1) | `mv` mV | – |
| `bme280` | – (`uses.bus`) | `address` 118/119 = 0x76/0x77 (118), `rate_hz` 1–50 (10), `filter` 0/2/4/8/16 (4) | `pressure` hPa, `temp` degC, `humidity` % | – |
| `as5600` | – (`uses.bus`) | `address` 54/64 = 0x36 (AS5600)/0x40 (AS5600L) (54), `rate_hz` 1–200 (50), `zero_deg` ±360 (0), `invert` (false), `avg` 1–64 (1) | `angle` deg, `raw` deg | – |
| `hx711` | `dout` (input), `sck` (output) | `gain` 128/64/32 (128), `avg` 1–64 (1), `rate_hz` 10/80 (10) | `raw` counts | – |
| `servo_pwm` | `signal` (output) | `min_us`/`max_us` 500–2500 (1000/2000), `min_deg`/`max_deg` ±360 (−45/45), `max_rate_deg_s` 0–1000, 0 = none (30) | out `angle` deg, in `angle_cmd` deg | – |
| `gpio_in` | `pin` (input) | `pull` none/up/down (none), `invert`, `debounce_ms` 0–1000 (10), `poll_hz` 1–1000 (100), `report_ms` 100–60000 (1000) | `state` 0/1 | – |
| `pulse_counter` | `pin` (input) | `edge` rising/falling (rising), `pull` up/down/none (up), `pulses_per_rev` 1–1000 (1), `min_gap_us` 0–100000 (20, well below the 50 µs between pulses at 20 kHz, as the interrupt's own timing varies), `timeout_ms` 100–60000 (2000), `rate_hz` 1–100 (10) | `rpm` rpm | – |
| `gpio_out` | `pin` (output) | `initial` (false), `invert`, `open_drain` | out `state`, in `state_cmd` | – |
| `pwm_out` | `pin` (output) | `freq_hz` 1–40000 (1000), `invert`, `initial` 0–100 % (0), `max_rate_pct_s` 0–10000, 0 = at once (0) | out `duty` %, in `duty_cmd` % | – |
| `gp8403` | – (`uses.bus`) | `address` 88–95 = 0x58–0x5F (88), `output` 0/1 (0), `range_v` 10/5 (10), `initial` 0–100 % (0), `max_rate_pct_s` 0–10000, 0 = at once (0) | out `level` % (of the range), in `level_cmd` % | – |
| `rgb_led` | `data` (output) | `count` 1–300 (1), `order` grb/rgb/brg/rbg/gbr/bgr (grb), `limit_pct` 1–100 (100), `initial` 0–100 % (0) | out `level` %, `hue` deg, `sat` %; in `level_cmd` %, `hue_cmd` deg, `sat_cmd` % | – |
| `adc` | `pin` (analog, ADC1) | `atten` 0/2.5/6/12 dB (12), `rate_hz` 1–1000 (10), `avg` 1–64 (4) | `raw` counts, `mv` mV | – |
| `sim` | – | `waveform` sine/step/noise, `rate_hz` (10), `amplitude` (1), `offset` (0), `period_s` (10), `noise` (0) | `value` (every sample `st` = 1) | – |

Driver behaviour:

* **sdp8xx**: continuous differential-pressure mode (0x3615 with averaging,
  0x361E without), read every 1/`rate_hz`; `dp` = raw / scale factor, `temp`
  = raw / 200. A failing sensor is handled as every I²C sensor is (below),
  restarting the measurement at each try. The `i2c.master` log tag is silenced so a stuck
  bus does not flood the serial console.
* **I²C sensors** (`sdp8xx`, `ads1115`, `bme280`, `as5600`) share how they
  fail: a bad read gives `null` with `st` 2 (the bus is stuck) or 3 (the
  chip does not answer, sends no reading or garbled data), told apart by an
  address probe; after 10 bad reads in a row the component reports the error
  in plain words and the chip is tried only once a second (an SDP8xx or
  BME280 set up again each time) until a good reading comes back, the reads
  in between giving `null` without touching the bus. A chip missing at start is reported at once.
  Each address on a bus belongs to one device; only `ads1115` inputs share
  one (they are inputs of the same chip), and the two `gp8403` outputs of a
  chip.
* **ads1115**: one component per input; the components at one address are
  inputs of one chip. Every conversion is a single shot: write the config
  word (input, range, data rate, start), wait, read the config back (done,
  and the chip still has the settings), read the result. One task per chip
  (`acq_ads_<address>`) runs all conversions of its inputs one after the
  other, so they never interleave; it holds the chip, not the bus, and other
  devices on the bus are read in the meantime. An esp_timer ends each wait.
  The task interleaves the conversions of the inputs one by one: of the
  samples due, the one that must be done soonest converts next, so a fast
  input never waits for all the `avg` conversions of a slow one. Each input
  converts at the slowest data rate (8–860 per second; slower is less noisy)
  at which its `avg` conversions take at most an eighth of its own sample
  period and one conversion at most an eighth of the shortest sample period
  on its chip, or at 860 (its `data_rate` in the component's state). The node
  refuses a config whose inputs on one
  chip together need more than 90 % of the chip's time (each conversion
  counted with its wait, 10 % for a slow chip clock, and its three transfers
  at the bus clock). At 400 kHz that is four inputs at 100 Hz, or eight at
  10 Hz. All devices on one bus together may keep it busy at most 60 % of
  the time (counted in clock cycles: 9 a byte; the error is on the bus's
  `freq_hz`); long reads get a timeout
  that grows with their length and the bus clock. `mv` = the mean of `avg` conversions × `range_v` / 32768, signed for
  a difference, stamped at the middle of the conversions; the ends of the
  scale (±32767 counts) are sent with `st` 5.
* **bme280**: normal mode: the chip measures on its own and a read takes its
  latest result, so a read never waits. Pressure is oversampled ×16 up to
  21 readings per second, ×8 up to 38, ×4 above (temperature ×2 at ×16
  pressure, otherwise ×1; humidity ×1), with the longest standby time that
  still gives a new result for every reading; `filter` is the chip's IIR
  filter. Bosch's compensation formulas (double precision) turn the readings
  into hPa, degC and % relative humidity; the calibration is read at set-up.
  Every read also reads the chip's settings back, and a chip that restarted
  (a power dip puts it to sleep) is set up again. The chip ID tells a BME280
  (0x60) from a BMP280 (0x58): a BMP280 sends no `humidity` samples and its
  state has `"note": "BMP280: no humidity sensor"`; any other chip is an
  error.
* **as5600**: reads the magnet status, then `avg` raw angles back to back
  (they hold up the other polled sensors, an SDP8xx at 100 Hz among them:
  one sample may take at most 2 ms at the bus clock, so `avg` up to 3 at
  100 kHz or 11 at 400 kHz, and all AS5600s of a node together at most a
  tenth of the polling time), averaged across the 0/360 wrap (359° and 1°
  average to 0°), stamped at their middle. `raw` = the sensor's own reading,
  0–360°; `angle` = (`raw` − `zero_deg`) × (−1 with `invert`), wrapped into
  −180…180°. No magnet gives `null` with `st` 3; a field too weak or too
  strong gives the angle with `st` 4. Each is the component's error in plain
  words ("no magnet", "magnet too far", "magnet too close") until the magnet
  is right.
* **pulse_counter**: the speed of a shaft (the fan, from a hall or optical
  sensor) or of any pulse source (a vane anemometer, a flow meter) from the
  pulses on one pin. A GPIO interrupt on `edge` stamps each pulse
  (esp_timer, 1 µs) and counts it, unless it comes less than `min_gap_us`
  after the last counted one (a glitch filter against contact bounce and
  ringing; such edges are counted as `ignored` in the component's state,
  the counted ones as `pulses`). Each sample (every 1/`rate_hz`) takes the
  pulses since the one before: with n ≥ 2 of them, the frequency is
  (n − 1) / (time from the first to the last), not pulses per sample period,
  which would be too coarse at low speed. With fewer, it is the last
  interval (the edge before the last one to the last), as long as that
  interval is shorter than `timeout_ms`, so a slow shaft with one pulse every
  few samples still reads steadily; once no pulse has come for longer than
  that interval, the shaft is slower than it says, and the reading is one
  pulse in the time since the last one, so it falls off smoothly when the
  shaft stops. No pulse for `timeout_ms` reads 0, as does the first pulse
  after a stop. `rpm` = frequency × 60 / `pulses_per_rev`. A sample from
  new pulses is stamped at the middle of them (of the interval, with one
  pulse); one without a new pulse at the time it is taken, since it says
  what is known then; a sample is never stamped before the one before it.
  The slowest speed it reads is one pulse per `timeout_ms`: 30 rpm with one
  magnet and the default 2 s. Every edge is an interrupt of a few
  microseconds, so this is meant for up to about 20 kHz of pulses.
  `min_gap_us` decides only which edges count, not how many interrupts come:
  noise on the line (an open input, a cable beside the motor's power wiring)
  or a source far above 20 kHz could keep a core busy with interrupts alone,
  starve WiFi and trip the watchdog. So after more than 400 edges in 10 ms
  (twice 20 kHz, counted by the interrupt itself, so a sample taken late
  because another driver held the acquisition task does not matter), the
  interrupt switches itself off and
  the input pauses for 1 s (twice as long each time it happens again, up to
  30 s; back to 1 s once it ran without trouble as long as the last pause),
  with `null` samples (`st` 3) and the error "too many edges on GPIO n:
  electrical noise or more than 20000 pulses per second"; the error clears
  once the edges are few enough again. The GPIO interrupt service (shared
  with `hx711`) runs from IRAM on the acquisition core (core 1 on the
  ESP32 and S3), so pulses are counted also while the node writes its flash
  (a config being saved, a firmware update). On the ESP32, GPIO 36 and 39
  are refused: they see short false low pulses whenever the chip's ADC is on,
  which WiFi uses (errata 3.11).
* **hx711**: data-ready interrupt on DOUT (internal pull-up, so a missing
  module reads as timeout, not 0; pins without one, ESP32 GPIO 34–39 and
  ESP32-S2 GPIO 46, need an external one), 24 bits and the gain pulses per
  `gain` clocked out in one critical section (about
  70 µs, SCK high about 1 µs per bit) so a read never spans two conversions. No
  data-ready within max(100 ms, 3 periods) gives `null` with `st` 2 and a
  component error (after a 1 s start-up grace). DOUT still low after a read
  (shorted or unpowered module) gives `null` with `st` 3 and a component
  error, retried once per period; reads never come faster than 1.5 ×
  `rate_hz`. `raw` = counts (the mean of `avg` conversions); 0x7FFFFF/0x800000 are sent
  with `st` 5 (saturated). The first conversion after start is discarded.
* **adc**: ADC1 oneshot at the chip's full resolution (12 bit; 13 bit on the
  ESP32-S2), with the calibration the chip has: line fitting on the ESP32
  (`default_vref` 1100 mV when the eFuse has none) and S2, curve fitting on
  the S3, C3, C5 and C6. The highest raw value (4095; 8191 on the S2) is sent
  with `st` 5. The `mv` range of an attenuation differs a little per chip.
* **pwm_out**: LED PWM at `freq_hz` with the finest duty resolution that
  frequency allows, up to 14 bit (steps of 0.006 %; 10 bit at 40 kHz, and
  more than 14 only below 5 Hz, where the hardware needs them). Every LED PWM
  timer counts one 80 MHz clock (APB; PLL_F80M on the C5 and C6), so servos
  and PWM outputs of any frequency can run side by side. `invert` inverts the
  pin in the GPIO matrix, so an inverted output is high from the first moment.
* **gp8403**: the GP8403 2-output 12-bit DAC with 0–5 V or 0–10 V outputs
  (DFRobot DFR0971), e.g. the 0–10 V setpoint input of the fan's drive. One
  component per output (`output` 0 = VOUT0, 1 = VOUT1). Write-only: register
  0x01 sets the range of both outputs together (0x00 = 0–5 V, 0x11 =
  0–10 V), 0x02 (VOUT0) and 0x04 (VOUT1) take the 12-bit code shifted left
  by 4, low byte first; output = code / 4095 × range (as DFRobot's library and
  ESPHome's driver do). `level` 0–100 % of `range_v` gives code 0–4095
  (steps of 2.4 mV at 10 V). Faded on the actuator tick, written in the
  polling task (every 10 ms) when the code changes, so a stuck bus never
  holds up the actuators; the range and the value again once a second (in
  this order: the same range changes nothing, and a chip that lost power for
  a moment comes back at 0 V until the value comes). Where the chip's state
  is not known, at start and after failed writes, it is set in three steps:
  0 V, the range, the value, so a chip still at its other range (10 V where
  the config says 5) never shows twice the level. A failed write is tried
  again at the next poll; after 3 in a row the component reports the error
  ("no GP8403 answers at 0x58 (is it plugged in?)", the bus stuck),
  `level_cmd` is `null` with `st` 3 or 2, and the chip is tried every 200 ms
  until a write goes through. When the component stops, 0 V is tried 3
  times (each bounded by the transfer timeout, about 11 ms at 400 kHz), and
  a failure is logged. The chip's non-volatile store (its value at
  power-up) is never written. Its state has `level` (what the chip took,
  `null` while failing), `volts` and `target`. Counted on its bus as 100
  writes a second.
  **0 V at every boot:** the chip keeps its voltage while the node restarts
  (a crash, a watchdog, an update, `node.reboot`). So the first thing the
  node does with its stored config, before WiFi and before checking it
  (`config_service::boot`, right after the pins it names are released), is
  to write code 0 to every `gp8403` output it names: the bus pins and clock
  come from the config's `i2c_bus` (read leniently, so also from a config
  this firmware refuses, and also in safe mode); outputs whose bus is
  missing, or whose pins are not I²C pins on this chip, are left out
  (`core/gp8403.cpp`, host-tested). Only the data register is written, not
  the range nor the non-volatile store. Each bus has 100 ms: every output is
  tried once, and once more if that failed and time is left; an output
  reached after the bus has used up its time (a stuck bus times out every
  write) is skipped. So a stuck bus or a missing chip delays the boot by
  about 0.1 s a bus at most; a failure ("could not set 0 V") and a skipped
  output ("skipped: the bus used up its 100 ms") are logged, and the boot
  goes on. The log line "GP8403 outputs done … ms after
  start" says when. From the reset that is the boot itself, roughly 0.3–0.5
  s (bootloader, which checks the image, then the app's start), and after a
  crash also the panic handler and the core dump written to flash, about
  1–2 s in all. Then, unless in safe mode, the component starts at
  `initial`.
  **Never left behind:** a new config that no longer names an output (it
  was removed, or moved to another address, output or bus) would leave it
  out of the next boot's pass. So before such a config is stored, each of
  those outputs is set to 0 V: by its running component
  (`off_before_removal`), or, with none running (safe mode), through a bus
  of the node's own as at boot, unless a running component uses those pins.
  `config.clear` does the same for all of them before it erases the config.
  An output whose 0 V write fails there (the chip unplugged, a stuck bus,
  its pins in use) goes into a list in NVS (`dac_zero`: address, output,
  bus pins, clock, pull-ups) before the config is stored, so the config can
  still change while nothing is left that would never be reached. The boot
  pass sets the listed outputs to 0 V as well (same rules), and every config
  change tries them again; an entry leaves the list once set to 0 V, or
  once the stored config names that output again (its component then sets
  it). While the list is not empty, each entry is a config warning
  (`config_warnings` in `hello`, `warnings` of `config.set`): "GP8403 at
  0x58, output 0 (SDA 21 / SCL 22), removed from the config, could not be
  set to 0 V: it may still give a voltage. …". A factory reset keeps the
  list.
  A restart the node is told to make (`node.reboot`, `node.factory_reset`,
  the reboot after an update and the update's rollback, and the restart
  when no network socket is left) stops every component first
  (`components::restart`), so the output is at 0 V at once, not only after
  the boot; should stopping hang, the node restarts 2 s later anyway.
* **rgb_led**: WS2812, WS2812B and SK6812 (RGB) LEDs on one data line, sent
  by an RMT channel at 0.1 µs steps (a 0 bit 0.3 µs high and 0.9 µs low, a 1
  bit 0.9 µs high and 0.3 µs low, then 280 µs low so the LEDs take the
  frame). Every LED of the strip shows the same colour: hue and saturation at
  full value, times `level` and `limit_pct`, then a brightness curve (each
  colour to the power of 2.2, so 50 % looks about half as bright), rounded
  to 0–255; when that would turn a lit strip fully dark, its brightest
  colours get 1, so a low setting still glows. The three bytes go out in
  `order`. A frame is sent when the colour changes, and once a second anyway
  (an LED that caught a glitch, or a strip plugged in later, catches up; 300
  LEDs take 9 ms). Sending never waits: while a frame is still going out, the
  next actuator tick (10 ms) tries again. Each LED draws up to about 60 mA at
  full white, so a long strip needs its own 5 V supply (common ground with
  the node; the node's 3.3 V data line usually works, a level shifter such as
  a 74AHCT125 helps when it does not); `limit_pct` caps the brightness, and
  with it the current. The
  RMT refills its small buffer from an interrupt while a long strip is sent;
  if WiFi delays that interrupt, a frame can come out garbled, and the
  resend a second later puts it right.
* Nodes report raw values only. Zero, tare and every other calibration are data
  on the server (versioned, with their measurement points), so there is one
  place that defines what a raw value means.

### Wiring the I²C sensors

* The ESP32's pins take 3.3 V at most, so I²C devices run at 3.3 V: their
  SDA and SCL pull-ups go to 3.3 V. Power the ADS1115 and the BME280 (and the
  AS5600) from the node's 3.3 V.
* An ADS1115 input must never go above the ADS1115's own supply voltage,
  whatever `range_v` says: at 3.3 V that is 3.3 V. The XGZP6847A pressure
  sensors run from 5 V and put out 0.5–4.5 V, which is too much. Either put a
  voltage divider in front of each input (for example 10 kOhm from the
  sensor to the input and 20 kOhm from the input to GND, which makes
  0.33–3.0 V, read with `range_v` 4.096; the node sends the divided voltage,
  so the channel's calibration on the server includes the divider), or run
  the ADS1115 from 5 V, but then only with an I²C level shifter between it
  and the ESP32 (otherwise its SDA and SCL are pulled up to 5 V, which
  damages the ESP32's pins).
* Several ADS1115s on one bus need different addresses: tie each one's ADDR
  pin to GND, VDD, SDA or SCL.
* The AS5600 needs a diametrically magnetised magnet centred over the chip,
  about 0.5–3 mm away; `raw` with the model at 0° is the `zero_deg` to set.

### Wiring a pulse sensor

* The pin takes 3.3 V logic only. A sensor that puts out 5–24 V (many
  industrial proximity and hall sensors do) needs a voltage divider (for
  example 10 kOhm from the sensor to the pin and 3.3 kOhm from the pin to
  GND for 12 V) or, better near the fan's drive, an optocoupler (a PC817
  with its LED driven by the sensor through a resistor, its transistor
  pulling the pin to GND, `pull` up; it turns the signal over, so the start
  of a pulse is then a falling edge).
* A hall switch with an open-collector output, such as the A3144: power it
  from 5 V (it needs at least 4.5 V), its output straight to the pin with
  `pull` up (the output only pulls to GND, so it never puts 5 V on the
  pin). It switches
  when a magnet's south pole passes; one magnet on the shaft is
  `pulses_per_rev` 1, two opposite each other (balanced) 2. For long cables
  or a noisy place, add an external 4.7–10 kOhm pull-up to 3.3 V, since the
  internal one is weak (about 45 kOhm), and maybe 1–10 nF from the pin to
  GND.
* An optical (reflective) sensor such as a TCRT5000 module with a comparator
  output, against a strip of white tape or a mark on the shaft: power the
  module from 3.3 V so its output stays at 3.3 V; set its threshold so the
  mark gives a clean edge. A slotted (fork) sensor with a slotted disc works
  the same way, `pulses_per_rev` the number of slots.
* ESP32 GPIO 34–39 (and ESP32-S2 GPIO 46) have no internal pull resistors:
  use `pull` none and an external one there (of these, GPIO 36 and 39 of
  the ESP32 cannot count pulses at all, see above).
* Keep the signal wire away from the motor's power cables, or use shielded
  cable with the shield to GND at the node's end. If the reading jumps
  above the real speed from a few extra edges (bounce, ringing), raise
  `min_gap_us` (but keep it below the shortest real time between two
  pulses: 60 000 000 / (highest rpm × `pulses_per_rev`) microseconds);
  `ignored` in the component's state counts what it filters. It only
  decides what counts, not how many interrupts come: against real noise
  (the input pausing with "too many edges") only the wiring helps: shielded
  cable, a stronger pull-up, a small capacitor, an optocoupler.

## Not tested here

Built and host-tested only; nothing ran on an ESP32 yet, and none of the
S2, S3, C3, C5 and C6 builds. To check on each chip: that it boots and
connects (the C5 on the 2.4 GHz access point), the status LED (plain on the
ESP32, RGB colours on the DevKits, and that a component on the LED pin takes
it over and gives it back), the log on UART0 and on the chip's own USB port,
the pin table against the actual boards (especially the S3 module variants
and the S2's GPIO 46), the ADC calibration and its `mv` values, servo pulses
at 14-bit resolution, `rgb_led` (colours, `order`, a strip of many LEDs while
WiFi is busy, failsafe `disable`, the board's own RGB LED taken over from the
status LED and given back, and the status LED itself, now sent by the same
code), `gp8403` (0 V and full scale at both ranges and outputs, the two
outputs of one chip, a fade, failsafe `value` 0 and `disable`, the chip
unplugged and plugged in again, its voltage while the node restarts, and
which address each A0–A2 setting gives), `pwm_out` beside a servo (both on the 80 MHz clock;
the C5 and C6 count PLL_F80M where they took the crystal before) at 1 kHz,
25 kHz and the chip's lowest frequency, with 0 %, 100 %, `invert`, a fade
and failsafe `disable`, HX711 reads at 80 SPS on a single-core chip while WiFi
is busy, and that the boot-loop counts survive a brownout reset on every
chip. Also on hardware: WiFi/discovery/reconnect against the real backend, HX711 timing
(10 and 80 SPS), data-ready timeouts with a disconnected module and the
error with DOUT held low, pins floating after a component is removed, a servo
that keeps driving while another component's config changes, SDP810/811
readout on both addresses, servo pulses on a scope, ADC calibration values,
OTA download + rollback (power-cycle a pending image without a server, and
reset it within 45 s of its first session), `wifi.set` revert (also while the
node is still connecting), data during a WiFi stall of a few seconds (skipped
batches, no reconnect), the SDP8xx messages with the sensor unplugged and with
SDA held low, the ADS1115 (single-ended and differential inputs against a
known voltage, several inputs on one chip at their rates beside an SDP8xx at
100 Hz, the error with the chip unplugged and its recovery), the BME280
against a reference barometer, a BMP280 (no humidity, the note), a sensor
power-cycled while running, the AS5600's angle, zero and direction on the
model, and its magnet messages (no magnet, too far, too close), the
`pulse_counter` against a known speed (a signal generator from 1 Hz to
20 kHz, a hall sensor and an optical one on a shaft; the fall-off to 0 when
it stops, the glitch filter with a bouncing contact, how busy the node gets
at 20 kHz on a single-core chip, the pause with noise or a 100 kHz–1 MHz
signal, and counting through a config save and an update, also beside an
HX711), SNTP against
chrony on the Pi, and safe mode (that the
counts survive panic, watchdog and brownout resets, that `esp_reset_reason()`
reports them as expected, that a stored config which crashes the node
leads to safe mode after 3 crashes, and one that browns it out after 5
brownouts, e.g. with a bench supply turned down below the brownout level
for a moment, 2.43 V by default).
