# 4. History and design decisions

This is a condensed reading of all 215 commits, from 2025-11-25 to 2026-01-28.
There is one author, and the commit messages were AI-generated: they
sometimes misdescribe the diff (`6944bbc`, `ca270dd`, `ac9db04`).

* No file was ever deleted. "Removed" features were cut out or commented out inside files.
* `app.py` grew from 83 lines to 5 279.
* Commits come in bursts of 5–10 minutes. That suggests a "try on the Pi, commit, try again" loop rather than local testing.

The full analysis, with every hash, is in
[review-notes/git-history.md](review-notes/git-history.md).

## 4.1 Timeline

| Date | Phase | Key commits |
|---|---|---|
| 2025-11-25 | Flask-SocketIO skeleton with mock data, install script. The server mode was changed four times on day one. | `81e499a`…`91eb5e5` |
| 11-26 | Settings page, uninstall, and about 20 commits to make a web "Update" button run `install.sh` as root. | `8a7d510`, `b1b0888`→`6806bc2` |
| 11-28 | Offline operation (vendored Socket.IO), settings API, SI units with display conversion, sparklines, fullscreen graph. | `fc18cc5`, `040d590`, `ea8f250` |
| 12-06/07 | Configurable channels, `eval` formulas. CSV logging, then replaced by SQLite the same night. Loop changed from 500 ms to 200 ms. | `e102b49`, `89521c0`, `cc55360`, `f6d2e1d` |
| 12-08/09 | 12 local Pi sensor drivers, developer mode, WiFi management with sudoers, USB export. | `4206c52`, `e2040cd`, `1b86f3b`, `72af949` |
| 2026-01-03/04 | A 17-commit struggle to read an HX711 from Pi 5 GPIO (lgpio, udev, world-writable gpiochip). Fan control was added, reverted after 5 minutes, then reimplemented. Safety heartbeat added. | `c82b5b8`, `1207eb1`/`7501fdd`/`17a25be`, `35fb43b` |
| 01-05/07 | Force balance, **ESP32 UDP channels, discovery, HTTP config, setup wizard**. Server mode flip-flop #2, gunicorn `post_fork` thread problems. | `edb67f5`, `98fd35e`, `f6052f7`, `0d017d8` |
| 01-15/19 | ESP32 management UI. Deleted channels kept coming back (blacklist added). Firmware template download. Settings backup during updates. | `2aa2e61`, `103f695`, `0edfda4` |
| 01-20/21 | 12 commits of fan PWM debugging: moved to GPIO12, 2 kHz, pigpio tried and dropped, **heartbeat disabled**. Server mode flip-flop #3. Wide CSV export. | `1429b58`, `3fb9931`, `ca270dd`, `6de60dc`, `8278b2f` |
| 01-21/24 | PID, relay auto-tune (the first version was fake), feedforward added then removed, unified control panel, e-stop button, sequences, system values logged. | `aab8ade`, `2ea3f75`, `1d80567`, `dc0ab5f`, `96dc57b`, `73c10b7` |
| 01-27/28 | CAD files; PlatformIO firmware for the SDP811 and HX711 nodes. | `e3e2efc`, `9a6bbc4` |

## 4.2 Decisions that flip-flopped

**Web server and concurrency.** This changed at least 12 times in three rounds:
gunicorn+eventlet, then gevent, then Werkzeug, then gunicorn gthread, then
gevent again, then gthread with a `post_fork` hook, then eventlet, and
finally **the Werkzeug dev server with `async_mode='threading'`, as root on
port 80**. The root cause was never written down. The code shows why it kept
breaking:

* The app uses many OS threads and blocking I/O (GPIO, `requests`, sqlite, `sleep`).
* These clash with greenlet monkey-patching.
* gunicorn's fork killed threads that had been started at import time.

eventlet and gunicorn are still pinned in `requirements.txt` but unused.

**Fan PWM backend.** It went through these stages:

1. lgpio `tx_pwm` on GPIO18 at 1 kHz.
2. gpiozero at 2 kHz.
3. GPIO12, because it "matches user's working configuration".
4. A forced RPi.GPIO factory.
5. Back to the auto-detected factory.
6. pigpio (which doesn't support the Pi 5).
7. Back to gpiozero auto.

The final choice is software-timed PWM. The messages say PWM worked in a
standalone script but not inside the service, and the cause was never
identified. The Pi 5's hardware PWM (RP1, `dtoverlay=pwm`) was never tried.

**Fan safety heartbeat.** It was added (`35fb43b`) and then disabled during PWM
debugging (`3fb9931`). It was never re-enabled.

**Sensor architecture.** It moved from generic bus types, to 12 local Pi
drivers, to ESP32 nodes over WiFi. The HX711 left the Pi two days after the
lgpio fight. **This is the main architectural decision: microcontrollers do
the timing-critical acquisition, and the Pi does UI, control and logging.**

**Logging.** CSV with rotation plus an in-memory buffer was replaced by
SQLite within about 12 hours.

**PID tuning.**

* The auto-tune multipliers changed four times (classic Ziegler–Nichols, then ×0.1, then ×0.5, then "empirical").
* Feedforward was added and removed within 5 minutes.
* A guard treating 0 m/s as invalid was added and then removed.

## 4.3 Abandoned or removed features

| Feature | Status at HEAD |
|---|---|
| Generic sensor types (`gpio_analog`, `i2c`, `spi`, `uart`) | removed |
| High-velocity alert | removed; no alarms exist |
| CSV logging, "Data Logging" toggle, "Update Interval" | commented out |
| Configurable fan settings (pin, frequency, min/max duty) | removed; hard-coded |
| Heartbeat auto-stop | code present, disabled |
| pigpio, gunicorn, gevent/eventlet | removed or unused |
| PID feedforward, PID zero-guard | removed |
| "Scan & Add Network Sensor" buttons | removed (wizard instead); ~400 lines of dead JS remain |
| Local Pi sensors, GPIO allocator | **still present**, but superseded by the ESP32 nodes |

## 4.4 Fragile areas (things fixed again and again)

1. Self-update from the web UI, which restarts its own service (about 20 commits). It was later backed up by a `settings.json` safeguard.
2. The server and concurrency model.
3. Fan PWM.
4. Pi 5 GPIO access.
5. PID and auto-tune (about 20 commits in three days, with structural bugs still present).
6. The UDP channel lifecycle: auto-created channels kept coming back.
7. The ESP32 management UI and the multiple firmware copies.
8. WiFi management.
9. Touch interaction on graphs.
10. API naming churn, which left duplicate keys behind.

## 4.5 Lessons for the rewrite

* Choose **one concurrency model** up front (for example a single asyncio event loop, or a small set of well-defined tasks). Start nothing at import time.
* The **control loop must read timestamped in-memory values** (never the DB). It must treat stale data as stale, never as 0.
* Make the fan driver a small, tested module with a **server-side watchdog** and an **atomic e-stop**. Use the Pi's **hardware PWM** if possible, or move PWM generation to a microcontroller.
* **Never fabricate data**, on the nodes or on the Pi. Simulation must be explicit and flagged.
* Adopt devices **explicitly**. Don't auto-create configuration from network traffic.
* Keep **one firmware source**, with secrets kept out of git.
* Add **tests** for anything that can be tested off-hardware, and **pin dependencies**. Keep state outside the checkout, and treat updates as a deployment step, not a button that runs a root shell.
* Write down *why* a decision was made. The history shows the same problems being rediscovered.
