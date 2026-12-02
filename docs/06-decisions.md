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

## Facts established

* **Fan drive:** INVENT A 1207 SM, a thyristor DC motor controller from 1987, with external setpoint 0–10 V on BNC and tacho input at 10 V/1000 rpm. Full summary: [hardware/drive-controller.md](hardware/drive-controller.md).
* **Force balance:** self-built with **1 load cell for drag and 2 load cells for lift**. The two lift cells together also allow the pitching moment to be computed. Exact geometry is still to be measured. The old geometry formulas and calibration factors live in `settings.json` on the Pi; they were never committed.
* **PWM→0‑10 V module:** JZK 3-pack "PWM to 0-10V" converter (optically isolated, potentiometer for adjustment). Linearity unknown.

## Open (still to decide or find out)

| Topic | Options / what is needed |
|---|---|
| Wireless link to the nodes | (a) the Pi as WiFi AP for the nodes, with internet for updates over Ethernet, phone USB tethering or a USB WiFi stick; (b) keep the external router and connect the Pi to it by Ethernet, leaving the Pi's WiFi free for internet; (c) ESP-NOW through a USB gateway ESP32. Bluetooth is not recommended. The backend keeps the transport behind an interface either way. |
| Drive mode | Is the cabinet run in tacho mode or armature-voltage mode, and is a tacho fitted? This decides how much work the airspeed loop has to do. Should we tap the tacho for RPM logging later? |
| Old runtime data | Copy `settings.json`, `sequences.json` and `sensor_data.db` off the Pi (formulas, calibration, PID gains, real recordings for plant identification). |
| Display | Touchscreen size and resolution. Is the UI also used from laptops? |
| Storage | SD card or SSD on the Pi (wear from continuous logging)? |
| UI language | German, English, or both (i18n)? |
| Load cells | Capacities, and whether the HX711 boards run at 10 or 80 SPS (this limits the force sample rate). |
| Repository | Tag the old state (`legacy-v1`) and rebuild in this repo, or start a fresh repo? |
