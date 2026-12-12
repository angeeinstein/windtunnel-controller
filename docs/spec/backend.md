# Spec: backend

Status: **draft for review**. It builds on [node-protocol](node-protocol.md),
[network-and-time](network-and-time.md), [deployment](deployment.md),
the decisions log ([06-decisions](../06-decisions.md)) and the
[UI mockup](../mockup/README.md).

## 1. Principles

1. **One process owns the tunnel.** One Python process owns the fan output, the node links, the controller, the recorder and the API. There are no other writers of the fan output and no second worker.
2. **One concurrency model: asyncio.** Every long-running part is an asyncio task started in the application's *lifespan*; nothing starts at import time. Blocking work (SQLite writes, file export, subprocesses) runs in a small thread pool or a dedicated writer thread and never blocks the event loop.
3. **Honest data.** Every value carries a timestamp and a status. Missing, stale or invalid data is `null` with a status, never 0. Derived values whose inputs are too old are not computed.
4. **Hardware behind interfaces.** The fan output, the node transport, the clock and system actions are interfaces with a real and a simulated implementation. The full stack therefore runs on any Linux machine (§2).
5. **The server is the source of truth.** The UI renders a state object pushed by the server, and every command is validated server-side (modes, limits, PIN). The UI holds no state that matters.
6. **Small, typed, tested modules**: Python 3.13, type hints throughout, pydantic models at all boundaries, pytest.

## 2. Run modes

`mode` is set in `/etc/windtunnel/config.toml` (written by Ansible) and can be
overridden by the `WT_MODE` environment variable.

| Mode | Where | Fan output | Nodes | System actions (agent) |
|---|---|---|---|---|
| `hardware` | The tunnel Pi | A node output wired to the drive's 0–10 V input (D70) | Real ESP32 nodes over the AP | Real agent |
| `demo` | **Any Linux machine: Debian 13 LXC on Proxmox, VM, laptop** | Simulated, driving a **plant model** of the tunnel | **Simulated nodes**, i.e. in-process tasks that connect to the node WebSocket and speak the real protocol | Simulated (updates, network, USB, power answer plausibly and do nothing). Real software updates can be enabled. |
| `dev` | A developer's machine | as `demo` | as `demo` (real nodes may join too) | Simulated |

* **Demo mode replaces the legacy LXC setup.** It is meant for showing the UI, teaching, testing and development, and is installed with the same installer and the profile `demo` (see §13).
* **Simulated nodes go through the real node protocol** and the real WebSocket endpoint. Demo mode therefore also exercises the protocol code. They can also run as a separate program (`python -m windtunnel.sim.nodes --server ws://host/api/nodes/ws`), for example to feed a real backend from a laptop during bench tests.
* **Mixing is allowed**, for example `hardware` with a simulated node (no load cells connected), or `demo` with one real node on the bench. Every simulated source is flagged as simulated (sample status `1`), and the UI shows a permanent "Simulated data" badge.
* The plant model (fan map, lag, turbulence, balance forces) is the one from the mockup, and is tuned against recordings from the real tunnel once they exist. Both force balances are simulated (nodes `balance` and `balance6`, an ESP32-S3): the cells of the one in use carry the model's loads, computed with its setup's geometry (each simulated cell a few per cent off its rated output, so the nominal values differ a little from the calibrated ones), the other's read their idle values. The demo uses the exact calibration of the balance in use at the start, and the cells' idle readings as their zero, in memory only.

## 3. Process layout

```
uvicorn (1 process, 1 worker, D42) ── FastAPI app ── lifespan starts:
  NodeHub          node WebSocket sessions, adoption, commands, OTA       (asyncio)
  SourceManager    backend source adapters (sim nodes, future instruments) (asyncio)
  ChannelStore     latest values, live ring buffers, 5 s statistics        (in memory)
  Deriver          built-in derivations + formula channels                 (on data, and a 10 Hz frame)
  Controller       20 Hz loop: modes, PI + feedforward, ramps, watchdogs    (asyncio, monotonic clock)
  FanOutput        a node output (NodeFan, D70) / simulated plant           (tiny)
  SequenceRunner   sequences (D63): an interpreter of the program tree → targets, outputs, results (asyncio)
  Recorder         queue → writer thread → SQLite (WAL), retention         (thread)
  UiHub            UI WebSocket sessions, state broadcast at 10 Hz          (asyncio)
  Jobs             exports, firmware updates, agent jobs with progress      (asyncio + threads)
  AgentClient      Unix-socket client to the root agent; in a demo DemoAgent: the real agent for updates,
                   simulated for what the machine lacks (USB, access point, uplink, clock, power)
```

**systemd integration** (`hardware` mode):
* `Type=notify` with `WatchdogSec=5`. The controller loop sends `WATCHDOG=1` each cycle, so a stalled loop gets the process killed and restarted.
* When the process dies, its WebSocket to the fan's node closes and the node's failsafe sets the fan's output to 0 within half a second (D70). Nothing on the Pi has to switch it off.
* On startup the fan output is always initialised at 0.

## 4. Package structure

```
backend/
  pyproject.toml, uv.lock            # uv-managed, pinned
  windtunnel/
    app.py                           # FastAPI factory, lifespan, mode wiring
    config.py                        # config.toml + env → typed Settings
    clock.py                         # wall clock (µs) + monotonic; fake clock in tests
    channels/   store.py model.py stats.py
    nodes/      protocol.py hub.py session.py adoption.py ota.py templates/*.yaml
    sources/    base.py sim_nodes.py           # adapter interface; future: lda.py …
    derive/     airspeed.py balance.py formula.py constants.py engine.py
    control/    fan_output.py controller.py modes.py watchdog.py axes.py
    sequence_lang.py                 # sequences: parser, formatter, check, plan (D63)
    sequences.py                     # sequences: saved programs, runner, results tables
    recorder/   db.py writer.py migrations/*.sql retention.py
    runs/       service.py
    export/     csv_writer.py usb.py
    calibration/ service.py fit.py
    system/     agent_client.py agent_sim.py updates.py network.py time.py
    auth/       pin.py session.py
    api/        ui_ws.py rest_*.py errors.py schemas.py
    sim/        plant.py nodes.py              # plant model + simulated nodes
  tests/
```

## 5. Channels and live data

**Channel** = the unit for everything measured, computed or commanded (D30).

| Field | Notes |
|---|---|
| `key` | Stable string ID, e.g. `airspeed`, `pitot.dp`, `balance.lift_front.raw`, `fan.output`, `cl` |
| `label`, `unit`, `digits` | Unit is SI; display conversion happens in the UI only (m/s ↔ km/h). |
| `kind` | `node` (raw from a node driver), `source` (backend adapter), `derived` (built-in), `formula` (user-defined), `system` (fan output, setpoint, controller state) |
| `origin` | e.g. `{node: "wt-246f28a1b2c3", component: "pitot", channel: "dp"}` |
| `max_age_ms` | How long the latest value counts as current (default 3× nominal period, at least 300 ms) |

**Sample** = `(t_us: int, value: float | None, status: int)`, with the status
codes from the node protocol (0 ok, 1 simulated, 2 timeout, 3 sensor error,
4 out of range, 5 saturated). The backend adds 6 = input stale and
7 = not computable (e.g. q below 3 Pa for coefficients).

**ChannelStore** keeps, per channel:
* the latest sample;
* an in-memory ring buffer of the last 60 min at full rate (for fast plots and 5 s statistics);
* running 5 s statistics: mean, standard deviation, sample rate.

It publishes new samples to subscribers (Deriver, Recorder, UiHub, Controller).

**Timing and alignment.**
* Node samples keep their **node timestamps** (synchronised via SNTP). The receive time is kept for diagnostics.
* **Single-node derivations** (calibrated Δp, airspeed and ρ from the pitot node's Δp and temperature) are computed **per input sample**, at the node rate.
* **Cross-node derivations** (C_L from balance lift and pitot q; L/D) are computed on a **10 Hz frame** from the latest values. Any input older than its `max_age_ms` makes the result `null` with status 6. This is sample-and-hold, it is documented, and it is visible in the export.

## 6. Derivations

* **Airspeed** (`derive/airspeed.py`, tested):
  ```
  Δp_cal = a·s + b·s² (+ c·s³ …)      with s = pitot.dp − zero_offset   (active airspeed calibration)
  ρ = p_amb / (287.05 · (T + 273.15))  with T = the typed-in t_air or a temperature channel, p_amb = constant (hPa) or a pressure channel
  v = sign(Δp_cal) · √(2·|Δp_cal| / ρ)
  ```
  This produces the channels `dp` (calibrated Pa), `q` (= Δp_cal), `rho`, `tair` (the temperature the density uses) and `airspeed`. A chosen temperature, pressure or humidity channel is used only while it reports a fresh, plausible value (−30 to 70 °C, 500 to 1200 hPa, 0 to 100 %); otherwise the typed-in `t_air` and `p_amb` and dry air (D62). Below 3 m/s, samples carry a *low-confidence* flag in the metadata; the value itself stays valid.
* **Balance** (`balance.py`, D50, D65): a balance is described by its setup (setting `balance`): its cells (id, label, channel, direction ±x/±y/±z, a point on the line of action in mm from the balance's origin O, capacity, rated output, HX711 gain, invert), its mounting (`upright`, or `inverted`: turned 180° about x) and the model point; the presets `platform6` and `floor3` fill it. The loads it measures are the non-zero rows of the nominal matrix A (6 × cells, column [e ; p × e]); a setup whose cells cannot part them is refused. Per 10 Hz frame, r = reading − zero (setting `balance_zero`, per channel, from the tare), then the loads about O in the balance's axes: **calibrated** `w = C · r` (C from a weight calibration made with these cells: the same ids, channels and loads; the newest such one is used, so each balance keeps its own), else **nominal** `w = A_m · diag(scale) · r`, scale = ±capacity · g / (rated · 10⁻³ · 2 · gain · 2²³). With a quick calibration (`method: scales`): `w = A_m · diag(s) · r`, s measured for the cells that moved with its loads, rated for the others; a load is then `scales` when its main cells (each ≥ 50 % of the row's largest entry) were measured, else `nominal`. Moments whose arms are all below 2 % of the largest arm are not measured (a geometry error, not a load). Then turned to the tunnel's axes by the mounting and moved to the model's reference point: `M_ref = M_O − r_ref × F`, `r_ref = mount · model_point + d · (cos α, 0, −sin α)`, `d = ref_offset` (an airfoil: `chord/4 − pivot`); for the floor balance this is the earlier `M_ref = M_rod + L·d·cos α + D·d·sin α`. Channels: `lift` (Fz), `drag` (Fx), `moment` (My, nose-up positive), and `side` (Fy), `roll` (Mx), `yaw` (Mz) only while measured; their description says *nominal* until calibrated. The weight calibration fits each cell's sensitivity B by least squares to known loads (weights and pulls along ±x/±y at points in 3D, `w = [f ; p × f]`), `r ≈ B · w`, and `C = (BᵀB)⁻¹ Bᵀ` (so more cells than loads work) and refuses in words when the cases cannot part a load, a cell hardly changes or there are fewer than cells + 2. The calibration is a session kept on the Pi (`calsession.py`, D67): each load case between two zeros, interpolated in time to its loaded reading; robust averages after a settling time; flags instead of refusals. Not zeroed yet, or a cell without a fresh reading: no forces (not computable or the cell's status). Details: [../hardware/force-balance.md](../hardware/force-balance.md).
* **Formula channels** (`derive/formula.py`):
  * Expressions over channel keys and **named constants** (`area`, `chord` (reference length), `span`, `pivot`, `ref_offset`, `aoa`, `p_amb`).
  * Parsed once into an AST with a strict whitelist: numbers, names, `+ - * / ^`, parentheses, and the functions `sqrt abs min max sin cos tan exp log pi`. **No `eval`.**
  * A cycle check runs at definition time.
  * The presets C_L = `lift / (q * area)`, C_D = `drag / (q * area)` and L/D = `lift / drag` ship as defaults.
* **Constants** (D51: model name, its library number `model_tag`, `kind` airfoil or other, section `shape`, AoA by hand, `chord`, `span`, `pivot`, `area`, `ref_offset`, p_amb, and the air temperature `t_air` in °C, D62) can be edited without the PIN (D37); `t_air` and `p_amb` not while the fan holds an airspeed made from the air density. Every change is logged as an event and snapshotted into the active run. For an airfoil the reference values follow from chord, span and pivot (area = chord · span, ref_offset = chord/4 − pivot); another model has area, chord (reference length) and ref_offset entered (`library.reference`). Choosing a library model (`PATCH /api/constants {model_tag}`) sets them from the library; setting any of them directly makes the model its own (`model_tag` empty). The **model library** (table `models`: number `tag` written on the part, kind, name, shape JSON, the dimensions, note) is open to everyone like the constants; a change to the model in the tunnel carries over to the constants. Shapes: `{}`, `{kind: naca, code}` (4 or 5 digits) or `{kind: points, name, points}` (8–400 points in chord fractions).

## 7. Storage

SQLite at `/var/lib/windtunnel/windtunnel.db`.
* WAL mode with `synchronous=NORMAL`.
* **A single writer thread** commits batches every 500 ms.
* Readers use separate connections.
* Schema migrations are numbered SQL files, applied at startup. Old data may be dropped instead of migrated (Outpost rule), but recorded measurements are always kept.

| Table | Content |
|---|---|
| `channels` | `id INTEGER PK`, `key UNIQUE`, label, unit, kind, origin JSON, created, retired |
| `samples` | `channel_id, t (INTEGER µs), v REAL NULL, st INTEGER`. `PRIMARY KEY (channel_id, t) WITHOUT ROWID`. |
| `runs` | id (never used again, AUTOINCREMENT: results name runs), name, notes, t0, t1 (NULL while open), `meta` JSON (model constants, AoA, sequence), `keep` flag |
| `events` | t, kind (`control.mode`, `control.stop`, `alarm`, `sequence.step` (the line running, for the export), `sequence.started`, `sequence.ended`, `sequence.mark`, `sequence.capture`, `sequence.paused`, `sequence.skip_wait`, `node.online`, `calibration.changed`, `calibration.removed`, `balance.changed`, `balance.zeroed`, `constant.changed` …), data JSON |
| `calibrations` | id, kind (`airspeed`, `balance`), created, active flag, data JSON (airspeed: coefficients, points, reference, notes; balance (D65): `inputs` (cell ids), `loads` (measured, e.g. `["Fx","Fz","My"]`), `zero`, `method` (`matrix`: `matrix`, loads × inputs, about O in the balance's axes; `scales`: `scales` {cell id: N per count} and `fitted` [cell ids]), `points`, `residuals`, `standing`, `frame: "balance"`, `made_with` {cell id: channel}, `note`, `calibrated`). A balance calibration of the form before D65 (no `loads`) is deleted once at the start, with a log line and the event `calibration.removed` |
| `models` | id, tag (the number written on the model, unique), kind (airfoil, other), name, shape JSON, chord, span, pivot, area, ref_offset, note |
| `nodes` | device_id, name, adopted_at, config JSON, config_hash, catalog_hash, last_seen, fw |
| `catalogs` | catalog_hash → driver catalogue JSON |
| `formulas` | key, label, unit, expression, digits |
| `settings` | key → JSON (controller gains, display defaults, retention, PIN hash …) |
| `sequences` | id (never used again, AUTOINCREMENT), name, code (the program, [sequences.md](sequences.md)), updated, last_run JSON {run_id, started, ended, outcome, message, line} |
| `results` | id, run_id, sequence_id, sequence (its name, kept when it is deleted), tbl, t, row JSON {t, t0, t1, vars, set, values: {channel: [mean, std, n]}, units: {vars, set, values}}: one row per capture, never changed |

**Volume and retention (D9, D31).**
* Expected volume is about 300–500 samples/s while nodes stream, which is roughly **40 MB per hour**.
* **Idle compaction:** while the fan is off, no run is open and no sequence is active, for more than 10 min, every channel (node channels, derived values, fan output, setpoint, forces, coefficients, formulas) is stored as **1 s means** instead of full rate (event `recorder.idle_compaction`). Full rate resumes immediately on any start. This keeps a forgotten, powered tunnel from filling the SSD, and nothing is lost while the tunnel is in use.
* **Retention:** once an hour, while free space (the disk's plus the pages SQLite can reuse) is below 10 %, the oldest day of samples is deleted (event `recorder.retention`), in 10-minute slices. Samples inside a run marked `keep` are **never** deleted by retention, and only samples go: runs, results, calibrations and settings stay. If kept runs (and what cannot be deleted) fill the disk, retention finds nothing more to delete and the disk fills up: writing samples then fails, the lost samples are counted (`writer_dropped`, *Lost* on the Data screen) and the header's recording chip turns red (*Recording error*, with the error) until space is freed, e.g. by exporting kept runs and un-ticking *Keep*.
* The Data screen shows the disk usage.

## 8. Fan output and controller

**FanOutput** interface: `set(percent)`, `safe_off()`, `ok` and `problem()` (why the fan can't run, in words).

* **`NodeFan`** (hardware, `outputs.py`, D70): the fan's setpoint goes to the node output chosen as the role `fan` (setting `output_roles`): a `pwm_out` into a PWM-to-0–10 V module, or a `gp8403` 0–10 V DAC, wired to the drive cabinet's BNC input.
  * A new value is sent at once (one send per node at a time; the newest value goes next), and the outputs repeater keeps the node's lease (every 0.5 s, or a third of a shorter lease).
  * The fan runs only while that output is safe for it: its failsafe sets the value 0 after 0.3 to 1 s (shorter would trip on small Wi-Fi delays), it starts at 0 % (`initial`), has no fade (`max_rate_pct_s` 0), and its node is online and runs the setup stored here. Otherwise Start is refused, and a running fan stops with alarm `fan_output` saying why.
  * Its value is never stored (the fan never resumes after a restart) nor set from the screens, the Tunnel screen's controls or sequences; the role does not change while the fan runs, and the fan node is not set up again, restarted or forgotten then (409).
  * The node's failsafe acting while the fan runs (commands late) stops it with that alarm too; it does not come back by itself when the node does.
  * An optional **output → voltage linearisation table** (for a PWM module), measured once with a multimeter at the BNC input, so that "%" means "% of 10 V".
  * Output slew limit of 20 %/s up, unlimited down.
* **`SimulatedFan`**: feeds the plant model in demo mode.

**Modes and ownership** (one owner at a time, enforced in `control/modes.py`):

| Mode | Owner of the fan output | Entered by |
|---|---|---|
| `stopped` | Nobody; output 0 | STOP, startup, watchdog, every sequence end |
| `manual` | The operator's fan % | Start in fan-power mode |
| `airspeed` | The airspeed controller | Start in airspeed mode, or a sequence (which may also use fan power) |

* **Starting airspeed control:** the setpoint starts at the measured airspeed and ramps from there
  to the target. The integrator holds what the feedforward gets wrong:
  * with the fan running and the air settled at its power (the output within 1 % for 3 s and the
    airspeed no longer moving, |dv/dt| < 0.1 m/s²) it is preloaded so that the output goes on from
    where it was;
  * otherwise, and always from a stopped fan, it starts at 0 and the output starts from the
    feedforward: an output of 0 says nothing about the fan (still air, or the air still coasting
    after a STOP), and right after a change of the fan power the air still follows it, so the
    output does not tell what holds the airspeed. (A preload there held
    the fan far too low: after a STOP at 10 m/s and a start 6 s later it took about a minute to get
    back, instead of about 10 s.)
  * without feedforward the integrator is the whole output: a running fan always goes on from its
    output (starting at 0 would drop it to 0 %).
* Switching mode while running is **bumpless**:
  * manual → airspeed: the target is set to the current airspeed and the integrator is preloaded
    (once the air has settled at the fan power, see above).
  * airspeed → manual: the manual % is set to the current output.
  * A change of the settings while the airspeed is held (Kp, Ki, gain table, structure, model,
    feedforward on/off …): the integrator is preloaded again so that the output goes on from where
    it was; switching to the Smith predictor starts its model at the measured airspeed.
* **STOP** is a single server command (REST and UI WebSocket). It sets mode `stopped`, ends any sequence, sets the output to 0 immediately and logs an event. It is idempotent and has no preconditions.

**Airspeed controller** (`control/controller.py`, 20 Hz, monotonic clock):
* **Setpoint ramp:** the target is limited to 0…`max_airspeed` (default 30 m/s, D40), and the effective setpoint follows the target at `ramp` m/s per second (default 2).
* **Control law:** `u = FF(sp) + Kp·e + I`.
  * Kp and Ki come from the **gain table** `[[v, kp, ki], …]` when it has rows: interpolated linearly at the setpoint and held flat beyond its ends (D62); otherwise `kp` and `ki` at all speeds.
  * With `structure: "smith"` a **Smith predictor** works on the `model` (`{"points": [[v, gain, dead time s, time constant s], …]}`): the model airspeed `vm` follows the fan curve's airspeed for the output with the model's time constant at `vm`, `vmd` is `vm` delayed by the model's dead time (a buffer of the last 10 s), and the PI works on `v − vmd + vm` instead of `v`. A start starts the model at the measured airspeed. While the airspeed signal is briefly lost (the fan holding its power) the model goes on with the held output.
  * FF is the static fan map (feedforward, optional). It starts from the legacy table and is **measured on site** by the controller tuning (D19, D62): applying a tuning report is the only way to set it.
  * Anti-windup is conditional integration plus an integrator clamp.
  * Integral separation: within ±`integ_band` (1 m/s) of the setpoint the integral always works. Farther away it waits until the setpoint has stopped ramping and the airspeed has stopped moving (|dv/dt| < 0.1 m/s²), and then adds up the error limited to the band. So it does not wind up while the airspeed catches up with a step, and it still removes the error a feedforward table that does not match the fan leaves. Without feedforward it works everywhere.
  * The output is clamped to 0–100 %.
* **States** (shown in the UI):
  * `ramping`;
  * `settling`;
  * `steady` (|e| < tolerance for 3 s);
  * `at fan limit` (output ≥ 95 % and e > 0.3 m/s for 2 s; this also freezes the integrator);
  * `signal lost`.
* **Settings** (admin): Kp, Ki, feedforward on/off, ramp, max airspeed, steady tolerance, and from the controller tuning (D62, [tuning.md](tuning.md)) `structure` (`pi`, `smith`), `gain_table`, `model` and `tuned` (`created` µs of the tuning report they came from; a change by hand to Kp, Ki, structure, gain table or model sets it to null). All are live-changeable (bumpless, see above), except while the tuning runs. Kp 0–50, Ki 0–20, ramp up to 20 m/s per s and tolerance up to 5 m/s, also for an applied tuning report.

**Watchdogs** (`control/watchdog.py`):

| Condition | Action |
|---|---|
| Airspeed channel older than `max_age_ms` (or status ≠ ok) in `airspeed` mode | The fan holds its power for up to 5 s (a short Wi-Fi gap must not stop a run), alarm *Airspeed signal lost*. Back within 5 s: control continues and the alarm goes. Not back: mode → `stopped`, and it stays stopped when the signal returns. In `manual` (fan power) mode the airspeed sensor is optional: a missing or lost signal neither stops the fan nor raises an alarm there. |
| Airspeed below −1.5 m/s for 1 s in `airspeed` mode (swapped pitot tubes) | Output ramps down, mode → `stopped`, alarm *airspeed reads negative*; airspeed mode cannot start while it reads negative |
| No screen connected (no open UI WebSocket) for `operator_timeout` (default 60 s, 0 = off) while running | Ramp down to 0, alarm. The kiosk normally stays connected, so this catches a crashed browser, a closed laptop or a lost Wi-Fi link (the server notices a dead connection within about 15 s). The open connection counts, not the `ping` message: browsers slow timers in background tabs, so a laptop with the page in a background tab must not stop the fan (D48). |
| Fan output above 40 % with the airspeed below 1 m/s for 10 s (a pitot tube off, or the cabinet not on external setpoint) | `airspeed` mode: stop, alarm *no airflow*. `manual` mode: alarm only. |
| A chosen air temperature sensor gives no fresh, plausible value (the density uses the typed-in `t_air` instead) | Warning only (alarm code `air_temp_typed_in`, never replacing another alarm); it goes when the sensor is back or the source is set to typed in. |
| The fan's output can't be used (none chosen, its node offline, not running its stored setup, or not set up safely), or its node's failsafe acted | Start is refused, with the reason (`fan_problem` in the control state); while running the fan stops with alarm `fan_output` and the reason. The node's failsafe has the output at 0 within half a second; it never comes back by itself. |
| An error in the controller's loop (a bug) | Mode → `stopped`, alarm `controller_error` *"The controller stopped the fan after an internal error: … See the log."*, the traceback in the log. |
| Controller loop stalls | systemd watchdog → restart; the fan node's lease runs out and its failsafe sets 0 |
| Node actuator without fresh setpoints | Node-side failsafe (node protocol) |

**Axes** (`control/axes.py`, D30): `airspeed` is axis 0, backed by FanOutput. A
future `aoa` axis is backed by a node actuator channel (`set` messages with
lease keepalive). Sequences and the API address axes by name, so adding AoA
needs no new control paths.

## 9. Nodes integration

* **`NodeHub`** implements [node-protocol](node-protocol.md):
  * the WebSocket endpoint `/api/nodes/ws`, the `hello`/`welcome` handshake and the token check;
  * adoption, config push by hash, the catalogue cache, command request/replies with timeouts, and data intake into the ChannelStore.
* **Templates** are applied at adoption: the built-in ones (pitot, force balance, 6-component balance, AoA servo, empty; `nodes.TEMPLATES`) and the ones saved from a node (setting `node_templates`, keys `my-…`). A template made for another chip than the node's is applied without pins: the node gets an empty config and the template's alias, and the components without pins are kept as its draft (setting `node_drafts`, in the node summary as `draft`) until a configuration is sent (D56).
* **OTA:** firmware images come from `/var/lib/windtunnel-firmware/` (root's own folder; the backend only reads it) and are served at `/firmware/`. The hub orchestrates the updates (one node at a time by default) and reports progress as jobs.
* **Flashing over USB** is done by the agent: it detects the chip (`serial.detect`), the backend picks that chip's build from the firmware's manifest and generates the provisioning NVS image, and the agent runs esptool (`serial.flash`). **Updates over the air** send each node the build for the chip it reports in `hello` (`hw.chip`). The tunnel's node templates (pitot, force balance, AoA servo) use pins of a classic ESP32 and are offered only for that chip; the 6-component balance's (`balance6`) is for the ESP32-S3 of its datasheet.
* **Outputs** (`outputs.py`, D57): the values set for node outputs are kept (setting `outputs`) and sent to each online node every 0.5 s in one `set` message, so the node's lease (1 s) never runs out while the server is there, and again after it reconnects. Which servo moves the angle of attack is chosen on the Tunnel screen (setting `output_roles`); which outputs have a control on the Tunnel screen is chosen in Configure (setting `output_dashboard`). When a component is removed or renamed, or a node forgotten, its value, role and card are forgotten too, so a later output of the same name starts from its own initial state. Values set are not written to the event log (a slider sends several a second); the node records what it drives in the `_cmd` channel. STOP stops the fan only: lights and the model's angle stay as they are.
* **After flashing, the node's console** is read so the Add node dialog can show how it joins: on the Pi with `POST /api/nodes/console {port, restart?}` (🔒; a job whose log is the console, from the agent's `serial.monitor`, two minutes) and `POST /api/nodes/console/stop` (a stop waits for a start under way and ends it too); for a node on the laptop the browser reads it itself (Web Serial). The dialog turns the lines into steps (started, Wi-Fi, server, listed) and, when one does not move on, says why (wrong password, network not found, WPA3 only, server not reachable, wrong node key, restarts, download mode) and restarts a board once that stays in its download mode or says nothing (`frontend/src/lib/nodeconsole.ts`). Job events carry `lines`, the number of lines in all.
* Node and component status (online, RSSI, firmware, errors) is part of the live state.

## 10. Live UI WebSocket (`/api/ui/ws`)

The server pushes one coherent picture. A client that reconnects resyncs
immediately, so it never shows stale state.

| Message (server → client) | When | Content |
|---|---|---|
| `snapshot` | On connect | Everything the UI needs: control state, channels (metadata, latest value, 5 s statistics), nodes, active run, sequence, alarms, system flags (uplink, update available, demo mode), admin-unlock remaining, display settings |
| `state` | 10 Hz | Changes since the last frame: control (mode, target, effective setpoint, output, controller state), latest values + statistics of all channels, node status deltas |
| `samples` | ≤ 20 Hz | New samples of the channels this client subscribed to for live plots (batched per channel) |
| `event` | As they happen | Toasts and alarms (`alarm.raised`, `alarm.cleared`, `run.started`, `job.progress`, `job.log` …), and changes every screen must show at once: `constants.changed`, `controller.changed`, `display.changed`, `calibration.changed`, `balance.changed` (the balance setup, its state or zero changed: the body of `GET /api/balance`), `models.changed`, `channels.changed` (a channel appeared, changed or was removed: reload `/api/channels`), `clock.changed`, `pin.changed` (the PIN's length and demo hint), `sequences.changed` (a sequence saved or deleted), `sequence.started`, `sequence.ended {id, name, outcome, message, line, run_id}`, `sequence.mark`, `results.changed {run_id, sequence_id, table, row}` (the snapshot carries their state at connect) |

| Message (client → server) | Purpose |
|---|---|
| `subscribe {channels}` | Live plot channels for this client |
| `stop` | STOP over the open socket (lowest latency). The REST STOP works too. |
| `target {axis, value}` | Live target while dragging the slider (rate-limited client-side to 20 Hz; the server ramps anyway) |
| `ping` | Keepalive; the server answers `pong` with its time |

**History** for plots and the Data timeline comes from REST
`GET /api/history?ch=airspeed,lift&t0=…&t1=…&points=1500`. It returns min/max/mean
per time bucket, from the in-memory buffer when possible and from SQLite
otherwise. Statistics over a range (`GET /api/stats?ch=…&t0=…&t1=…`) are computed over every
sample there, not over the buckets.

## 11. REST API

* JSON with one error envelope: `{"error": {"code": "…", "message": "…"}}` plus a matching HTTP status.
* Commands are `POST`.
* **The OpenAPI schema is the contract.** The frontend's TypeScript types are generated from it (`openapi-typescript`).
* 🔒 = admin PIN required.

| Area | Endpoints |
|---|---|
| Control | `POST /api/control/start {mode}` · `POST /api/control/stop` · `PUT /api/control/target {airspeed \| fan}` · `PUT /api/control/mode {mode}` · `GET /api/control/settings` (also `structure`, `gain_table`, `model`, `tuned`) · 🔒 `PUT /api/control/settings` (a gain table sorted by airspeed; `structure: "smith"` needs a model; refused with 409 `busy` while the tuning runs) · `GET /api/control/fan` (the fan curve the feedforward uses and when the tuning measured it, the output linearisation) · 🔒 `PUT /api/control/linearisation {points \| null}` (fan power % → volts at the drive's input, measured with a multimeter; only with the fan stopped; 409 `busy` while the tuning runs, as its fan curve is measured in % of the output as corrected then) |
| Controller tuning (D62, [tuning.md](tuning.md)) | 🔒 `POST /api/control/tuning {length: quick\|standard\|thorough, max_fan: 30–100, confirm_empty: true}` → job (kind `tuning`, result `{report}`; 400 `confirm_empty`, 400 `max_fan_too_low` below 30 %, 409 `tunnel_running` unless the fan is stopped and no program runs, 409 `busy` during an update or another tuning, 409 `no_airspeed`) · `GET /api/control/tuning` (`{reports: [{id, created, length, completed, applied, summary}]}`, newest first) · `GET /api/control/tuning/{id}` (the full report) · 🔒 `POST /api/control/tuning/{id}/apply` (→ the new controller settings; 409 `no_recommendation`; 409 `fan_curve_outdated` when the output linearisation was changed after the report; 409 `cannot_apply` while the airspeed is held or when the report's settings are outside the ranges the settings accept). Reports are rows of `calibrations` with kind `tuning`; `active` marks the applied one. Events `tuning.changed`, `controller.changed`. |
| Runs | `GET /api/runs` · `POST /api/runs` (start, or create from a range) · `POST /api/runs/end` (ends the open run) · `PATCH /api/runs/{id}` · `DELETE /api/runs/{id}` (label only) |
| Data | `GET /api/history` · `GET /api/stats` · `GET /api/marks?t0=…&t1=…` (the sequences' marks in a time range, `[{t, text, sequence}]`, for the plots) · `GET /api/channels` · `GET /api/storage` |
| Export | `GET /api/usb` · `POST /api/usb/eject` · `POST /api/export {range \| run, raw, iso_time, decimal, layout, device}` → job · `POST /api/export/preview` (same body) · `GET /api/export/download` (same fields as query, streamed CSV) |
| Constants & formulas | `GET/PATCH /api/constants` (`t_air`, `p_amb`: 409 `holding_airspeed` while the fan holds an airspeed made from the density) · `GET/POST /api/models` · `PUT/DELETE /api/models/{id}` · `GET /api/formulas` (written with channel names; `unit_found`/`unit_error`) · 🔒 `POST /api/formulas`, `PUT/DELETE /api/formulas/{key}` ({name, label, unit (null or left out = worked out, "" = no unit), expression, digits}; a unit of another quantity than the formula gives is refused) · `POST /api/formulas/test` (value and worked-out unit) (D60) |
| Calibration | `GET /api/calibrations` (`{airspeed, balance, balance_state, history, sources}`: `balance` the newest calibration made with the cells in use, else the last one saved, else null; `balance_state` `calibrated`/`nominal`/`none`) · `POST /api/calibration/zero-airspeed` · `POST /api/calibration/tare-balance` (→ `{zero: {cell id: counts}}`; both need the fan stopped and still air; the fan cannot be started during their 2 s measurement, shown as `control.hold`; 409 `no_cells` when a cell has no channel) · 🔒 `POST /api/calibrations` (airspeed, from captured points) · 🔒 `POST /api/calibration/capture {seconds}` (the pitot pressure averaged over `seconds`, for the airspeed wizard; → `{mean, sd, n, sensors}`) |
| Balance calibration (D67) | `GET /api/balance/calibration` (the session or `{session: null}`: `session {id, method: matrix\|scales\|check, standing, settle_s, average_s, offset, plan, plan_source, started, saved}`, `cases` (per load case: its load, `zero_before`/`loaded`/`zero_after` per cell `{mean, sd, n, rejected, slope}`, `reading` (zeros interpolated to it) and `return` once its zero after is there, `flags [{code, text}]`), `next: zero\|load`, `last_zero`, `zero_age_s`, `capture {kind, phase: settling\|averaging, until}`, `error` (the last capture's failure), `stale` (the balance's cells set up again since it started; their labels, the mounting, the model point and the name do not count)); the same as event `balance.calibration` on every change · 🔒 `POST /api/balance/calibration {method, standing, settle_s (0–120, default 10), average_s (1–120, default 15), csv?, offset, replace}` (a new session; `csv` a plan from CSV: name, direction, grams, x_mm, y_mm, z_mm, commas or semicolons with decimal commas, `offset` added to every point, checked first: 400 `bad_plan` with the line, nothing changed; without it the preset's plan; one in progress with readings not saved is replaced only with `replace`, else 409; → plus `warnings`) · 🔒 `PATCH /api/balance/calibration {standing?, settle_s?, average_s?}` (only before the first capture) · 🔒 `POST /api/balance/calibration/capture {kind: zero\|load, load: {name, plan, grams, dir, point}}` (needs the fan stopped and still air, holds the fan (`control.hold`, released however the capture ends); waits `settle_s`, averages `average_s` robustly (5 · 1.4826 · MAD, the MAD at least one count) and appends the reading; fewer than 3 samples of a cell: refused; runs on after the answer; a load needs a zero just before it; not for a saved session; 409 `calibration` in words) · 🔒 `POST /api/balance/calibration/cancel` · 🔒 `DELETE /api/balance/calibration/cases/{id}` (a load case; its zeros stay) · 🔒 `DELETE /api/balance/calibration` · `GET /api/balance/calibration/steadiness` (per cell over the last 5 s: `{steady, sd, slope}`) · 🔒 `POST /api/balance/calibration/fit {save, note}` (the complete cases: → `{ok, method, inputs, loads, matrix \| scales + fitted, case_ids, residuals, worst, rms, load_states, notes}`; `check`: the calibration in use reads the cases, not saved; 400 `bad_points` with the fit's words, 409 `sensors_changed` for a stale session; `save` stores it (once per session) with `session` (the settings and every reading) and `points` (each case's reading), its zero the last zero for the record; a tare is asked for) · `GET /api/balance/calibration/export.csv` (every case: per cell the zeros, loaded reading, reading, return, sd, n, rejected; times, flags, the fit's residuals) |
| Force balance (D65) | `GET /api/balance` → `{setup, presets: [{key, title, description, setup}], loads (measured, in the order Fx Fy Fz Mx My Mz), channels ({load: channel key}, measured only), state (calibrated\|scales\|nominal\|none), load_states ({load: matrix\|scales\|nominal}), calibration_mismatch (a calibration exists, made with other cells), plan: [{text, dir, point, grams}] (the suggested load cases for the preset), plan_quick (the same for the quick calibration: weights, and optional pulls over a table edge), zero ({cell id: counts\|null}), problems: [words]}` · 🔒 `PUT /api/balance {setup: {preset, name, mount, cells: [{id, label, channel, dir, point, capacity_kg, rated_mv_v, gain, invert}], model_point}}` (→ as GET; 400 `invalid_balance` in words: a cell name twice, two cells on one channel, a channel that is not a node's raw reading, cells that cannot part the loads, a channel people made under the key `side`/`roll`/`yaw` before D65 …; points within ±5000 mm (422 otherwise); 409 `running` while a sequence runs; 409 `holding` while the fan holds an airspeed made from the forces). Events `balance.changed` (the GET body), `channels.changed` |
| Sequences (D63, [sequences.md](sequences.md)) | `GET /api/sequences` (`{sequences: [{id, name, code, updated, runnable, duration_s, estimated, outputs, last_run, offline}], status}`) · `GET /api/sequences/names` (`{outputs, channels, reserved}`: the names code uses) · `POST /api/sequences/check {code} \| {program}` (no PIN, nothing saved; → `{code, formatted, program, problems, plan}`; 400 `invalid_program`) · 🔒 `POST /api/sequences {name, code}` · 🔒 `PUT /api/sequences/{id} {name, code}` (saved also with errors, as a draft; 400 `invalid_name`, `too_long`; 409 `name_taken`; 409 `running` while it runs or starts) · 🔒 `DELETE /api/sequences/{id}` (its results stay; 409 `running`) · `POST /api/sequences/{id}/start` (→ `{status}`; 409 `cannot_start` with the first error, what is busy, or STOP/Stop while it was being checked) · `POST /api/sequences/pause {paused}` · `POST /api/sequences/skip-wait` (409 `not_running`, `no_wait`, `paused`) · `POST /api/sequences/stop` (the fan off at once; waits until it has ended) · `GET /api/sequences/results?run=` · `GET /api/sequences/results/runs[?sequence=]` · `GET /api/sequences/results/export?run=&table=` (CSV) |
| Outputs | `GET /api/outputs` (every output on the adopted nodes: kind `switch`/`level`/`hue`/`sat`/`angle`/`motor`/`value`, limits, the value set here, `reported` from its `_cmd` channel, `rate` (a servo's own rate limit, °/s, a motor's in %/s; else null), roles, `dashboard`, `motor` (`{max, min_deg, max_deg, min_us, max_us}` for a motor, else null), `failsafe_ok` (a servo: whether it is safe to run as a motor: its failsafe brings it to its lowest end, a motor's 0 %, within 1 s, its own rate limit `max_rate_deg_s` is 0, and the node is online and runs the stored setup; else null), `failsafe_note` (why not, in plain words naming what to change; else null), `fan_note` (an output that can drive the fan, `pwm_out` or `gp8403`: why it can't now, in words; null when it can; D70); RGB LEDs list `level`, `hue` and `sat`, shown as one light, D58) · `PUT /api/outputs {values: {key: value}}` (one or several at once; no PIN, like the fan; all are checked first and none is set when one is outside its limits; a hue wraps round the circle) · 🔒 `PUT /api/outputs/{key}/dashboard {on}` · 🔒 `PUT /api/outputs/{key}/motor {on, max}` (D64: a servo output used as a motor through its ESC, `max` its maximum throttle 1–100 %; → the entry; either way it goes to 0 % / its lowest angle at once; 400 `not_a_servo` for anything but a servo, 400 when it moves the AoA; 409 `running` while a sequence runs or starts. A motor is set in % and sent as the servo angle, linear on min_deg…max_deg, so min_us…max_us; above 0 % it is refused with 400 `motor_failsafe` (the message is `failsafe_note`) until it is safe to run. A motor the node's failsafe stopped (event `actuator.failsafe`) stays at 0 % here, so the repeater does not bring it back. A motor a running sequence has set is refused above 0 % by hand (409 `running`); 0 % stops the sequence. Above 0 % is also refused (400 `busy`) while still air is measured (zeroing, taring, a balance calibration), and those refuse to start (409 `motor_running`) while a motor runs. Every fan stop, any reason, every end of a sequence and the no-screen watchdog set all motors to 0 %, without waiting for a node; so do every backend start and every connection of its node, before it gets anything) · 🔒 `PUT /api/output-roles/aoa {key\|null}` (the servo that moves the model; then `PATCH /api/constants {aoa}` moves it first) (D57) · 🔒 `PUT /api/output-roles/fan {key\|null}` (the output that drives the fan, D70: a `pwm_out` or `gp8403`; 409 `busy` while the fan runs; the output it leaves and the one it takes go to 0 %, and the fan's output is refused in `PUT /api/outputs` and on the Tunnel screen with 400 `fan_output`) |
| Channel setup | `GET /api/setup` (sources, roles, scaled sensors, `recalibrate` {airspeed, balance}, `balance_state`; also in the snapshot as `setup`, event `setup.changed`) · 🔒 `PUT /api/setup/sources/{dp\|temp\|pressure\|humidity} {key}` (which node or scaled channel feeds the airspeed and the air density; temp/pressure/humidity null: typed-in temperature and pressure, dry air; the balance's cells are chosen in its setup) · 🔒 `PUT /api/setup/roles/{airspeed\|aoa} {key}` (what the fan controller holds; the measured model angle) · 🔒 `POST /api/setup/scaled`, `PUT/DELETE /api/setup/scaled/{key}` ((input − x0) · k in a chosen unit; refused while in use) · `POST /api/setup/scaled/{key}/zero` · 🔒 `PUT /api/channels/{key}/look {label, name, digits, color, show_unit}` (D60) |
| Nodes | `GET /api/nodes` · `POST /api/nodes/{id}/identify` · `POST /api/nodes/{id}/action {component, action}` · 🔒 `POST /api/nodes/{id}/adopt {name, template}` (→ `{alias, draft}`: the components without pins when the template is for another chip) · 🔒 `POST /api/node-templates {device_id, title, components, replace?}` (409 `exists` when the name is taken and `replace` is not set) · 🔒 `DELETE /api/node-templates/{key}` (saved ones only) · 🔒 `PUT /api/nodes/{id}/config` (a node with a motor: its motors go to 0 % and that is sent first, then nothing is sent for them until the node has the new setup, then 0 % of the new range; setting one meanwhile is 400 `busy`; 409 `running` while a sequence runs or starts, D64) · 🔒 `POST /api/nodes/{id}/reboot` · 🔒 `POST /api/nodes/ota {ids}` · 🔒 `GET /api/serial-ports` · 🔒 `POST /api/nodes/flash {port}` · 🔒 `POST /api/nodes/flash-images {chip, name}` (a browser flashing a node itself: the chip's images and a fresh provisioning image, base64; D54) |
| System | `GET /api/system` (also `hostname`, `addresses` [{iface, ip}], `port`, `https_port`: where the UI is reachable, D54) · 🔒 `POST /api/system/update/check` · 🔒 `POST /api/system/update/install` · 🔒 `POST /api/system/rollback` · 🔒 `POST /api/system/repair` (these three restart the backend: refused with 409 while the fan runs or a program is active) · `GET /api/system/network` (AP passphrase only with admin; `adapters`: the uplink Wi-Fi adapters besides the access point's, i.e. the USB stick, empty without one; `bench` {ssid, server}: the network the nodes join in a bench test, else null) · 🔒 `PUT /api/system/ap` `{ssid, psk?, channel}` (without `psk` the current passphrase is kept; refused with 409 in a bench test: it would send the access point's details to nodes on another network) · 🔒 `POST /api/system/ap/confirm` · 🔒 `GET /api/system/uplink/scan` (`{adapters, visible}`: the networks the stick sees) · 🔒 `POST /api/system/uplink` · 🔒 `DELETE /api/system/uplink/{ssid}` · 🔒 `PUT /api/system/time` (the agent refuses it while the clock is synced; `GET /api/system`'s `clock_synced` says so) · 🔒 `POST /api/system/power {restart \| shutdown}` · `POST /api/system/power/button {shutdown \| restart \| cancel}` (no PIN: only within 30 s of a press of the Pi's power button; `press` stands in for the button in a demo) · `GET/PUT /api/display` |
| Auth | `POST /api/auth/unlock {pin}` · `POST /api/auth/lock` · 🔒 `PUT /api/auth/pin` |
| Jobs | `GET /api/jobs` · `GET /api/jobs/{id}` (progress and log also arrive as WebSocket events) |

## 12. Auth (D37)

* There are no user accounts. One **admin PIN** (4–8 digits) is kept as it is in `settings` (D46). The backend makes the first one when it first starts: 4 random digits on the tunnel, `1234` in a demo. `./windtunnel info` shows the current PIN. The UI learns only its length (the dialog's dots) and, in a demo while it is still `1234`, the PIN itself as a hint; a change is announced as the UI event `pin.changed`.
* `POST /api/auth/unlock` sets an HttpOnly session cookie that is valid for **10 minutes** (sliding).
* Only endpoints marked 🔒 check it. Everything needed to run the tunnel is open.
* Wrong PINs are not limited or locked out (D48): anyone at the tunnel has physical access anyway, and a lockout would only lock out the people there.
* This is a "please don't change this" barrier, not hardening. The tunnel network is closed and physically restricted.

## 13. Demo profile (LXC, VM, laptop)

* **Install** with the same installer: `curl …/install.sh | bash -s -- --profile demo`, or `wt_profile: demo` in `config/local.yml`.
* **Target:** Debian 13 (an unprivileged Proxmox LXC is fine), amd64 or arm64.
* **Ansible roles applied:**
  * `base` (subset: no `config.txt`, no RTC);
  * `app` with `mode = demo`;
  * `agent` with the simulated action backend, plus real **software update** if wanted.
* **Not applied:** `network` (no AP) and `kiosk`.
* The UI is on port 80 of the container. A **"Simulated data" badge** and the demo state are always visible.
* `./windtunnel demo-reset` clears the recorded data and restores the example runs, sequences (the samples of D63) and calibration.
* For development without any installation: `uv run windtunnel --mode dev` for the backend, and `npm run dev` for the frontend (Vite proxies `/api` to the backend).

## 14. Export

* **Two layouts (D43):**
  * *Every 0.1 s* (`layout: frames`, the default): the legacy layout (D10). `Timestamp`, optional readable `Time`, `Run` (the run each row belongs to, empty between runs), `Sequence`, `Step`, then one column per channel with the unit in the header; one row per 100 ms frame with the mean of each channel.
  * *Every sample* (`layout: samples`): every stored sample at its full rate, one row each: `Timestamp` (µs), optional `Time`, `Run`, `Sequence`, `Step`, `Channel` (its label), `Key` (unique, also when two channels share a label), `Unit`, `Value` (exact: the shortest number that reads back as the stored value), `Status`. Nothing is averaged; the file is larger. The preview counts its rows (up to 2 million).
* **Process:** the channels are read in time order straight from SQLite (one cursor per channel, merged), so no temporary sort is needed.
* **Destinations:**
  * *USB stick* (`POST /api/export` with `device`): a job with progress events. It writes to the mounted stick and then runs `sync`. Detection, mounting (for the `wt-backend` user) and eject go through the agent (`usb.list / mount / eject`).
  * *Download to this device* (`GET /api/export/download` with the same fields as query parameters): for a laptop or phone on the Wi-Fi. The CSV is written while it is sent, so nothing is stored on the Pi. The touchscreen itself does not offer it.

## 15. Testing

* **Unit tests:**
  * derivations (airspeed formula against the calibration data points; the balance (D65): the platform balance's nominal matrix against its datasheet, what each preset measures, the transfer against the old 2D formula and the datasheet's model-point rule, the inverted mounting, the nominal scale, the fit against simulated load cases for both presets and its refusals);
  * formula parser (whitelist, fuzzing);
  * controller against the plant model (step response, saturation, signal loss);
  * watchdogs, with a fake clock.
* **Protocol tests:** simulated nodes ↔ NodeHub, covering handshake, adoption, config validation errors, reconnect, OTA flow and actuator lease expiry.
* **API tests:** FastAPI TestClient for the REST endpoints and the UI WebSocket snapshot/state.
* **Export:** golden-file comparison of a small recorded dataset.
* **CI** runs everything in demo mode, so no hardware is needed.

## 16. Resolved points

Idle compaction, the operator timeout and the export row model are agreed as written above (D43).
The web server is Uvicorn (D42).
