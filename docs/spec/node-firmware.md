# Spec: node firmware

Status: **agreed draft** (decisions D21–D25, D28 in [06-decisions](../06-decisions.md)).

## Goals

* **One generic firmware image** for all nodes. What a node does is defined by its runtime config ([node-protocol](node-protocol.md#configuration-model)), not by compile-time options. This is ESPHome's idea of "flash once, configure later", but configured at runtime.
* Measurement **and** actuation (AoA servo and dimmable PWM outputs today; steppers and other actuators later).
* Over-the-air updates with rollback. USB is only needed for the first flash.
* Honest data, robust timing, and no blocking of the network stack by sensors, or the other way round.

## Platform

| Item | Choice |
|---|---|
| Framework | **ESP-IDF v5.x**, built with PlatformIO (`framework = espidf`) or the plain `idf.py` CMake build; CI uses the same toolchain. |
| Language | **C++17** (driver classes and registry). C APIs from IDF are used directly. |
| Target hardware | ESP32, ESP32-S2, ESP32-S3, ESP32-C3, ESP32-C5 and ESP32-C6, each with 4 MB flash or more (the chips with WiFi and enough memory; not the H2/P4, which have no WiFi, nor the C2). The same source is built once per chip; a pin table per chip decides which pins a config may use ([firmware README → Supported chips](../../firmware/README.md#supported-chips), [Pin rules per chip](../../firmware/README.md#pin-rules-per-chip)). `hello` reports the chip (`hw.chip`) and its number of cores (`hw.cores`); the server picks the image for that chip. |
| Libraries | IDF components only, plus managed components from the Espressif registry: `esp_websocket_client`, `mdns`, `led_strip` (RGB status LED). Drivers are our own code; small and testable. |

## Architecture

```
┌─────────────────────────────── node firmware ───────────────────────────────┐
│ app_main: init NVS → crash count → config → components → provisioning → net   │
│           → link   (the stored config runs before the network is up)          │
│                                                                              │
│  net       WiFi STA, reconnect, server discovery (prov host → DHCP gw → mDNS) │
│  timesync  SNTP against the server, sync status                               │
│  link      WebSocket client, envelope, req/reply dispatch, encoder JSON/CBOR  │
│  config    NVS store, hash, validation (pins, buses, params), apply/rollback  │
│  safe_mode crashes, brownouts in a row (RTC memory); after 3 / 5, no config   │
│  registry  driver catalogue + factory: driver name → class                    │
│  drivers/  hx711 · sdp8xx · ads1115 · bme280 · as5600 · i2c_bus · servo_pwm · │
│            gpio_in · pulse_counter · gpio_out · pwm_out · gp8403 · rgb_led ·  │
│            adc · sim · (stepper later)                                        │
│  sampler   per-channel lock-free ring buffers → batcher task → link           │
│  actuate   setpoint intake, limits, rate limits, failsafe timers              │
│  ota       esp_https_ota, verify, pending-verify confirm on welcome           │
│  status    LED patterns (plain or RGB LED), state snapshot, logs → link       │
└──────────────────────────────────────────────────────────────────────────────┘
```

### Tasks and timing

The cores below are those of the dual-core chips (ESP32, ESP32-S3). The
single-core chips (S2, C3, C5, C6) run every task on core 0; the priorities
then decide, with the WiFi and lwIP tasks above all of these. The HX711's
critical section of about 70 µs then also delays WiFi interrupts, at most
80 times a second per HX711, which WiFi tolerates.

| Task | Core | Priority | Notes |
|---|---|---|---|
| WiFi / lwIP / WebSocket client | 0 | IDF default | Network stack stays on core 0 (the lwIP task is pinned there) |
| `link_tx` (batcher + sender) | 0 | medium | Drains the ring buffers every `batch_ms` |
| `acq_<component>` per sampling driver | 1 | high | E.g. HX711: woken by the DOUT-low (data-ready) interrupt, clocks out the 24 bits and gain pulses in one critical section (about 70 µs, so a read never spans two conversions), then timestamps and pushes the sample |
| `acq_ads_<address>` per ADS1115 chip | 1 | high | Runs the conversions of all inputs on the chip one after the other (start, wait, read as one unit, so two inputs never interleave), waiting for each conversion in this task instead of in `acq_poll` |
| `acq_poll` | 1 | high | Shared task for polled drivers such as I²C sensors, on a periodic timer. It polls without holding the lock that `actuate` and setpoints use, so a slow or stuck sensor (an I²C timeout) never delays a setpoint, a keepalive or a failsafe check |
| `actuate` | 1 | high | Applies setpoints and rate limits at a fixed rate (100 Hz), runs failsafe timers |
| `status` | 0 | low | LED and periodic `state` |

* **Driver failures are contained.** A failing driver marks its samples invalid and reports `component.error`. It never blocks other tasks: every hardware wait has a timeout.
* **Watchdog.** The task watchdog is enabled for all long-running tasks; a hung task restarts the node. The limit is 10 s; the link and command tasks, which can legitimately wait longer (connecting, waiting for `welcome`, closing a connection to a server that has gone), have their own longer limits ([firmware README → Source layout](../../firmware/README.md#source-layout)).
* **Boot-loop guard.** The stored config is applied at boot, before the network. If it crashes the node again and again, the node would never reach the server for a new one. A config whose servo or ESC draws so much current at start-up that the node browns out loops the same way. So the node counts crashes (panic, watchdog) and brownouts in a row, each on its own, in RTC memory that survives a reset; power-on and deliberate restarts (OTA, `node.reboot`) reset both counts, and 60 s of stable running with a session (or 10 minutes without a server) clears them. After 3 crashes or 5 brownouts in a row (a single brownout may just be a weak supply) the node boots in **safe mode**: the stored config stays stored but is not applied, the node connects as usual and reports `state.safe_mode` with the hash of its stored config, so the server does not push the same config back. A `config.set` (also with the same config, as a retry) or a `welcome` with a different config ends safe mode; a `welcome` with the same config does not ([node-protocol → Safe mode](node-protocol.md#safe-mode)). At every boot, the pins the stored config names are released first: a crash restart leaves the LED PWM and GPIO outputs running, and in safe mode no component would take them back.

### Driver interface (sketch)

```cpp
class Driver {
 public:
  virtual ~Driver() = default;
  virtual Result configure(const ComponentConfig& cfg, Resources& res) = 0;  // claim pins/buses, validate
  virtual Result start() = 0;
  virtual void stop() = 0;
  virtual Result action(std::string_view name, const Args& args) { return Result::unsupported(); }
  virtual void set(std::string_view channel, float value) {}                 // outputs only
  virtual ComponentStatus status() const = 0;
};
// Registered once: REGISTER_DRIVER("hx711", Hx711Driver, hx711_catalog_entry);
```

`Resources` hands out pins and buses and detects conflicts. The catalogue
entry is static data, and it is what the node reports to the server.

### Initial drivers

| Driver | Channels | Notes |
|---|---|---|
| `i2c_bus` | – | `i2c_master` bus: SDA/SCL, frequency. Other components reference it. |
| `sdp8xx` | `dp` (Pa), `temp` (°C) | Sensirion SDP8xx/3x, continuous mode with averaging. Address 0x25/0x26. Raw Δp only; zero offset and pitot calibration are applied on the Pi. |
| `ads1115` | `mv` (mV) | TI ADS1115 16-bit ADC, for analogue sensors such as the XGZP6847A pressure sensors. One component per input (one of four against GND, or the difference of two); the inputs at one address share the chip, whose conversions one task runs in turn. Range ±0.256–6.144 V, 1–250 samples per second, averaging. The node refuses inputs that together need more conversions than the chip can do. |
| `bme280` | `pressure` (hPa), `temp` (°C), `humidity` (%) | Bosch BME280 (or BMP280, without humidity) in normal mode with the IIR filter, Bosch's compensation formulas. For the air density. |
| `as5600` | `angle` (deg), `raw` (deg) | ams AS5600/AS5600L magnetic angle sensor: the model's real angle. `angle` = raw − `zero_deg` (optionally counted the other way), within ±180°; averaging across the 0/360 wrap. No magnet, or one too far or too close, is reported in plain words and flags the samples. |
| `hx711` | `raw` (counts) | Data-ready interrupt, gain 128/64/32, optional averaging. A missing DOUT edge gives a timeout status, not a hang. Raw counts; tare and scale are applied on the Pi. |
| `servo_pwm` | out `angle`, in `angle_cmd` | LEDC 50 Hz, µs↔deg mapping, limits, rate limit, failsafe |
| `gpio_in` / `gpio_out` | `state` | Pull-ups, debounce; outputs with failsafe |
| `pulse_counter` | `rpm` (rpm) | Rotation speed from pulses on one pin (the fan's shaft with a hall or optical sensor, a vane anemometer, a flow meter). A GPIO interrupt stamps each pulse on the chosen edge, with a glitch filter (`min_gap_us`); each sample is (n − 1) pulses over the time from the first to the last since the sample before, or the last interval at low speed, 0 after `timeout_ms` without a pulse. `pulses_per_rev` turns it into rpm. Samples are stamped at the middle of the pulses they average. For up to about 20 kHz of pulses: above twice that in any 10 ms (noise, or a faster source; counted by the interrupt itself, so a late sample does not matter) the input pauses for 1 s, doubling to 30 s, and says why, so the interrupts cannot starve the node. The GPIO interrupt service (shared with `hx711`) runs from IRAM on the acquisition core, so pulses also count during config saves and updates. Not on GPIO 36 or 39 of the ESP32, which see false edges while the ADC (WiFi) runs. |
| `pwm_out` | out `duty` (%), in `duty_cmd` (%) | LEDC at 1–40000 Hz, for an LED strip through a MOSFET or anything else driven by a duty cycle. Clamped to 0–100 %, optional fade (`max_rate_pct_s`), `invert`, failsafe |
| `gp8403` | out `level` (%), in `level_cmd` (%) | GP8403 2-output 12-bit DAC on I²C (DFRobot DFR0971), 0–10 V or 0–5 V: a clean analogue voltage, e.g. the fan drive's setpoint input. One component per output; the two outputs of one chip share its address and its range. Clamped to 0–100 % of the range, optional fade (`max_rate_pct_s`), failsafe (`disable`: 0 V); written from the polling task, so a stuck bus never holds up the actuators; set to 0 V when the component stops (also before every restart the node is told to make), before a config that no longer names the output is stored (one that cannot be set then is kept in a list in NVS, tried again at every boot and config change, and reported as a config warning until it is set), and at every boot, before WiFi and whether or not the stored config is applied (safe mode, refused), every output the stored config names (the chip keeps its voltage while the node restarts). Set in three steps (0 V, range, value) where its state is not known, so a chip at its other range never shows twice the level |
| `rgb_led` | out `level` (%), `hue` (°), `sat` (%); in `level_cmd`, `hue_cmd`, `sat_cmd` | Addressable RGB LEDs (WS2812, WS2812B, SK6812 RGB) on one data line, sent by the RMT; up to 300 LEDs, all the same colour. Brightness, hue and saturation; `order` of the colour bytes, `limit_pct` caps the brightness (and the current), a brightness curve (2.2) so 50 % looks half as bright. Changes show at once; failsafe `disable` turns the LEDs off and keeps the data line low |
| `adc` | `raw`, `mv` | Oneshot ADC with calibration (`adc_cali`) |
| `sim` | configurable | Sine/step/noise generator. Every sample is flagged `st=1`. For tests only. |
| `stepper` (later) | out `position`, in `position_cmd` | RMT/MCPWM step/dir, limit/home switch input, for an AoA stepper |
| `uart_lines` (later) | configurable | Generic serial-instrument reader: a line regex or a delimited-field mapping → channels. Bridges simple instruments without writing a new driver. |

`servo_pwm` and `pwm_out` share the chip's LED PWM (LEDC): each takes one
channel (8 on the ESP32, S2 and S3, 6 on the C3, C5 and C6), and outputs of the
same frequency share one of the 4 timers. All timers count one 80 MHz clock, so
any mix of frequencies works; the node refuses a config that needs more
channels or timers than the chip has.

Each `rgb_led` takes one of the chip's RMT channels that can send (8 on the
ESP32, 4 on the S2 and S3, 2 on the C3, C5 and C6); the RGB status LED takes
one too, unless a component uses its pin. The node refuses a config with more
`rgb_led` than are left.

New drivers are added by implementing the interface above and registering a
catalogue entry. The backend and UI need no changes to configure them (see
the modularity principle in [spec/README.md](README.md)). Instruments that
are not attached to a node use backend source adapters instead.

### Config templates for the existing hardware

These ship with the backend and are applied at adoption. Pins are taken from
the legacy firmware; they are ESP32 pins. On another chip (where the same GPIO
numbers may be flash or USB pins) a template brings its components, names and
settings without pins: the node starts empty, keeps the template's alias (so its
channels are named as the airspeed and balance expect), and Configure opens with
the components to choose the pins (kept as a draft until a configuration is
sent). A node's configuration can also be saved as a template (Configure → Save
as template) for further nodes; it is for the chip it was saved from in the same way (D56).

* **Pitot node:**
  * `i2c_bus` (SDA 16, SCL 5, 100 kHz: the ESP32's internal pull-ups are weak and the SDP811 has none, so faster edges are marginal on a cable);
  * `sdp8xx` at address 0x26 on that bus.

  Note: GPIO5 is a strapping pin. It works here, but new wiring should avoid it.
* **Force-balance node:** three `hx711` components (lift front, lift rear and drag; the mapping of pins 16/4, 17/5, 18/19 to cells is to be confirmed on the balance). An AoA servo can be added later on the same node with a separate servo power supply, because servo current spikes disturb the HX711.

## Flash layout (4 MB, every chip)

The same partition table on every chip; a chip with more flash uses the first
4 MB. Only the bootloader's offset differs: `0x1000` on the ESP32 and S2,
`0x0` on the S3, C3 and C6, `0x2000` on the C5 (always taken from the build's
`flasher_args.json`, which the release's `manifest.json` repeats per chip).

| Partition | Type | Offset | Size | Purpose |
|---|---|---|---|---|
| `nvs` | data/nvs | 0x9000 | 24 KiB | Config, runtime state |
| `otadata` | data/ota | 0xF000 | 8 KiB | Active slot selection |
| `phy_init` | data/phy | 0x11000 | 4 KiB | RF calibration |
| `ota_0` | app | 0x20000 | 1.75 MiB | Firmware slot A |
| `ota_1` | app | 0x1E0000 | 1.75 MiB | Firmware slot B |
| `prov` | data/nvs | 0x3A0000 | 24 KiB | **Provisioning**: SSID, PSK, server host, node token. Written at first flash, survives factory reset. |
| `coredump` | data/coredump | 0x3B0000 | 64 KiB | Crash dumps, retrievable for diagnostics |

The bootloader is built with `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`, and OTA
over plain HTTP is allowed (`CONFIG_ESP_HTTPS_OTA_ALLOW_HTTP`, local AP only).

## Onboarding a new node

1. In the UI, **Nodes → Add node**.
2. **Flash.** It writes the bootloader, partition table, app image and a **provisioning NVS image**. The backend generates that image with `esp-idf-nvs-partition-gen`; it holds the AP credentials, server host and node token.
   The node is plugged into the Pi: the backend lists the serial ports, detects the chip (esptool prints e.g. `Connected to ESP32-S3`; the chip key is that name in lower case without the dash, `esp32s3`) and flashes that chip's images from the release with `esptool`, at the offsets its `manifest.json` gives for that chip (first clearing the node's settings area, at a lower speed if the fast one fails). This works from any browser, including the touchscreen. **From a laptop** (D54): with the UI opened over `https://` in Chrome or Edge, the browser flashes a node plugged into the laptop itself (Web Serial, Espressif's esptool-js): it detects the chip the same way, then fetches that chip's images, the settings area cleared (0xFF) and a fresh provisioning image from `POST /api/nodes/flash-images` (admin PIN: the image holds the network passphrase and the node token).
3. The node boots, joins the AP, connects and sends `hello`. It appears as a **new node**.
4. The admin adopts it: they give it a name and choose a template (pitot, force balance, AoA servo, empty, or one saved from a node), or build a config in the generic form editor that is generated from the catalogue. A template made for another chip comes without pins, which are chosen right after.
5. From now on, firmware updates and config changes go over the air.

**Recovery.** A node that cannot join the network keeps retrying. To
re-provision it, plug it into the Pi and use "Re-flash / re-provision".
A fallback setup AP on the node is a possible later addition, not part of v1.

## Status LED

A plain LED on a GPIO (the ESP32 default: GPIO 2, as on many DevKitC-style
boards), the addressable RGB LED (WS2812) of Espressif's S2/S3/C3/C5/C6
DevKits, or none; chosen per build in menuconfig, with defaults per chip
([firmware README → Status LED](../../firmware/README.md#status-led)). The RGB
LED is sent by the same code as `rgb_led`; a config may make it an `rgb_led`
by using its pin, and the status LED then stays off. An RGB LED shows the
same patterns in a colour:

| Pattern | Colour (RGB LED) | Meaning |
|---|---|---|
| Fast blink | blue | Connecting to WiFi |
| Double blink | yellow | WiFi OK, server not connected |
| Slow pulse | green | Connected, adopted, running |
| Solid | cyan | Not adopted (new node) |
| Rapid flash | white | `node.identify` |
| Short-long | red | Error (component failure, failsafe active, or safe mode) |

## Testing

* Driver logic (scaling, validation, ring buffers, failsafe timers) is written in plain C++ and **unit-tested on the host**.
* Hardware-in-the-loop smoke tests run with the `sim` driver.
* A **simulated node in Python** speaks the same protocol, so the backend and UI can be developed and tested without any ESP32.
