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
| D16 | **Updates: keep the phone-hotspot workflow.** The Pi's built-in WiFi joins the phone hotspot (saved network) for internet. The sensor-node link must therefore not depend on the built-in WiFi. | There is no wired network or reliable signal in the basement. The hotspot workflow has proven convenient. A €10 USB WiFi stick is acceptable if needed. |
| D17 | **Repository:** keep this repo. The old code moves to `legacy/`, the rewrite is developed on a branch and merged to `main` when it is ready and tested on the tunnel. | The tunnel Pi is offline and only updated on site, so `main` changes don't affect it in the meantime. |

**Proposed for D16 (to confirm):** connect the Pi to the existing tunnel router by
**Ethernet** (on its own subnet with a fixed IP) for the sensor nodes, and keep
the built-in WiFi free for the phone hotspot.

* This needs no new hardware, and the update workflow stays the same.
* The nodes and the hotspot work at the same time, so nodes are no longer disconnected during updates.
* One detail: the Ethernet profile must be set to `ipv4.never-default` so that the internet route goes through the hotspot and not through the internet-less router.
* The alternative is the Pi as access point on its built-in WiFi, plus a USB WiFi stick for the hotspot. That removes the router but adds a USB stick.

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
* **The tunnel saturates at about 85 % fan power, at about 20 m/s** (from the calibration data). The cause is not yet known: current limit, armature voltage, or the 0–10 V module reaching 10 V early.

## Open (still to decide or find out)

| Topic | Options / what is needed |
|---|---|
| Node link | Confirm the proposal for D16: Ethernet to the router (recommended), or Pi AP plus a USB WiFi stick. ESP-NOW through a gateway stays possible behind the backend's transport interface. |
| Drive mode | Is the cabinet run in tacho mode or armature-voltage mode, and is a tacho fitted? |
| Calibration units | Confirm that the PCE-PDA reference values are Pa, and that both instruments measured the same pitot tube. |
| Saturation cause | Measure the BNC voltage at 85 % and 100 % fan power. |
| Display | Touchscreen resolution (1080p assumed). Is the UI also used from laptops or phones on the tunnel network? |
