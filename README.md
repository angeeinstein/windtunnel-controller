# Wind Tunnel Controller

Control and measurement system for the institute's small wind tunnel:

* closed-loop **airspeed control** of the tunnel fan (through the drive cabinet's 0–10 V setpoint input),
* **ESP32 sensor nodes** over a wireless link for airspeed (pitot + Sensirion SDP811) and forces (3-cell HX711 force balance),
* continuous **logging**, test **sequences** and **CSV export** to USB,
* a touch-first **web UI** on a Raspberry Pi 5 with a 15.6" touchscreen.

## Status

**A full rewrite is in progress** on a development branch. The repository is
laid out as follows:

| Path | Content |
|---|---|
| [`docs/`](docs/README.md) | Review of the old system, rewrite requirements, decisions log, hardware documentation (drive manual, airspeed calibration, parts list) |
| [`cad/`](cad/) | STEP files: ESP32 + Sensirion sensor case, touchscreen mount |
| [`legacy/`](legacy/) | The previous implementation (Flask app, ESP32 firmware, installer), kept for reference only. It is not maintained. |

The new stack is a Python backend, a React + TypeScript frontend and new ESP32
firmware. See [`docs/06-decisions.md`](docs/06-decisions.md).
