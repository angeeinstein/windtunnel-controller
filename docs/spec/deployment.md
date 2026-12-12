# Spec: deployment, configuration and updates

Status: **proposed** (decisions D34–D36 in [06-decisions](../06-decisions.md)).
This spec reuses the model of the Outpost project (`angeeinstein/outpost`),
reduced to what the wind tunnel needs.

## Principles

1. **The repository is the system.** Every setting on the Pi (packages, boot config, network, kiosk, services, the application) is described in this repository and applied with **Ansible**, running locally on the Pi. Anything changed by hand is put back by the next apply, or is not managed.
2. **Install = update = repair.** One idempotent `apply` converges the Pi to the checked-out version. Running it again is always safe, including offline (no downloads are needed if nothing changed).
3. **Device-specific settings** live in `config/local.yml` (not in git): WiFi country, timezone, the branch to track, options. **Generated secrets** live in `/etc/windtunnel/secrets/` (root only): AP passphrase, node token, first admin password, session key. They are made once by apply and shown by `./windtunnel info`.
4. **Application data lives outside the checkout**, in `/var/lib/windtunnel/` (database, calibrations, node configs), so updates and re-clones never touch it. The backend owns that folder, and nothing running as root writes, chmods or chowns anything inside it: what root manages for the backend (the node firmware) has a folder of root's own.
5. **Native services, no Docker** (D36).

## Base installation

1. Flash **Raspberry Pi OS (64-bit) with desktop**, current release (Trixie), onto the **NVMe SSD** with Raspberry Pi Imager. Set the user (e.g. `windtunnel`; not `wt-backend`, the backend's system account), password and SSH key in Imager. Leave WiFi empty: the built-in radio becomes the AP.
2. Boot, connect the internet uplink (USB WiFi stick on the phone hotspot, or USB tethering), log in on the touchscreen or over SSH, and run:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash
   ```
   The installer clones the repo to `~/windtunnel-controller` (or pulls if it is already there). It runs `./windtunnel setup`, which installs the Ansible toolchain into `.venv` and asks once for the WiFi country (`AT`) and the timezone (`Europe/Vienna`). Then it runs `./windtunnel apply`.
3. Reboot if asked. The touchscreen opens the UI. The AP `windtunnel` is up at `10.42.0.1`.

**Demo profile:** `… | bash -s -- --profile demo` installs the same software on any Debian 13 machine (for example an unprivileged Proxmox LXC) with simulated hardware and nodes, without the `network` and `kiosk` roles. See [backend §2 and §13](backend.md#2-run-modes).

The environment variable `WT_BRANCH` (or `wt_branch` in `config/local.yml`)
selects the branch to track. This lets a development branch be tested on the
tunnel before it is merged.

## `./windtunnel` CLI

This is a thin wrapper around `ansible-playbook`. Without arguments it shows a menu.

| Command | What it does |
|---|---|
| `setup` | Toolchain (`.venv` with pinned ansible-core and collections) and `config/local.yml` questions |
| `plan [tags]` | Dry run with diff |
| `apply [tags]` | Converge or repair. Tags: `base`, `network`, `kiosk`, `app`, `agent` |
| `update` | `git pull --ff-only`, then `setup`, then `apply` |
| `rollback` | Check out the commit that was active before the last update, then `apply` |
| `info` | Addresses, AP name and passphrase, admin password, versions, pending reboot |
| `logs [unit]` | journald logs of the backend, agent or kiosk |

A kernel `flock` lock ensures only one change runs at a time, whether it was
started from a terminal or from the UI (same mechanism as the Outpost).

## Ansible roles

| Role | Responsibility |
|---|---|
| `base` | Packages, hostname `windtunnel`, timezone, locale. `config.txt`: **hardware PWM on GPIO12** (`dtoverlay=pwm,pin=12,func=4`), RTC battery charging (`dtparam=rtc_bbat_vchg=…`, only when `wt_rtc_rechargeable: true`). journald size limits. **chrony**: internet pools when available, serving time on the AP (`allow 10.42.0.0/24`, `local stratum 10`); in a demo with real nodes (a bench test) to any address, with `-x` in a container (the host owns the clock), and a chrony that does not start there is reported, not fatal. |
| `network` | NetworkManager profiles:<br>• `wt-ap` on the built-in radio: AP, `10.42.0.1/24`, 2.4 GHz channel 6, country `AT`, `ipv4.never-default`, DHCP/DNS through shared mode, WPS off, and no gateway offered unless `wt_ap_share_internet` (laptops keep their cable, phones their mobile data, for the internet);<br>• the **uplink**: any second WiFi adapter (USB stick) joins saved networks such as the phone hotspot; USB tethering (`usb0`) connects automatically;<br>• forwarding from the AP to the uplink is **off** by default (option `wt_ap_share_internet`);<br>• avahi `windtunnel.local`, and DNS on the AP answering `windtunnel` → 10.42.0.1. |
| `kiosk` | Auto-login of the desktop user, Chromium in **kiosk mode** on `http://localhost/?keyboard=app&layout=qwertz` (labwc autostart), no screen blanking, hidden cursor, a restart watchdog for the browser. The keyboard for text fields is the UI's own (`wt_kiosk_keyboard`: `app`, or `system` for Squeekboard, or `none`; `wt_kiosk_keyboard_layout`). The touchscreen sends touch, not mouse clicks (`kiosk-labwc` sets labwc's `<touch mouseEmulation="no">`, `wt_kiosk_touch_mouse_emulation`; it also clears the desktop's power-key shortcut, so only the UI asks before a shutdown, D61). |
| `app` | System user `windtunnel` (groups for PWM/GPIO and USB serial). Backend in a **venv with locked dependencies**, run as the systemd service `windtunnel.service` on port 80 (capability `CAP_NET_BIND_SERVICE`, not root). **Frontend build** (see below). **Node firmware images** fetched into `/var/lib/windtunnel-firmware/` (see below). Database migrations run at startup. |
| `agent` | `windtunnel-agent.service` (root), see below |

## Privileged actions: the agent

The backend runs **unprivileged**. Actions that need root go to a small
**agent** (root, systemd). It answers JSON over a Unix socket that only the
backend's group can open, and it offers only a **fixed list of actions**, each
with validated arguments:

| Action | Notes |
|---|---|
| `update.check` | `git fetch`; commits behind with their messages |
| `update.install` | `./windtunnel update` as a job |
| `apply` (repair) | `./windtunnel apply` as a job |
| `rollback` | `./windtunnel rollback` as a job |
| `uplink.list / join / forget` | Saved uplink WiFi networks (nmcli). **Changes that could cut off the uplink are reverted after 3 min unless confirmed** (as on the Outpost). |
| `ap.settings` | AP name, passphrase, channel; nodes are re-provisioned over the link (`wifi.set`) first |
| `system.reboot / shutdown` | Delayed by a few seconds so the reply gets through |
| `time.status`, `time.set` | Whether the clock is synced from the internet; set it by hand when it is not (RTC battery empty, no internet) |
| `serial.detect` | Which chip the node connected to the Pi's USB has (esptool) |
| `serial.flash` | Flash a node connected to the Pi's USB (esptool) with its chip's build and the generated provisioning image |
| `serial.monitor`, `job.stop` | Read the console of the node just flashed, for the Add node dialog's step 3; stop reading it |

Long actions run as **jobs in their own transient systemd unit**
(`systemd-run`). A job therefore survives the backend and agent restarting
during an update. Job logs are kept in `/var/lib/windtunnel-agent/jobs/`, and
the UI streams them live and reconnects when the backend comes back.

## Build artifacts

* **Frontend:** built **on the Pi during apply**, and only when the frontend sources or lockfile changed. It uses Node.js from Debian and `npm ci && npm run build`; Vite builds take well under a minute on a Pi 5. The last build is kept, so a repair works offline.
* **Node firmware:** the ESP-IDF toolchain is too heavy for the Pi. **CI builds the firmware** and publishes the images as GitHub release assets on tags `fw-v*`. The file `firmware/VERSION` in the repo pins the version the backend expects. Apply downloads and verifies (SHA-256) that version into `/var/lib/windtunnel-firmware/` once, keeping previous versions for rollback. That folder belongs to root (the download is unpacked only there); the backend reads it and serves it at `/firmware/`. The UI then offers to update the nodes ([node-protocol](node-protocol.md#ota-update)).

### Releasing a firmware version

1. Set the new version in `firmware/VERSION` and merge that to `main`.
2. Create the tag `fw-v<version>` on `main`. Any one of these works; the first two need no copy of the repository:
   * On GitHub, **Releases → Draft a new release**, choose a new tag `fw-v1.2.0` with target `main`, write notes if you like, and **Publish**.
   * With the GitHub CLI: `gh release create fw-v1.2.0 --repo angeeinstein/windtunnel-controller --target main --title "Node firmware 1.2.0"`.
   * In a checkout: `git tag fw-v1.2.0 origin/main && git push origin fw-v1.2.0`.
3. The workflow *Node firmware release* builds the firmware for every supported chip (several minutes) and attaches `node-firmware-<version>.zip` (one build per chip) and `SHA256SUMS` to the release, creating the release if it does not exist yet. A release made on the page or with `gh` keeps its title and notes. If the tag does not match `firmware/VERSION`, the build stops with an error and nothing is attached: delete that release and tag and try again.
4. The Pi downloads the new version at its next update (apply).

## Update flow (from the UI)

1. System → *Software update* shows the uplink state (none, connected, internet reachable), the current version and branch.
2. **Check for updates** lists the new commits. **Install update** starts the job and shows its live log, with a line that says what is happening ("Installing the update…", then "Restarting the tunnel software…" while the connection is down).
   * The job runs in its own unit on the agent and goes on while the backend restarts near its end. The restarted backend finds it in the agent's job list and follows it again (`resume_system_job`), so the reloaded page shows the rest of the log and the result; the fan stays held until it ends. From its start until it knows whether such a job still runs (the agent may answer late after a restart), the backend does not let the fan start either.
   * When it ends, the panel says how: "✓ Update installed. Running version main @ abc1234 (before: …). Node firmware 1.0.3. Up to date." (the backend checks for updates again after an update), or "✗ … failed" with the error. The backend keeps this as `last_job` in the system state, so a page opened later shows it too, for 6 hours or until **OK** is pressed. Repair and Roll back work the same way.
3. If the firmware pin changed, the UI offers **Update nodes** (OTA with rollback on each node).
4. **Roll back** returns to the previous version if something is wrong.

## CI (GitHub Actions)

* Backend: lint, type check, tests (including the simulated-node integration tests).
* Frontend: type check, lint, build.
* Firmware: build, plus host unit tests. Release assets on `fw-v*` tags.
* Ansible: `ansible-lint`, `yamllint`.

To keep Actions minutes low, the checks run when a pull request is marked
ready, not on every draft push (as on the Outpost).
