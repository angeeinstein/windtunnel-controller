# Build conventions (shared by all parts)

These are the fixed interfaces between the backend, frontend, firmware and
deployment parts of the rewrite. Change them only together with every part
that uses them.

## Repository layout

```
backend/            Python package `windtunnel` (uv project, Python 3.13)
frontend/           React + TypeScript (Vite); `npm ci && npm run build` → frontend/dist/
firmware/           ESP-IDF node firmware (PlatformIO, env `esp32dev`); firmware/VERSION = pinned node firmware version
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
| `/etc/windtunnel/secrets/` | `node_token`, `admin_pin` (first PIN, shown by `info`), `ap_psk`. Mode 0640, group `windtunnel`. |
| `/var/lib/windtunnel/` | Database, firmware cache (`firmware/`), exports in demo mode. Owner `windtunnel`. |
| `/run/windtunnel-agent/agent.sock` | Agent socket, group `windtunnel`, mode 0660 |

The **system user** `windtunnel` (no login) runs the backend. Its groups are
`gpio`, `dialout`, `plugdev` where they exist.

## Backend

* Console script **`windtunnel-backend`**, with the subcommand `serve` (`windtunnel-backend serve --config /etc/windtunnel/config.toml`). It runs Uvicorn with one worker and the app factory `windtunnel.app:create_app`.
* Environment overrides: `WT_CONFIG` (path), `WT_MODE`, `WT_DATA_DIR`, `WT_PORT`.
* Simulated nodes standalone: `python -m windtunnel.sim.nodes --server ws://host/api/nodes/ws --token <token>`.
* systemd unit `windtunnel.service`:
  * `Type=notify`, `WatchdogSec=5`, `User=windtunnel`, `AmbientCapabilities=CAP_NET_BIND_SERVICE`;
  * `ExecStopPost=/opt/windtunnel/bin/pwm-off` (hardware only);
  * `Restart=always`.

### `/etc/windtunnel/config.toml`

```toml
mode = "hardware"                 # hardware | demo | dev
host = "0.0.0.0"
port = 80
data_dir = "/var/lib/windtunnel"
frontend_dir = "/opt/windtunnel/app/frontend"
firmware_dir = "/var/lib/windtunnel/firmware"
secrets_dir = "/etc/windtunnel/secrets"
agent_socket = "/run/windtunnel-agent/agent.sock"   # empty = simulated agent

[fan]
pwm_chip = 0          # /sys/class/pwm/pwmchip<N>
pwm_channel = 0       # GPIO12 = PWM0 channel 0 with dtoverlay=pwm,pin=12,func=4
frequency_hz = 2000

[sim]
nodes = ["pitot", "balance"]      # simulated nodes started in demo/dev mode
```

## Node link

* `ws://<server>:80/api/nodes/ws`. The default server is `10.42.0.1`.
* Firmware images are served at `http://<server>/firmware/<file>`.
* **Provisioning NVS** (partition `prov`, namespace `prov`): string keys `ssid`, `psk`, `server` (host or host:port), `token`, `name` (optional).
* Node runtime config: NVS partition `nvs`, namespace `wt`, key `config` (JSON string).

## Agent protocol

* One JSON request per connection on the Unix socket, terminated by `\n`: `{"action": "<name>", "args": {…}}`.
* The response is a single JSON line: `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}`.
* Long actions return `{"ok": true, "result": {"job": "<id>"}}` and run in a transient systemd unit. `job.status {job}` returns `{state: running|done|failed, exit, log_tail}`, and `job.log {job, offset}` returns new log text.

| Action | Args | Notes |
|---|---|---|
| `ping` | – | `{version}` |
| `update.check` | – | `{behind, commits:[…], branch, commit}` |
| `update.install` · `apply` · `rollback` | – | Job |
| `uplink.list` · `uplink.join {ssid, psk}` · `uplink.forget {ssid}` · `uplink.status` | | NetworkManager on the second WiFi adapter / USB tethering |
| `ap.get` · `ap.set {ssid, psk, channel}` | | `set` is reverted after 180 s unless `ap.confirm` |
| `usb.list` · `usb.mount {device}` · `usb.eject {device}` | | Mount at `/run/windtunnel/usb/<label>`, owned by `windtunnel` |
| `serial.list` · `serial.flash {port, images:[{offset, path}]}` | | esptool; job |
| `time.set {iso}` | | Only when NTP is not synced |
| `system.reboot` · `system.shutdown` | | Delayed by 3 s |
