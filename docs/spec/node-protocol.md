# Spec: node protocol (protocol version 1)

Status: **implemented** (decisions D21–D28 in [06-decisions](../06-decisions.md)). The firmware's exact choices
where this spec left room (canonical config hash, event payloads, OTA reply timing, catalogue additions) are
listed in [firmware/README.md → Protocol notes for the backend](../../firmware/README.md); the backend follows them.

This spec defines how sensor/actuator nodes (ESP32) talk to the backend. It
replaces the legacy UDP broadcast + UDP data + HTTP command protocol entirely.

## Principles

1. **The node connects to the server.** The link is one persistent WebSocket. The server never initiates connections and never needs node IP addresses.
2. **Bidirectional messages with request IDs.** Every command gets a reply. Unsolicited messages are events, state or data.
3. **The node sends raw, honest data.** Values are in sensor units, without calibration. Invalid samples are `null` with a status, never `0`. Simulated data exists only through the explicit `sim` driver and is flagged.
4. **Calibration, physics and control live on the Pi.** The node does acquisition, light filtering (averaging, decimation) and actuator execution with **node-side safety limits**.
5. **The node describes itself.** It reports its drivers, their parameters, channels and actions, so the backend and UI need no per-driver code to configure a node.

## Identity

| Field | Definition |
|---|---|
| `device_id` | `wt-` + the 12 lowercase hex digits of the factory base MAC (eFuse), e.g. `wt-246f28aabbcc`. It never changes. |
| `name` | Human-readable name assigned on the Pi (e.g. "Force balance"). Stored on the Pi, and mirrored in the node's config for its logs and LED. |
| `node_token` | Shared installation secret, written at provisioning time. A node must present it in `hello`. This is a guard against stray devices, not strong security. |

**Adoption.** A node with a valid token but an unknown `device_id` appears in
the UI as **"new node"**. It receives no config and its data is not recorded
until an admin adopts it, at which point the admin names it and assigns a
config or template.

## Transport

* WebSocket over plain HTTP: `ws://<server>/api/nodes/ws` (server discovery: see [network-and-time](network-and-time.md#server-endpoints-used-by-nodes)). Before connecting, the node checks the server with `GET /api/nodes/probe`, which answers `{"service":"windtunnel","proto":1}` without a PIN.
* **Text frames** carry JSON messages (UTF-8).
* **Binary frames** carry CBOR-encoded messages with the identical structure. They are optional and negotiated in `hello`/`welcome`. JSON is always supported.
* **Liveness:**
  * The server sends WebSocket **pings every 5 s**. Either side closes the link after **15 s** without traffic or pong.
  * The node reconnects with backoff: 1 s, 2 s, 5 s, then every 10 s.
  * Actuator failsafes ([below](#actuators-and-safety)) do not depend on reconnect timing.
* Maximum message size: 16 KiB. The node splits larger data batches.
* Messages to the node nest at most 16 levels deep and hold at most 1024 values; the node ignores larger ones before parsing them (a full config needs 6 levels and fewer than 300 values).

## Message envelope

Every message is an object with a type field `t`:

```jsonc
{ "t": "cmd", "id": 42, "op": "node.reboot", "args": {} }      // request (server → node)
{ "t": "reply", "re": 42, "ok": true, "result": {} }            // reply   (node → server)
{ "t": "reply", "re": 43, "ok": false,
  "error": { "code": "invalid_config", "msg": "pin 6 is reserved (flash)", "details": [] } }
```

| `t` | Direction | Purpose |
|---|---|---|
| `hello` | node → server | The first message after connecting: identity, versions, capabilities |
| `welcome` | server → node | Accepts the session: server time, adoption status, config to apply |
| `cmd` | server → node | Request. `id` is unique per connection, `op` selects the operation, `args` its parameters |
| `reply` | node → server | Response to a `cmd`. `re` = the command's `id`. Either `ok:true` with `result`, or `ok:false` with `error` |
| `data` | node → server | Batched samples (see [Data](#data)) |
| `set` | server → node | Actuator setpoints, fire-and-forget, high rate (see [Actuators](#actuators-and-safety)) |
| `event` | node → server | Something happened: `ota.progress`, `component.error`, `actuator.failsafe`, `config.applied`, `log` |
| `state` | node → server | Periodic status snapshot (every 5 s and on change), with each component's state and the effective rate of its input channels (`rates`, Hz), from which the server derives when a channel is stale, and `safe_mode` while the node is in [safe mode](#safe-mode) |

The node may also send `cmd` to the server in a later version; v1 does not
need it. Unknown `t` or `op` values are answered with
`error.code = "unsupported"` and never crash the link.

### hello

```json
{
  "t": "hello", "proto": 1,
  "device_id": "wt-246f28aabbcc", "token": "…",
  "fw": { "version": "1.0.0", "build": "2027-01-10T12:00:00Z", "idf": "v5.3", "partition": "ota_0" },
  "hw": { "chip": "esp32", "cores": 2, "rev": 3, "flash_mb": 4, "board": "esp32-devkitc",
          "pins": { "input": [1, 2, 3, 4, …], "output": [0, 1, 2, …], "io": [0, 1, 2, …], "analog": [32, 33, 34, 35, 36, 39],
                    "notes": [{ "pins": [0, 2, 5, 12, 15], "text": "is a strapping pin; …" },
                              { "pins": [2], "text": "is the status LED; …" }] } },
  "encodings": ["json", "cbor"],
  "catalog_hash": "sha256:…",
  "config_hash": "sha256:…",
  "config_warnings": [],
  "reset_reason": "poweron",
  "time_synced": true
}
```

* `hw.chip` is the chip (`esp32`, `esp32s2`, `esp32s3`, `esp32c3`, `esp32c5`, `esp32c6`): updates send the build for it.
* `hw.pins` (firmware 1.0.5 on) lists the GPIOs the chip allows for each pin role of the catalogue (`input`, `output`, `io`, `analog`) and remarks about some (`text` follows "GPIO <n> "). It is the node's own pin table (firmware `core/board.cpp`), so the setup screen offers exactly the pins a config may use. A node built with a status LED adds a remark for its GPIO (Kconfig `WT_STATUS_LED_PIN`): a component may use it, and the LED is then off. The server keeps the last one it got, for the screen while the node is offline.

### welcome

```json
{
  "t": "welcome", "proto": 1, "server_time_us": 1796457600123456,
  "adopted": true, "name": "Force balance",
  "encoding": "json",
  "need_catalog": false,
  "config": null
}
```

* `config_warnings` (firmware 1.0.11 on) are the remarks of the config the node runs, as in the `config.set` result: the node's card shows them again after the node or the Pi restarts.
* `config` is included only when the node's `config_hash` differs from the server's stored config. The node then validates, stores and applies it, and emits `config.applied` (or an error). A node in [safe mode](#safe-mode) reports the hash of the config it has stored but not applied.
* If `need_catalog` is true, the node follows with an `event` of kind `catalog`, which contains its driver catalogue. The server caches catalogues by `catalog_hash`.
* A freshly installed OTA image is **confirmed** once it has kept its session for 45 s after `welcome` (see [OTA](#ota-update)).

## Configuration model

A node's configuration is a single JSON document. The server owns it, and the
node stores a copy in NVS.

```json
{
  "schema": 1,
  "name": "Force balance",
  "batch_ms": 100,
  "components": [
    { "id": "i2c0", "driver": "i2c_bus",
      "pins": { "sda": 21, "scl": 22 }, "params": { "freq_hz": 400000 } },
    { "id": "lift_front", "driver": "hx711",
      "pins": { "dout": 16, "sck": 4 }, "params": { "gain": 128 } },
    { "id": "lift_rear", "driver": "hx711",
      "pins": { "dout": 18, "sck": 19 }, "params": { "gain": 128 } },
    { "id": "drag", "driver": "hx711",
      "pins": { "dout": 17, "sck": 5 }, "params": { "gain": 128 } },
    { "id": "aoa", "driver": "servo_pwm",
      "pins": { "signal": 25 },
      "params": { "min_us": 1000, "max_us": 2000, "min_deg": -15, "max_deg": 25,
                  "max_rate_deg_s": 10 },
      "failsafe": { "timeout_ms": 1000, "action": "hold" } }
  ]
}
```

* **Components** are driver instances with a unique `id`: pins, params, an optional `failsafe`, and optional `uses` (e.g. an I²C device references a bus: `"uses": {"bus": "i2c0"}`).
* **Channels** are named `<component>.<channel>`, e.g. `lift_front.raw`, `aoa.angle`. Each channel is an *input* (the node produces samples) or an *output* (the node accepts setpoints).
* **Validation on the node, before anything is applied.** It rejects:
  * unknown drivers;
  * invalid or duplicate pins;
  * flash pins 6–11;
  * output roles on input-only pins 34–39;
  * missing bus references;
  * parameters out of range;
  * two devices at one I²C address on a bus (except the inputs of one ADS1115, and the two outputs of one GP8403, which must have the same range);
  * more servos and PWM outputs than the chip has LED PWM channels, or more different PWM frequencies than it has timers (4);
  * more RGB LED strips (`rgb_led`) than the chip has RMT channels that can send, less one for an RGB status LED whose pin no component uses.

  It warns about strapping pins (0, 2, 5, 12, 15). A rejected config is not applied; the old one keeps running.
* **Applying** happens without a reboot. Components whose own entry is unchanged keep running (an actuator keeps its output and lease); changed, new and removed ones are restarted or stopped, and so is any component using a restarted one. A new `batch_ms` restarts all of them.

### Safe mode

A node applies its stored config at boot, before it connects. A config that
crashes the node (in a driver, an interrupt handler, a watchdog) would make it
reboot for ever, and the server would not send another one, because the
`config_hash` in `hello` still matches. A config whose servo or ESC draws so
much current at start-up that the node browns out loops the same way. So the
node counts crashes (panic and watchdog resets) and brownouts in a row, each
on its own; power-on and deliberate restarts start both again from 0. The
counts clear once the config has run 60 s with a session of at least 30 s
(or 10 minutes without a server).

After **3 crashes in a row**, or **5 brownouts in a row**, the node boots in
**safe mode**:

* It does not apply the stored config (no components run) but keeps it
  stored, connects as usual, and adds to every `state`:
  ```json
  "safe_mode": { "reason": "3 crashes in a row (panic)", "crashes": 3, "brownouts": 0 }
  ```
  `reason` is a sentence for the UI, e.g. also "the node lost power 5 times
  in a row soon after starting (brownout)". The field is absent when the node
  is not in safe mode.
* `hello`, `state` and `config.get` report the **stored** config and its
  hash, so the server sees no difference and does **not** send the same
  config straight back into the crash. The operator decides what happens.
* Any config from the server ends safe mode and is applied normally, with
  the counts starting from 0: a `config.set` with a corrected config, a
  `welcome` with a config that differs (changed on the server meanwhile), or
  a `config.set` with the **same** config, which a node in safe mode applies
  although its hash is unchanged (a retry, e.g. after fixing the wiring).
  The same config in `welcome` does not end safe mode. `node.reboot` also
  retries the stored config.

The firmware's details are in [firmware/README.md → Safe mode](../../firmware/README.md#safe-mode).

### Driver catalogue (self-description)

Each driver describes its pins, parameters, channels and actions, so the UI
can render forms and buttons generically:

```json
{
  "driver": "hx711", "version": 1,
  "title": "HX711 load-cell ADC",
  "pins": [ { "name": "dout", "role": "input", "required": true },
            { "name": "sck",  "role": "output", "required": true } ],
  "params": [ { "name": "gain", "type": "enum", "values": [128, 64, 32], "default": 128 },
              { "name": "avg", "type": "int", "min": 1, "max": 64, "default": 1,
                "help": "Average N conversions per sample" } ],
  "channels": [ { "name": "raw", "dir": "in", "unit": "counts", "type": "float",
                  "nominal_rate_hz": 10 } ],
  "actions": []
}
```

Actions are maintenance helpers such as the I²C bus `scan`. Nodes never change what their raw
values mean: zero, tare and every other calibration are data on the server (D30, point 4).

## Data

The node sends batched samples every `batch_ms` (default 100 ms), or earlier
when a batch fills up:

```json
{
  "t": "data", "seq": 1842, "t0": 1796457600000000,
  "ch": {
    "lift_front.raw": { "dt": [0, 100012, 200009], "v": [81234.0, 81240.5, null],
                        "st": [0, 0, 2] },
    "drag.raw":       { "dt": [3100, 103110],     "v": [-4410.0, -4402.0] }
  },
  "drops": 0
}
```

| Field | Meaning |
|---|---|
| `seq` | Per-connection batch counter. Gaps mean dropped batches. |
| `t0` | Batch base time, Unix µs (node clock) |
| `dt` | Per-sample offset from `t0` in µs. Each sample is timestamped at acquisition, which handles drivers with irregular timing such as HX711 data-ready; a value that averages over a time window is timestamped at the middle of that window. |
| `v` | Values in the channel's unit. `null` = no valid value. |
| `st` | Optional per-sample status: 0 = ok, 1 = simulated, 2 = timeout, 3 = sensor error, 4 = out of range, 5 = saturated. Omitted means all 0. |
| `drops` | Samples the node had to discard since the last batch (buffer overflow) |

* With CBOR negotiated, the same structure is sent as a binary frame. `v` may then be a typed float32 array.
* Expected load: pitot node ~100 Hz and balance node 3 × 10–80 Hz, i.e. a few kB/s, far below what the link handles. A future high-rate node (kHz) may get an additional UDP data channel in protocol v2. v1 does not include it.

## Commands (v1)

| `op` | `args` | Result / notes |
|---|---|---|
| `node.info` | – | Same content as `hello`, plus uptime, heap, RSSI, time sync, partition info |
| `node.reboot` | `{delay_ms}` | Reply first, then reboot |
| `node.identify` | `{seconds}` | Blink the status LED, so you can find the physical device |
| `node.factory_reset` | `{keep_provisioning: true}` | Clear the config. Keep WiFi/token unless told otherwise. |
| `config.get` | – | Current config and its hash |
| `config.set` | `{config}` | Validate, store, apply. Result `{config_hash, changed, warnings, components}`: `warnings` lists remarks the node runs the config with all the same (`{component, field, msg}`, e.g. a component on the status LED's pin); the server shows them on the node's card. The `config.applied` event carries the same. On failure, `error.details` lists the problems per component. |
| `catalog.get` | – | Full driver catalogue |
| `component.action` | `{component, action, args}` | Runs a driver action, e.g. `{"component":"drag","action":"tare"}` |
| `ota.start` | `{url, sha256, size, version}` | Download and install. Progress arrives as `event` `ota.progress`. Reboots when done. |
| `wifi.set` | `{ssid, psk, server}` | Change provisioning over the link. Applied after reconnect, reverted if the new network fails within 60 s. |
| `log.level` | `{level}` | Remote log verbosity. Logs arrive as `event` `log` (rate-limited). |

## Actuators and safety

* **Setpoints** are sent as `set` messages, without a reply, so they can go at control-loop rate:
  ```json
  { "t": "set", "v": { "aoa.angle": 7.5 } }
  ```
* The node **enforces its configured limits and rate limits itself**, whatever it receives. The commanded value (after limiting) is reported back as an input channel (e.g. `aoa.angle_cmd`). A position feedback channel is added if the hardware has one.
* **Lease / failsafe.** Each actuator has a `failsafe.timeout_ms`. If no `set` (or an explicit `{"t":"set","v":{}}` keepalive) arrives within the timeout, **or the link drops**, the node executes `failsafe.action`:
  * `hold`: keep the current position;
  * `value`: move (rate-limited) to `failsafe.value`;
  * `disable`: stop driving the output.

  The node then emits `event` `actuator.failsafe`. A new `set` resumes normal operation.

  It is set per output in the node's setup dialog (Nodes → Configure → *If no command arrives*): the wait (0.05 s to 10 min) and what the output does. The dialog always sends a failsafe for every output, the node's default (`hold` after 1000 ms) included, so the node never has to fall back on it. The node card shows it ("No command for 1 s: keeps its last value") and says when an output is in failsafe.
* Setpoints count only within a session: a `set` that reaches the node before it has handled `welcome` is ignored (the next one is applied).
* The server repeats the setpoints it holds every 0.5 s (and right after a node connects), so the lease runs out only when the server is gone (D57).
* The fan's setpoint comes from a node output too (D70): a `pwm_out` into a PWM-to-0–10 V module, or a `gp8403`, wired to the drive cabinet's setpoint input; only the fan control sets it. Node actuators are things like the AoA servo, a dimmable LED strip (`pwm_out`), a 0–10 V analogue output (`gp8403`), addressable RGB LEDs (`rgb_led`, with three outputs: `level`, `hue` and `sat`) or future steppers.

## OTA update

1. The backend sends `ota.start` with an image URL on the server (`/firmware/…`), its SHA-256 and its size.
2. The node downloads it with `esp_https_ota` (plain HTTP is allowed on the AP). It verifies size and hash, writes the inactive OTA slot, emits progress, replies, and reboots.
3. The new image boots in the *pending verify* state. Once it has kept a session with the server (after `welcome`) for **45 s** without a break, it calls `esp_ota_mark_app_valid_cancel_rollback()`; if that has not happened within **150 s** of booting, it reboots and the bootloader **rolls back** to the previous image. `state.ota` says which: `pending_verify`, then `valid`. The backend's update job is done only at `valid`.
4. Node images come from the firmware release the checkout pins, one build per chip; the backend sends each node the build for its `hw.chip`. The UI offers "update all nodes", and shows per-node version and progress.

## Errors

| `error.code` | When |
|---|---|
| `unsupported` | Unknown `op`/`t` |
| `invalid_args` | Missing or invalid arguments |
| `invalid_config` | The config failed validation (`details` per component) |
| `busy` | Another long operation is running (e.g. OTA) |
| `hw_error` | A driver or hardware failure |
| `not_adopted` | The command requires adoption |

## Versioning

* The protocol version is sent in `hello`. The server supports the current and the previous version; nodes are updated through OTA anyway.
* The config `schema` and the per-driver `version` evolve independently. A node rejects configs for driver versions it doesn't know, with `invalid_config`.
