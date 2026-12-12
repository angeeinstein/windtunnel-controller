# Build conventions (shared by all parts)

These are the fixed interfaces between the backend, frontend, firmware and
deployment parts of the rewrite. Change them only together with every part
that uses them.

## Repository layout

```
backend/            Python package `windtunnel` (uv project, Python 3.13)
frontend/           React + TypeScript (Vite); `npm ci && npm run build` → frontend/dist/
firmware/           ESP-IDF node firmware (PlatformIO, one env per chip: esp32, esp32s2, esp32s3, esp32c3, esp32c5, esp32c6); firmware/VERSION = pinned node firmware version
agent/              Root agent `windtunnel_agent.py` (Python stdlib only)
ansible/            site.yml, roles: base, network, kiosk, app, agent; group_vars
install.sh          One-line installer (clone/pull, setup, apply)
windtunnel          CLI wrapper around ansible-playbook (setup, plan, apply, update, rollback, info, logs, demo-reset)
config/local.yml    Device settings, not in git
legacy/             Old implementation, reference only
docs/               Documentation and specs
```

## Installed layout on the target

| Path | Content |
|---|---|
| `~<admin>/windtunnel-controller` | The git checkout, owned by the admin user. This is the source of truth. |
| `/opt/windtunnel/app/` | Deployed copy of `backend/` and `frontend/dist/`, made by the `app` role from the checkout |
| `/opt/windtunnel/venv/` | Backend virtualenv (`uv sync --frozen` into it) |
| `/opt/windtunnel/bin/pwm-off` | Script that sets the fan PWM to 0. Used by `ExecStopPost`. |
| `/etc/windtunnel/config.toml` | Backend configuration (below), written by Ansible |
| `/etc/windtunnel/secrets/` | `node_token`, `ap_psk`. Mode 0640, group `wt-backend`. |
| `/etc/windtunnel/tls/` | `cert.pem` (0644), `key.pem` (0640, group `wt-backend`): the self-signed HTTPS certificate for `<hostname>.local`, `10.42.0.1` and the machine's address at the install, made once (D54). |
| `/var/lib/windtunnel/` | Database, exports in demo mode, the provisioning image while a node is flashed. Owner `wt-backend`. Nothing running as root writes, chmods or chowns anything in it. |
| `/var/lib/windtunnel-firmware/` | Node firmware, `<version>/` with `manifest.json` and the images of one build per chip (`esp32-firmware.bin`, `esp32s3-firmware.bin`, …). Owner root, mode 0755 (files 0644): written by apply, read and served by the backend. |
| `/var/lib/windtunnel-agent/` | The agent's job records and logs (`jobs/`), copies of images being flashed (`flash/`). Root only. |
| `/run/windtunnel-agent/agent.sock` | Agent socket, group `wt-backend`, mode 0660 |

The **system user** `wt-backend` (no login; D68) runs the backend. Its groups are
`gpio`, `dialout`, `plugdev` where they exist.

## Backend

* Console script **`windtunnel-backend`**, with the subcommand `serve` (`windtunnel-backend serve --config /etc/windtunnel/config.toml`). It runs Uvicorn with one worker and the app factory `windtunnel.app:create_app`.
* Environment overrides: `WT_CONFIG` (path), `WT_MODE`, `WT_DATA_DIR`, `WT_PORT`.
* Simulated nodes standalone: `python -m windtunnel.sim.nodes --server ws://host/api/nodes/ws --token <token>`.
* systemd unit `windtunnel.service`:
  * `Type=notify`, `WatchdogSec=5`, `User=wt-backend` (D68), `AmbientCapabilities=CAP_NET_BIND_SERVICE`;
  * `ExecStopPost=/opt/windtunnel/bin/pwm-off` (hardware only);
  * `Restart=always`.

### `/etc/windtunnel/config.toml`

```toml
mode = "hardware"                 # hardware | demo | dev
host = "0.0.0.0"
port = 80
data_dir = "/var/lib/windtunnel"
frontend_dir = "/opt/windtunnel/app/frontend"
firmware_dir = "/var/lib/windtunnel-firmware"
firmware_version = "1.0.0"   # written by apply from firmware/VERSION: OTA and flashing use exactly this
secrets_dir = "/etc/windtunnel/secrets"
agent_socket = "/run/windtunnel-agent/agent.sock"   # empty = everything simulated (tests, development)
agent_simulate = ["usb", "ap", "uplink", "time", "system", "serial"]   # a demo: groups simulated; [] on the tunnel

[fan]
pwm_chip = 0          # /sys/class/pwm/pwmchip<N>
pwm_channel = 0       # GPIO12 = PWM0 channel 0 with dtoverlay=pwm,pin=12,func=4
frequency_hz = 2000

[sim]
nodes = ["pitot", "balance", "balance6"]  # simulated nodes started in demo/dev mode
```

## Node link

* `ws://<server>:80/api/nodes/ws`. The default server is `10.42.0.1`.
* Firmware images are served at `http://<server>/firmware/<file>`.
* **Provisioning NVS** (partition `prov`, namespace `prov`): string keys `ssid`, `psk`, `server` (host or host:port), `token`, `name` (optional).
* Node runtime config: NVS partition `nvs`, namespace `wt`, key `config` (JSON string).

## Agent protocol

* One JSON request per connection on the Unix socket, terminated by `\n`: `{"action": "<name>", "args": {…}}`.
* The response is a single JSON line: `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}`.
* Long actions return `{"ok": true, "result": {"job": "<id>"}}` and run in a transient systemd unit, one job at a time: while one runs, another job and `system.reboot` / `system.shutdown` are refused (`code: busy`).
* These result shapes are the contract. The backend's `SimulatedAgent` returns exactly the same shapes, so the demo exercises the same backend and UI code as the Pi. In a demo the backend's `DemoAgent` sends the groups in `agent_simulate` (by the part before the dot: `usb`, `ap`, `uplink`, `time`, `system`, and `serial` unless real nodes are tried) to the simulated agent and everything else, software updates, repair and rollback with their jobs, to the real agent.

| Action | Args | Result |
|---|---|---|
| `ping` | – | `{version, profile}` |
| `job.status` | `{job}` | `{job, kind, title, state: running\|done\|failed, exit, created, finished, log_tail}` |
| `job.log` | `{job, offset}` | `{text, offset, state}`: the log from `offset` on |
| `job.list` | – | `{jobs: [job.status without log_tail]}` |
| `update.check` | – | `{behind (null if unknown), commits: [{commit, date, subject}], branch, commit, detached, previous, fetch_error}` |
| `update.install` · `apply` · `rollback` | – | `{job}` |
| `uplink.status` | – | `{state: none\|connected\|internet, device, type, connection, gateway}` (the default route) |
| `uplink.list` | `{scan}` (default true) | `{adapters, saved: [{ssid, active}], visible: [{ssid, signal, security, in_use}]}` |
| `uplink.join` | `{ssid, psk}` | `{saved, connected, message}` |
| `uplink.forget` | `{ssid}` | `{forgotten}` |
| `ap.get` | – | `{ssid, channel, psk, active, interface, pending: {revert_in} \| null}`. The backend never passes `psk` on without the admin PIN. |
| `ap.set` | `{ssid, psk, channel}` | `{changed, revert_in}`: reverted after `revert_in` s unless `ap.confirm`; refused while an earlier change waits |
| `ap.confirm` | – | `{confirmed}` |
| `usb.list` | – | `{devices: [{device, disk, label, fstype, size (bytes), model, mountpoint, mounted_elsewhere, supported}]}` |
| `usb.mount` · `usb.eject` | `{device}` | `{mountpoint}` (at `/run/windtunnel/usb/<label>`, owned by `wt-backend`) · `{ejected}` |
| `serial.list` | – | `{ports: [{port, by_id, description, usb_id}]}` |
| `serial.detect` | `{port}` | `{chip, name}`: which chip is on the port (esptool connects and reads its MAC), e.g. `esp32s3`, `ESP32-S3` |
| `serial.monitor` | `{port, seconds?, restart?}` (10–300, default 120) | `{job}`: the node's console as the job's log (115200 baud, in esptool's environment for pyserial). A board behind a USB-serial adapter is restarted first, so its console starts from the top; one on the chip's own USB (vendor `303a`) only with `restart: true`, and is read again when it comes back after restarting. |
| `job.stop` | `{job}` | `{stopping}`: ends a `serial.monitor` job early; any other job is refused (a flash or an update stopped halfway would leave it half written). |
| `serial.flash` | `{port, chip, images: [{offset, path}]}` | `{job}` (esptool, with `--chip` the detected chip: a different board on the port is refused). Each `path` is in `firmware_dir`, or a file the backend made in `data_dir` (owned by `wt-backend`, one link). No link is followed; esptool flashes copies taken when the request arrives. |
| `time.status` | – | `{synced}`: whether the clock follows a time server (chrony, not its local reference). The backend asks every 10 s; the System screen then offers no *Set time by hand*. |
| `time.set` | `{iso}` | `{time}`; only when NTP is not synced (refused with `busy` otherwise) |
| `system.reboot` · `system.shutdown` | – | `{in_seconds}`: delayed by 3 s |
| `system.button` | `screens?` | `{found, presses, open, left_s, refused}`: the Pi 5's power button. A short press opens a question for 30 s (`open`, `left_s` left); a second press within it shuts down. A press while the backend has not called for 15 s, or with `screens` 0 (no screen connected), shuts down at once: nobody could answer. The answer on the screens (Shut down or Restart) goes through `system.shutdown` / `system.reboot`. `refused`: why a shutdown by the button did not happen (a job running), for 15 s. The backend polls this once a second with the number of screens. |
| `system.button.cancel` | – | `{open: false}`: closes the question |
