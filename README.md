# Wind Tunnel Controller

Control and measurement system for the institute's small wind tunnel:

* closed-loop **airspeed control** of the tunnel fan (through the drive cabinet's 0–10 V setpoint input),
* **ESP32 sensor nodes** over a wireless link for airspeed (pitot + Sensirion SDP811) and forces (3-cell HX711 force balance),
* continuous **logging**, test **sequences** and **CSV export** to USB,
* a touch-first **web UI** on a Raspberry Pi 5 with a 15.6" touchscreen.

## Status

The rewrite is built on the branch `claude/practical-thompson-4ts68z` and merged into `main`
through pull requests. Repository layout (see [docs/spec/conventions.md](docs/spec/conventions.md)):

| Path | Content |
|---|---|
| [`backend/`](backend/README.md) | Python backend (FastAPI/Uvicorn): controller, node link, recording, API, demo mode |
| `frontend/` | React + TypeScript touchscreen UI (follows the accepted [mockup](docs/mockup/README.md)) |
| `firmware/` | Generic ESP-IDF node firmware for the ESP32 sensor/actuator nodes |
| `ansible/`, `agent/`, `install.sh`, `windtunnel` | Provisioning, root agent, installer and CLI (Outpost model) |
| [`docs/`](docs/README.md) | Review of the old system, specs, decisions, hardware documentation |
| [`cad/`](cad/) | STEP files: ESP32 + Sensirion sensor case, touchscreen mount |
| [`legacy/`](legacy/) | The previous implementation, kept for reference only |

## Try it without hardware

```bash
cd backend && uv sync
uv run windtunnel-backend serve --mode demo --port 8000 --data-dir /tmp/wt
```

Demo mode simulates the fan, the tunnel and both sensor nodes (admin PIN `1234`).
