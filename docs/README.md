# Wind tunnel controller — documentation

This folder documents the **existing** wind tunnel controller, as of commit
`9a6bbc4` (2026-01-28), as preparation for a full rewrite. It was produced
from a complete review of:

* the backend,
* both web pages,
* the ESP32 firmware and device protocol,
* the installer,
* the CAD folder,
* all 215 commits of history.

| Document | What it answers |
|---|---|
| [01 — System concept](01-system-concept.md) | What is this system *supposed* to do? Hardware, data flow, operator features. |
| [02 — Current implementation](02-current-implementation.md) | How does the existing code work? Architecture, threads, storage, HTTP/Socket.IO API, ESP32 protocol, frontend. |
| [03 — Known issues](03-known-issues.md) | What is wrong with it: safety, measurement, bugs, security, maintainability. |
| [04 — History and decisions](04-history-and-decisions.md) | How did it get here, which decisions flip-flopped, and what was abandoned? |
| [05 — Rewrite requirements](05-rewrite-requirements.md) | What must be kept, what should change, a suggested protocol and architecture, and open questions. |
| [Deployment guide](deployment-guide.md) | Installing on the Pi and as a demo in a Proxmox LXC, updating, rolling back, troubleshooting. |
| [Specs](spec/README.md) | Rewrite specifications: network and time, node protocol, node firmware, modularity principle (backend and frontend to follow). |
| [07 — Status and on-site checklist](07-status.md) | What is built and tested, what to check on the tunnel at the first install. |
| [On-site sheet](on-site.md) | One page for the first install: the order of steps in about an hour, what to check when something fails, the logs. |
| [08 — Ideas and open questions](08-ideas.md) | Improvements and decisions to discuss, collected by the December review. |
| [06 — Decisions log](06-decisions.md) | Decisions taken for the rewrite (stack, safety level, auth, data, AoA), established facts and what is still open. |
| [Hardware: fan drive](hardware/drive-controller.md) | Summary of the INVENT A 1207 SM DC drive manual (setpoint input, modes, protection), with the [scanned PDF](hardware/drive-controller-manual-INVENT-A1207SM.pdf). |
| [Hardware: airspeed calibration](hardware/airspeed-calibration.md) | SDP811-vs-reference calibration data, fitted correction curve, and what the data says about the tunnel (saturation at about 20 m/s, static fan map). |
| [Hardware: bill of materials](hardware/bill-of-materials.md) | Parts list of the current setup. |

> **Note:** the old code now lives under [`legacy/`](../legacy/). File paths and
> line numbers in documents 02–04 and in `review-notes/` refer to the old layout
> at commit `9a6bbc4`. For example, `app.py:1928` is now `legacy/app.py:1928`.

`review-notes/` contains the detailed per-area reviews with line-number
references. They are the evidence behind the documents above:

* [backend.md](review-notes/backend.md): working notes on `app.py` and `install.sh`
* [dashboard.md](review-notes/dashboard.md): `index.html`, `main.js` and `style.css`, including the full UI inventory and the client API table
* [settings-page.md](review-notes/settings-page.md): `settings.html`, including every modal, call and bug
* [firmware-and-protocol.md](review-notes/firmware-and-protocol.md): ESP32 firmware, the wire protocol from both ends, and protocol recommendations
* [git-history.md](review-notes/git-history.md): the commit-by-commit narrative, flip-flops, removed features and hardware facts

## Top findings in one screen

1. **A lost airspeed signal drives the fan to full power.** Stale UDP data reads as 0.0 and the PID chases it. The nodes also stream fake sine-wave data when a sensor is missing.
2. **There is no working watchdog, and the e-stop is a chain of browser requests.** The heartbeat stop is disabled (timeout = 0), although the UI says "Safety Active".
3. **Auto-tune uses data up to 5 s old** (it reads the DB, which is flushed every 5 s), so the "empirical" PID multipliers compensate for a bug.
4. **Logging is a 5 Hz sample-and-hold snapshot** and starts only after a browser connects.
5. **Load cells send raw counts. Airspeed uses a fixed air density.** Calibration is single-point and lives partly on the Pi.
6. **Real WiFi credentials are committed** in the firmware, and the repository is public.
7. **Structure:** a 5 300-line single module, threads started all over the place, 4–5 copies of the firmware, and about 2 350 lines of inline JS in the settings page.
