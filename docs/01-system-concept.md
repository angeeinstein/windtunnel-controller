# 1. System concept — what the wind tunnel controller is supposed to do

This document describes the *intent* of the project, independent of how the
current code implements it. It is reconstructed from the code, the firmware,
the CAD files and the full git history (215 commits, Nov 2025 – Jan 2026).
Items marked **(keep)** are the parts the owner wants preserved in a rewrite.

## 1.1 Purpose

A small university wind tunnel originally only had an arbitrary "power
setting" for its fan. This project turns it into a **speed-controlled** tunnel:

* The operator chooses a **target air velocity in m/s** and a closed loop
  (PID) adjusts the fan until the measured velocity matches. **(keep)**
* While the tunnel runs, **forces on the model** (lift, drag, and a third
  channel) are measured and logged together with the airspeed. **(keep)**
* Both measurements come from **external ESP32 sensor nodes connected over
  WiFi**. **(keep)**
* Everything is operated from a **touchscreen next to the tunnel**, and the
  recorded data is taken away as CSV on a **USB stick**.

## 1.2 Physical setup

```
                        tunnel WLAN (dedicated SSID)
        ┌──────────────────────────────────────────────────────────┐
        │                                                          │
┌───────┴────────┐   UDP data / HTTP config   ┌──────────────────┐ │
│ ESP32 "pitot"  │ ─────────────────────────▶ │                  │ │
│ SDP811-500Pa   │                            │  Raspberry Pi 5  │ │
│ (Δp + temp)    │                            │  + 1080p touch   │ │
└────────────────┘                            │  screen (kiosk)  │ │
┌────────────────┐   UDP data / HTTP config   │                  │ │
│ ESP32 "balance"│ ─────────────────────────▶ │  web app (UI,    │ │
│ 3× HX711 load  │                            │  PID, logging)   │ │
│ cells          │                            └───────┬──────────┘ │
└───────┬────────┘                                    │ GPIO12 PWM │
        └─────────────────────────────────────────────┼────────────┘
                                                      ▼
                                       PWM → 0‑10 V converter module
                                                      ▼
                                          fan drive (VFD / EC fan,
                                          0‑10 V speed input)
```

| Component | What we know |
|---|---|
| Controller | **Raspberry Pi 5**, Raspberry Pi OS (Debian, NetworkManager). 1080p touchscreen in a 3D-printed mount (`cad/windtunnel-touchscreen-mount.step`, includes a Sub-D connector mount). |
| Fan output | Pi **GPIO12 (physical pin 32)**, PWM at **2 kHz**, into an opto-isolated **PWM→0‑10 V converter** (JZK module). The converter feeds the **BNC external-setpoint input** of the fan's drive cabinet: an **INVENT A 1207 SM** thyristor DC motor controller from 1987, which has its own NOT-AUS, current limit and manual/external switch (see [hardware/drive-controller.md](hardware/drive-controller.md)). No RPM or power feedback is used today, although the cabinet has a tacho input at 10 V/1000 rpm. |
| Airspeed node | ESP32 (`esp32dev`) + **Sensirion SDP811‑500Pa** differential-pressure sensor on a pitot tube. I²C SDA=GPIO16, SCL=GPIO5, address 0x26. Housing: `cad/windtunnel-sensirion-esp32-case.step`. ±500 Pa ≈ 28–29 m/s max, matching the UI's 0–30 m/s range. |
| Force node | ESP32 + **three HX711** load-cell amplifiers on a self-built force balance: **1 drag cell and 2 lift cells**. The two lift cells together also give the pitching moment. Firmware keys are "lift" (DOUT 16 / SCK 4), "drag" (17 / 5) and a third cell (18 / 19) keyed `temp`, but that one is a load cell. |
| Network | ESP32s join a dedicated tunnel WLAN; the Pi is on the same network. The system is expected to work **without internet** (Socket.IO client is vendored, no CDNs). |

Measured plant behaviour (from a code comment in the history): manual PID gains
**Kp=2, Ki=3.5, Kd=1** worked; a relay test gave Ku≈9.6, Tu≈15 s (but see
[03-known-issues](03-known-issues.md) — the relay test was run on data up to
5 s stale, so Tu is probably inflated). A minimum fan output of ~15 % is used.

## 1.3 Data flow (concept)

1. **Acquisition on microcontrollers.** Timing-sensitive sampling (HX711
   bit-banging, high-rate I²C reads) runs on the ESP32s, not the Pi. This was
   a deliberate move after a painful attempt to read an HX711 directly from the
   Pi 5 GPIO (Jan 2026).
2. **Discovery.** Each ESP32 broadcasts an announcement on UDP **5555** every
   3 s (id, IP, MAC, type, firmware, list of value keys).
3. **Adoption/configuration.** From the settings page, the operator adopts a
   discovered node. The Pi tells the node over **HTTP** where to stream
   (`POST /config` with target IP/port/rate/id, then `POST /start`).
4. **Streaming.** Nodes send JSON over UDP (default port **5000**):
   `{"id":"node","values":{"pressure":87.3,"temp":24.1}}`. Each value key becomes
   a sensor channel on the Pi (`node_pressure`, `node_temp`, …).
5. **Derived quantities on the Pi.** Raw channels are turned into physical
   quantities by user-defined **calculated channels**:
   * airspeed `v = sqrt(2·Δp/ρ)` from the pitot Δp,
   * lift / drag from the three load cells with tare, a geometric formula
     (lever arms) and a calibration factor ("force balance"),
   * ratios such as L/D.
6. **Control.** A PID loop on the Pi reads the airspeed channel and sets the
   fan PWM. Setpoint changes are rate-limited (3 m/s per second).
7. **Logging.** All channels, plus fan output and PID setpoint, are stored
   continuously in a local database with a rolling retention (default 24 h),
   tagged with the running sequence/step.
8. **Export.** The operator picks a time range and a mounted USB stick and gets
   a wide CSV (one column per channel).

## 1.4 Operator features (what the UI offers)

**Dashboard (touchscreen main screen)**
* Live value cards for every visible channel, with a ~10 s sparkline; tap a
  card for a full-screen, pinch-zoomable history graph (up to ~30 min back).
* Unified control panel with a **PID / Manual** toggle:
  * PID: target-airspeed slider (0–30 m/s), Start/Stop, live target/actual/fan %.
  * Manual: fan power slider 0–100 %.
* Always-visible red **STOP** in the status bar.
* **Sequences** (test programs): ordered steps of type *hold*, *ramp*,
  *step*, *sine* (airspeed vs time), optional loop, pause/resume, live
  progress and a timeline preview. A placeholder exists for a servo
  (angle-of-attack) per step — never implemented.
* Export to USB with time range (all / last N minutes / last N hours).
* Status bar: connection, WiFi signal, help, settings.

**Settings page**
* Display: units (m/s, km/h, mph; °C/°F/K), decimal places, dark mode
  (non-functional), developer mode, system name.
* Data retention hours, clear all data.
* Sensor/channel management: add/edit/delete channels, type-specific forms,
  colours, dashboard visibility, connection test.
* ESP32 **setup wizard** (discover → configure → create channels → start) and a
  per-device management dialog (status, rate, rename, start/stop).
* Force-balance **calibration wizard** (tare 3 cells → apply known force →
  compute factor → save).
* Fan/PID settings: Kp, Ki, Kd, minimum fan %, which channel is airspeed, and a
  relay **auto-tune**.
* Pi WiFi management (scan, connect), internet check.
* **Self-update** from GitHub (git pull + reinstall + restart) with streamed log;
  version display.
* Reset to defaults.

## 1.5 Non-functional expectations that emerged

* Runs **headless as a service** on the Pi, starts on boot, kiosk browser on the
  touchscreen, other devices on the LAN can open the UI too.
* **Offline** operation; internet only for updates.
* **Touch-first** UI, European number formatting (decimal comma).
* All internal data in **SI units**; unit conversion only for display.
* Settings and calibration must **survive updates** (a backup/restore step was
  added after settings were apparently lost once).
* Safety: an emergency stop that always works, and the fan should stop if the
  operator UI disappears (a heartbeat watchdog existed but is disabled today).

## 1.6 Things that were tried and are *not* part of the concept anymore

* Sensors wired directly to the Pi (12 drivers: HX711, ADS1115, BMP280,
  SDP811, DHT22, DS18B20, MCP3008, MPU6050, XGZP6847A, BME280, INA219,
  VL53L0X). Superseded by the ESP32 nodes but never removed from the code.
* Mock data sensors (only kept for developer mode).
* CSV file logging with rotation (replaced by SQLite after one day).
* gunicorn/eventlet/gevent deployments, pigpio — see [04-history-and-decisions](04-history-and-decisions.md).
