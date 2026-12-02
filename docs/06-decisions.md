# 6. Decisions log (rewrite)

This log records decisions taken in discussion with the project owner, with
their reasons, so they don't get re-litigated later. Newest entries come last.

## 2026-12-02: Scope, stack and constraints

| # | Decision | Reason / notes |
|---|---|---|
| D1 | **Full rewrite from scratch.** The old project serves as inspiration and reference only, and no code is carried over. | The existing code is not worth refactoring (see [03](03-known-issues.md)). The concept stays: ESP32 sensor nodes over a wireless link, airspeed PID on the Pi, fan through 0–10 V. |
| D2 | **Backend: Python** (FastAPI / asyncio proposed). | Best fit for Pi hardware access, control and numerics. TypeScript types for the frontend are generated from the API schema. |
| D3 | **Frontend: React + TypeScript.** | Bundled locally (offline), touch-first, with a fast chart library. |
| D4 | **New ESP32 firmware**: one code base with a shared node core and per-sensor modules. | Replaces the 4–5 diverging copies. |
| D5 | **Safety level: convenience, not safety-rated.** | The drive cabinet has its own NOT-AUS, on/off buttons, current limit and protection, and a manual/external switch (see [hardware/drive-controller.md](hardware/drive-controller.md)). The fan is behind a mesh. The software provides a STOP button, a 0 V output on loss of the operator connection or airspeed signal, and never treats missing data as 0. |
| D6 | **Fan interface stays** as PWM → opto-isolated PWM→0‑10 V module → BNC external setpoint for now. | It works well enough. Improve with Pi 5 hardware PWM and a duty→voltage calibration table. A replacement such as an isolated I²C DAC can come later. |
| D7 | **Authentication: lightweight roles.** *Operator* needs no login: run the tunnel, sequences, export. *Admin* needs a password: settings, PID tuning, calibration, node management, updates. Optionally a *lecture mode* that limits what students can do. | Access to the basement lab is physically restricted. The tunnel is used in lectures about once a year. |
| D8 | **Web-based update stays a core feature**, but is redone properly: tagged releases, prebuilt frontend from CI, an updater that survives the app restart, rollback, and ideally ESP32 OTA from the same flow. | The button was very useful in practice. |
| D9 | **Data retention: keep as long as possible.** Delete the oldest data only when storage runs low. | |
| D10 | **Export starts out identical to the current one** (wide CSV to USB stick with Timestamp, Sequence, Step and one column per channel). | The existing format was what the users wanted. |
| D11 | **Prepare for angle-of-attack (AoA) control** without building the hardware. Sequences and the backend treat airspeed and AoA as setpoint axes. A future actuator node uses the same node protocol, and the UI shows AoA once such a node is adopted. | Planned but never built. A good self-contained student project, which the professor would welcome. |
| D12 | **The tunnel WLAN password is not sensitive.** It is an isolated router with no internet, used only for the tunnel. New firmware does not compile credentials in. | |

## 2026-12-02 (2): Hardware, network, language, repository

| # | Decision | Reason / notes |
|---|---|---|
| D13 | **UI language: English** only. Number formatting stays configurable. | Simpler, and the master's study group works in English. |
| D14 | **Nothing from the old runtime state is migrated** (settings, sequences, old DB), **except the airspeed calibration**. That is now documented and versioned in [hardware/airspeed-calibration.md](hardware/airspeed-calibration.md), with the raw data in CSV. | The old settings are easy to recreate. The calibration needs a reference instrument and a tunnel session. |
| D15 | **Airspeed calibration is configurable data on the Pi**: coefficients, measurement points, date and tubing setup. The default is `Δp = 19.516·s − 0.14052·s²`. Nodes send raw values. A UI wizard redoes the calibration. | There is one source of truth, and recalibrating needs no reflash. |
| D16 | **Updates: keep the phone-hotspot workflow** (or USB tethering): the Pi gets internet from the phone only while updating. *The network layout is superseded by D18.* | There is no wired network or reliable signal in the basement. The hotspot workflow has proven convenient. A €10 USB WiFi stick is acceptable if needed. |
| D17 | **Repository:** keep this repo. The old code moves to `legacy/`, the rewrite is developed on a branch and merged to `main` when it is ready and tested on the tunnel. | The tunnel Pi is offline and only updated on site, so `main` changes don't affect it in the meantime. |

## 2026-12-02 (3): Network, control assumptions, UI targets

| # | Decision | Reason / notes |
|---|---|---|
| D18 | **The Pi is the WiFi access point for the tunnel network. The external router is removed.** The built-in WiFi runs the AP, and the Pi has a fixed address on it, so nodes always know where the Pi is. **Internet for updates** comes through a **second interface**: a USB WiFi stick that joins the phone hotspot (a saved network), or USB tethering from the phone. Both are to be supported. This supersedes the network part of D16 and the Ethernet proposal. | One less device, no router admin login to remember, no changing IP addresses. The AP and the internet uplink stay independent, so nodes stay connected during updates. Running AP and client at the same time on the single built-in radio is not reliable, hence the second interface. |
| D19 | **The airspeed controller must not depend on the drive cabinet's mode or on a tacho signal.** The cabinet is most likely in armature-voltage mode, and the tacho is probably not connected; neither is certain. Design a robust PI(D) with anti-windup and output saturation awareness. Gains and any feedforward are identified on site. | The cabinet's configuration is uncertain. Controller details are a small part of the project and can be tuned at the tunnel. |
| D20 | **The touchscreen is the primary UI**: 15.6" at 1920×1080, mounted on the tunnel, used like the control cabinet. The UI should be **responsive enough to be usable on a phone or laptop** connected to the Pi's AP, but not optimised for that. | There is no other network in the basement. Remote use is a nice-to-have, which the Pi AP now makes possible. |

## 2026-12-02 (4): Node firmware concept

| # | Decision | Reason / notes |
|---|---|---|
| D21 | **One generic, modular node firmware, in the spirit of ESPHome**: flash once, then configure from the Pi which components run on which pins. **Unlike ESPHome**, configuration happens **at runtime**: one binary contains all drivers, and the Pi pushes a configuration document that the node stores and instantiates. Adding or changing a sensor needs no reflash. | More nodes can be added later, and a node can be repurposed without a toolchain. |
| D22 | **Nodes can do measurement *and* actuation.** For example, the angle-of-attack servo can run on the same node as the load cells. Actuator components have node-side safety: limits, rate limits and a configurable failsafe action when the link to the Pi is lost. | Prepares for AoA control (D11) and future active experiments. |
| D23 | **Framework: ESP-IDF**, not Arduino. | Native OTA with rollback, FreeRTOS control, proper drivers (i2c_master, LEDC/MCPWM, RMT), long-term maintainability. |
| D24 | **Over-the-air firmware updates are mandatory.** Use dual OTA partitions with automatic rollback if a new image doesn't come up and reach the Pi. The Pi serves the images, and they are part of the controller's release, so "update everything" covers the nodes too. | Nodes are mounted in the tunnel. Reflashing over USB should only be needed for the very first install. |
| D25 | **The node protocol is designed from scratch.** There is no compatibility with the legacy UDP/HTTP protocol. | The legacy protocol has the problems listed in [03](03-known-issues.md). |

## 2026-12-02 (5): Node link, addressing, provisioning, time

| # | Decision | Reason / notes |
|---|---|---|
| D26 | **Our own node protocol over a persistent WebSocket that the node opens to the backend.** There is no MQTT broker. The flow is:<br>• the node sends a `hello` with its identity, firmware version and driver catalogue;<br>• then bidirectional messages with request IDs: config, commands (reboot, OTA, tare, actuator setpoints…), replies and events;<br>• measurement data goes in batched frames (binary when the rates grow);<br>• liveness comes from WebSocket ping/pong plus the connection state.<br>OTA images are downloaded by the node over HTTP from the backend. | The backend is the only consumer, so a broker adds a service without real benefit here. Backend restarts during updates are acceptable, and nodes simply reconnect. One mechanism (WebSocket) serves browsers and nodes alike. FastAPI handles WebSockets natively, and ESP-IDF ships `esp_websocket_client`. Batched data over TCP comfortably covers the expected rates (HX711 at 10–80 Hz, pitot at ~100 Hz). A UDP side channel can be added later in a new protocol version if a future node needs kHz streaming. |
| D27 | **Addressing.** The Pi AP has a fixed address. **Proposed: `10.42.0.1/24`**, NetworkManager's default for a shared AP. Avoid `192.168.1.x`, which collides with common home, router and tethering subnets. The Pi runs DHCP for the nodes. **Node IPs don't matter**, because nodes connect to the Pi and are identified by a MAC-derived device ID, never by IP. A node finds the server in this order: configured host, then the DHCP gateway address, then mDNS `windtunnel.local`. No broadcast discovery is needed. | This is robust if the network ever changes, e.g. to an institute WLAN. |
| D28 | **Simple onboarding of new nodes from the web UI.**<br>• *ESP plugged into the Pi's USB:* the backend flashes it with esptool and writes the provisioning data (AP credentials, server address, device name). This works from any client, including the touchscreen.<br>• *ESP plugged into a laptop:* Web Serial (esptool-js) in the browser. It needs a Chromium-based browser and a secure context (`localhost` or HTTPS), so it is a secondary path.<br>After the first flash, everything is over the air. | Onboarding a node needs no toolchain. |
| D29 | **Time.** Fit the Pi 5's **RTC backup battery** (official rechargeable ML-2020 cell; enable charging with `dtparam=rtc_bbat_vchg` only for a rechargeable cell). Sync over NTP whenever the update uplink has internet. The Pi serves time to the nodes (SNTP via chrony, or a time-sync exchange in the protocol), and nodes timestamp their samples. | All data has a plausible date and time, and samples from different nodes can be aligned. |

## 2026-12-02 (6): Modularity, and the node specs written down

| # | Decision | Reason / notes |
|---|---|---|
| D30 | **Modularity as a design principle, where it is cheap.**<br>• Everything measured or commanded is a *channel*, and channel sources are pluggable: node drivers, backend source adapters (e.g. a laser Doppler anemometer over USB/Ethernet), derived channels.<br>• Controllable quantities are *setpoint axes* (airspeed, AoA, future actuators).<br>• Calibrations are versioned data.<br>Details in [spec/README.md](spec/README.md). | New sensors, actuators or instruments should fit without redesign. It is not a goal to support everything. |
| – | The node-side decisions D18 and D21–D29 are specified in [spec/network-and-time.md](spec/network-and-time.md), [spec/node-protocol.md](spec/node-protocol.md) and [spec/node-firmware.md](spec/node-firmware.md). | |

## 2026-12-02 (7): Product focus, data, deployment

| # | Decision | Reason / notes |
|---|---|---|
| D31 | **Recording is continuous.** Everything is logged all the time at full rate. A **run** is a labelled time range (name, notes, start/end), created manually or by a sequence, and is used for browsing and export. | Simplest model. The tunnel is used experimentally, not as a production test rig. |
| D32 | **Product focus: hands-on manual operation.** The main use is students setting an airspeed by hand, watching live measurements and seeing how setup and conditions affect measurement quality. **Sequences, test matrices (airspeed × AoA sweeps) and automated evaluation are optional modules.** The architecture keeps room for them, but they are not the priority. | This is the students' first hands-on contact with a wind tunnel. |
| D33 | **Derived quantities live on the backend. Nodes send raw values.**<br>• Built-in, tested derivations where the physics matters: calibrated airspeed from Δp and density, balance forces and moment from the load cells and the balance geometry.<br>• **User-defined virtual channels**: formulas over channels and **named constants** (reference area, chord, …) with a safe expression evaluator, for C_L, C_D, L/D etc. Presets are provided for the common coefficients. | Combines the flexibility of the old "calculated sensors" with correctness for the core quantities. |
| D34 | **No offline (USB-stick) update path.** Updates are installed from the internet over the phone uplink. | It was never needed, and the hotspot workflow is simpler. |
| D35 | **The Pi is provisioned and updated the way the Outpost project does it.** The repository describes the whole system and is applied locally with **Ansible**; install = update = repair. A one-line installer and a `./windtunnel` CLI drive it. A small **root agent with a fixed list of actions** lets the web UI run updates and repairs as **transient systemd jobs**. Details in [spec/deployment.md](spec/deployment.md). | It has proven reliable on the Outpost (angeeinstein/outpost). A fresh SSD becomes a complete wind tunnel controller with one command. |
| D36 | **No Docker.** The backend runs natively as a systemd service. | One application with direct hardware access (PWM, USB serial for flashing nodes). Docker would add complexity without benefit. |

## 2026-12-02 (8): Access and operator controls (supersedes parts of D7)

| # | Decision | Reason / notes |
|---|---|---|
| D37 | **One admin PIN, no user accounts.**<br>• Everything for running the tunnel is open without the PIN: airspeed and manual fan power, runs, export, sequences, zero/tare, model constants (AoA by hand, chord, span), display settings, and viewing every screen.<br>• The PIN guards: software and node firmware updates, node configuration and adoption, network and time changes, new calibrations, controller tuning, formula-channel definitions, PIN change, restart and shutdown.<br>• Unlocking lasts 10 minutes. A lecture mode is not needed for now. | Small, trusted user group. The PIN mainly says "don't change this" rather than enforcing security. |
| D38 | **Airspeed input: slider + step buttons + numeric keypad.** The slider is for coarse setting, the ±0.1 / ±1 m/s buttons for fine steps, and tapping the value opens a keypad for an exact number. **Manual fan power** has the same controls and needs no PIN. | Both coarse and precise input on a touchscreen. |
| D40 | **Mockup accepted as the frontend design.** Build it as shown, including the value cards with their 5 s spread and the live-updating slider.<br>• The airspeed slider and setpoint range is **0–30 m/s**: the tunnel is expected to reach about 30 m/s, although the legacy calibration data saturated near 20 m/s. That cause is still open.<br>• The **admin lock button in the header is kept for now** and reviewed during testing, because it may confuse students. | Owner review of the mockup, 2026-12-02. |
| D41 | **Demo mode / profile.** The complete system runs on any Linux machine (Proxmox LXC, VM, laptop) with a simulated fan, plant and nodes. The simulated nodes speak the real node protocol. It is installed with the same installer (`--profile demo`) and is used for demos, teaching, development and CI. Simulated data is always flagged and badged. | Replaces the legacy LXC test setup, which was used to show the UI to others. See [spec/backend.md](spec/backend.md) §2, §13. |
| D42 | **Web server: Uvicorn (ASGI), one process, one worker; no Gunicorn, no eventlet/gevent.** FastAPI runs inside Uvicorn's single asyncio event loop, and all background tasks start in the app's lifespan in that same loop. It is started directly by systemd and binds port 80 with `CAP_NET_BIND_SERVICE` (not root). The same app serves the built frontend, so no nginx is needed. | Gunicorn forks worker processes, which killed threads started at import time and needed the `post_fork` workarounds. Its eventlet/gevent workers monkey-patch the standard library and clashed with plain threads and blocking hardware calls. Those caused the legacy server flip-flops. |
| D43 | **Backend open points resolved:** idle compaction to 1 s means after 10 min idle; fan ramps down when no UI client has been connected for 60 s while running; export uses one row per 10 Hz frame, with optional full-rate raw rows. | Owner agreed, 2026-12-02. |
| D44 | **Implementation choices made during the build.**<br>• Firmware pinned to PlatformIO `espressif32@6.13.0`, i.e. ESP-IDF 5.5.3 (the newest platform ships IDF 6.x).<br>• Software updates track `main` (`git pull` + apply). Node firmware images are built by CI on `fw-v*` tags; `firmware/VERSION` pins the version, and apply downloads and verifies it.<br>• Airspeed controller: PI + feedforward with integral separation (integrate only within ±1 m/s). Defaults Kp 3, Ki 1.2 come from the plant model and are tuned on site.<br>• Frontend: React 19, Vite, TypeScript, zustand, self-hosted fonts, no UI kit or chart library. | Build, 2026-12-02/03. Status and on-site checklist: [07-status.md](07-status.md). |
| D45 | **Nodes report raw values only; zero and tare live in the server's calibration.** The node-side `zero`/`tare` actions and their NVS offsets are removed. Zero and tare are taken on the Calibration or Tunnel screen, with the still-air interlock, and stored as part of the versioned calibration. | Two offsets (one on the node, one in the server's calibration) silently fought each other: taring on the node shifted the raw counts under an unchanged server tare (Codex review on PR #1). D30 point 4: calibrations are data, in one place. Also: the raw values stay in the recording, so measurements can be recalculated if a calibration turns out wrong; the still-air interlock and the calibration history live in one place; the calibration belongs to the sensor, so it survives swapping or reflashing an ESP32; and the maths can change without a firmware release. |
| D46 | **The admin PIN is kept as it is, has 4 digits by default, and `./windtunnel info` shows the current one.** It is stored in plain text in the backend's settings (no hash). The backend makes the first PIN at its first start: 4 random digits on the tunnel, `1234` in a demo (the installer no longer makes a PIN file). A PIN of 4 to 8 digits can be set in the UI (System, Change PIN), entered twice on the same PIN pad, so it may start with 0. The PIN dialog shows as many dots as the PIN has and unlocks on the last digit; in a demo it shows the PIN while it is still `1234`. | Owner's decision, 2026-12-02. The PIN only says "don't change this" (D37). Physical access to the tunnel is already restricted: it stands in the basement of another institute (automotive engineering), whose secretariat grants door access one person at a time, even to professors; students get it only when they work on the tunnel, and a lecture group is let in by the professor. So the people who reach the touchscreen are already trusted, and anyone with a shell on the Pi can change everything anyway, so showing the PIN there hides nothing. 6 digits were more than needed, and the dialog showed 4 dots for a 6-digit PIN. |
| D39 | **A clickable UI mockup** is the reference for the frontend. It lives in [mockup/](mockup/) and runs on a simulated tunnel. | Try the workflow before building it. |

## Facts established

* **Fan drive:** INVENT A 1207 SM, a thyristor DC motor controller from 1987, with external setpoint 0–10 V on BNC and tacho input at 10 V/1000 rpm. Full summary: [hardware/drive-controller.md](hardware/drive-controller.md).
* **Force balance:** self-built with **1 load cell for drag and 2 load cells for lift**. The two lift cells together also allow the pitching moment to be computed. Exact geometry is still to be measured. The old geometry formulas and calibration factors live in `settings.json` on the Pi; they were never committed.
* **PWM→0‑10 V module:** JZK 3-pack "PWM to 0-10V" converter (optically isolated, potentiometer for adjustment). Linearity unknown.
* **Hardware:**
  * Raspberry Pi 5 (8 GB) **booting from a 256 GB NVMe SSD**.
  * 15.6" Missun portable USB-C touchscreen.
  * ESP32-WROOM-32 DevKitC nodes.

  See [hardware/bill-of-materials.md](hardware/bill-of-materials.md).
* **Load cells:** cheap generic HX711 boards and load cells from Amazon, in a balance built by another student. It may be replaced in future, so the force path must not hard-code this balance. Generic HX711 boards usually run at **10 SPS** (RATE pin to GND). 80 SPS needs a board modification.
* **The tunnel saturates at about 85 % fan power, at about 20 m/s** (from the calibration data). The cause is not yet known: current limit, armature voltage, or the 0–10 V module reaching 10 V early. The fan-power axis went through the uncalibrated PWM→0‑10 V module, so treat power-related numbers as rough.
* **Calibration reference:** a separate handheld PCE-PDA instrument (in Pa) with its own Prandtl tube, placed next to the tunnel's Prandtl tube. It did not share the same tube.

## Open (still to decide or find out)

| Topic | Options / what is needed |
|---|---|
| Saturation cause | Optional: measure the BNC voltage at 85 % and 100 % fan power on the next visit. |
| Update uplink hardware | USB WiFi stick vs. USB tethering. Support both in the network setup; buy a stick if tethering proves awkward. |
