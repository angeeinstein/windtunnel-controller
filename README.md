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

## Install

One line installs everything, and the same line later updates an existing install. It
downloads the small starter script `install.sh` from `main`. That clones this repository
to `~/windtunnel-controller` (or gets the newest version), installs the Ansible
toolchain, asks for the Wi-Fi country and time zone, and applies everything. The real
installation steps live in the repository, so the line stays the same when they change.

**On the tunnel's Raspberry Pi 5** (Raspberry Pi OS with desktop, Debian 13 "Trixie",
Wi-Fi left empty in the Imager, internet through a USB Wi-Fi stick, phone or cable), as
your normal user, not root:

```bash
curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash
```

Restart when it says so, then run `./windtunnel apply` once more. The full steps,
including the access point and the touchscreen, are in the
[deployment guide](docs/deployment-guide.md#install-on-the-tunnels-raspberry-pi).

**Demo with simulated fan, tunnel and nodes** on any Debian 13 machine, for example a
Proxmox container (Debian 13 template, unprivileged, *nesting* on, 2 cores, 2 GB
memory, 8 GB disk). In the container's console as root:

```bash
apt update && apt install -y curl
```

```bash
curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash -s -- --profile demo
```

Then open `http://<address>/`. `./windtunnel info` shows the address and the admin PIN
(a random one, made at the first install).

**Afterwards**, in `~/windtunnel-controller`:

| Command | What it does |
|---|---|
| `./windtunnel update` | Gets the newest version and applies it (also: Admin → System → Update in the UI) |
| `./windtunnel apply` | Repairs: puts the current version back in place |
| `./windtunnel rollback` | Goes back to the version before the last update |
| `./windtunnel info` | Addresses, the access point's passphrase, the first admin PIN |

More in the [deployment guide](docs/deployment-guide.md): updating, rolling back, the
network, the demo and troubleshooting.

## Develop without installing

Run only the backend in demo mode, without the installer:

```bash
cd backend && uv sync
uv run windtunnel-backend serve --mode demo --port 8000 --data-dir /tmp/wt
```

Demo mode simulates the fan, the tunnel and both sensor nodes. Run this way, without
the installer, the admin PIN is `1234`.
