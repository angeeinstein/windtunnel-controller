# Deployment guide

How to install, update and repair the wind tunnel controller, on the tunnel's
Raspberry Pi and as a demo on any Debian 13 machine. The design behind it is in
[spec/deployment.md](spec/deployment.md); paths, service names and the agent
protocol are fixed in [spec/conventions.md](spec/conventions.md).

**In short:** everything on the machine is described in this repository and
applied by Ansible, which runs on the machine itself. `./windtunnel apply` brings
the machine to the state of the checked-out version. Running it again is always
safe: install, update and repair are the same step. Recorded data lives in
`/var/lib/windtunnel/` and is never touched by an update.

## What gets installed

| Part | Where | Notes |
|---|---|---|
| Checkout (source of truth) | `~/windtunnel-controller` | Owned by your user. `config/local.yml` holds this machine's settings. |
| Backend | `/opt/windtunnel/app/backend`, venv `/opt/windtunnel/venv` | Service `windtunnel.service` on port 80, user `windtunnel` |
| Web UI | `/opt/windtunnel/app/frontend` | Built on the machine from `frontend/` |
| Agent | `/opt/windtunnel/agent/` | Service `windtunnel-agent.service` (root), socket `/run/windtunnel-agent/agent.sock` |
| Settings for the backend | `/etc/windtunnel/config.toml` | Written by apply; change `config/local.yml` instead |
| Secrets | `/etc/windtunnel/secrets/` | `node_token`, `ap_psk`; made once; `./windtunnel info` shows the passphrase |
| HTTPS certificate | `/etc/windtunnel/tls/` | `cert.pem`, `key.pem`: self-signed, made once (D54); delete both and apply to make a new one |
| Data | `/var/lib/windtunnel/` | Database and everything else the backend records. Owner `wt-backend` (the backend's system account); nothing running as root writes in there. |
| Node firmware | `/var/lib/windtunnel-firmware/<version>/` | Downloaded by apply (as root); the backend reads and serves it |
| Agent jobs | `/var/lib/windtunnel-agent/jobs/` | Record and log of every update, repair and flash |

The roles (in `ansible/roles/`) and which profile uses them:

| Role | tunnel | demo | What it does |
|---|---|---|---|
| `base` | yes | yes | Packages, time zone, language, journal limits, secrets. Tunnel only: host name `windtunnel`, chrony (time for the nodes), `config.txt` (fan PWM on GPIO12, RTC battery charging). |
| `network` | yes | – | The Wi-Fi access point `windtunnel` at 10.42.0.1, DHCP and DNS for it, `windtunnel.local`, no internet for its devices. |
| `kiosk` | yes | – | Automatic login, Chromium full screen on the UI, the UI's own keyboard, touch as touch. |
| `app` | yes | yes | Backend, web UI, node firmware download, `config.toml`, the backend service. |
| `agent` | yes | yes | The root agent the backend uses for updates, network, USB sticks, flashing nodes, time and restart. |

## Install on the tunnel's Raspberry Pi

You need: Raspberry Pi 5 with the NVMe SSD, the touchscreen, and internet for the
installation (a USB Wi-Fi stick on a phone hotspot, USB tethering from a phone, or a
network cable).

**Power:** use the official 27 W (5 V, 5 A) USB-C supply; with any other supply the Pi 5
gives its USB ports only 600 mA in total, and even with it only 1.6 A. Power the
touchscreen from its own USB-C supply (the Pi gives it the picture over micro-HDMI and
touch over USB), so the touch, the phone's tethering and an ESP32 being flashed do not
brown out. `./windtunnel info` shows whether the Pi has seen undervoltage.

1. **Flash the SSD** with Raspberry Pi Imager (SSD in a USB adapter, or the Pi's own
   SSD while booted from an SD card):
   * Device *Raspberry Pi 5*, operating system *Raspberry Pi OS (64-bit)* (the one
     **with desktop**, current release, Debian 13 "Trixie"), storage: the SSD.
   * In the customisation ("Edit settings"): host name `windtunnel`; a user name and
     password (this is your account on the Pi; the touchscreen logs in as this user),
     for example `windtunnel` and a real password (SSH is on);
     time zone `Europe/Vienna` and your keyboard layout; under *Services* enable SSH.
   * **Leave Wi-Fi empty.** The built-in Wi-Fi becomes the tunnel's access point. (If
     you set it anyway, the Pi uses it for the installation; at the next restart the
     access point takes the radio over and that network is no longer joined.)
2. **Boot** from the SSD. A Pi 5 with current firmware boots from NVMe by itself; if
   not: `sudo raspi-config` → Advanced Options → Boot Order → NVMe/USB Boot.
3. **Connect the internet:** plug in the USB Wi-Fi stick and join the phone hotspot
   from the desktop's network menu (or `nmcli device wifi connect "<hotspot>" password "<password>" ifname wlan1`),
   or switch on USB tethering on a phone connected by USB, or plug in a network cable.
4. **Run the installer** in a terminal on the Pi or over SSH, as your user (not root):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash
   ```
   It clones the repository to `~/windtunnel-controller`, installs the Ansible
   toolchain into `.venv`, asks for the Wi-Fi country (`AT`) and the time zone
   (`Europe/Vienna`), and applies everything. It asks for your password once (sudo).
   The first run takes a while (packages, the web UI build, the node firmware download).
5. **Restart** when it says so (`sudo reboot`): the fan PWM and the RTC charging are
   boot settings. After the restart the backend finds the fan PWM by itself (by its
   device, not a `pwmchip` number, which can change between boots).
6. The touchscreen shows the UI. The access point `windtunnel` is up at `10.42.0.1`.
   `./windtunnel info` shows the Wi-Fi passphrase and the admin PIN (4 digits; change it
   in the UI under System, Change PIN).

**RTC battery.** The official rechargeable ML-2020 cell is charged by the Pi only when
`config/local.yml` has `wt_rtc_rechargeable: true` (then apply and restart). Never set
it for a CR2032.

**Another branch.** `WT_BRANCH=<branch>` before `bash` in the installer line (or
`wt_branch:` in `config/local.yml`) makes the Pi follow that branch, for example to
try a development branch on the tunnel.

### The tunnel's network

* The **access point** `windtunnel` (WPA2, 2.4 GHz channel 6) is the Pi's own network
  for the nodes and for laptops or phones. The Pi is always `10.42.0.1`, also reachable
  as `http://windtunnel/` and `http://windtunnel.local/` on it. It hands out addresses
  `10.42.0.10–250`, and tells the nodes to take their time from the Pi.
* Its name, passphrase and channel are changed in the UI (System → *Tunnel network* →
  **Change network**, admin PIN). The change
  takes effect at once and is **undone after 3 minutes unless it is confirmed** from
  the UI, so a typo cannot lock everyone out.
* Devices on the access point get **no internet** through the Pi. To let laptops use
  the Pi's uplink, set `wt_ap_share_internet: true` and apply.
* The **uplink** (internet for updates and time only) is a USB Wi-Fi stick that joins
  saved networks (the phone hotspot; saved from the UI, System → *Tunnel network* →
  **Internet uplink networks**), or USB
  tethering, or a cable. Whichever is plugged in is used; the access point is never
  the way out.
* **The UI on the uplink's network too.** A laptop or phone on the same network as the
  uplink (your phone's hotspot) opens the UI at `http://windtunnel.local/` or the Pi's
  address there, with full control as on the access point (D54), and keeps its own
  internet. System → *Open on other devices* lists every address. Some hotspots keep
  their devices apart; then only the access point works. Some phones and company
  networks do not resolve `.local`: use the address.
* **HTTPS.** Every address also works with `https://` (port 443), with the Pi's own
  certificate (made once at the install, in `/etc/windtunnel/tls/`). Browsers warn once
  per device ("Not private" → Advanced → Proceed). It is needed only to flash nodes
  plugged into a laptop (below); everything else works over `http://`.
* **Flashing a node from a laptop:** open the UI over `https://` in Chrome or Edge on a
  computer, Nodes → Add node → *Plugged into this computer*. The browser lists the
  serial ports; it detects the chip and writes the same images the Pi would (Web
  Serial, Espressif's esptool-js). Phones and Firefox cannot do this.

### The touchscreen (kiosk)

| | |
|---|---|
| Automatic | Login of your user; Chromium full screen on `http://localhost/` (it waits for the backend after a restart and starts again whenever it ends); no screen blanking (the desktop's panel and blanking are not started); no "restore pages" prompt after a power cut; no pinch zoom or swipe-back; no translate or password prompts. |
| Should work, not checked on the hardware yet | **Keyboard:** a tap on a text field opens the UI's own keyboard (QWERTZ), a tap on a number field its number pad (D49). In `config/local.yml`, `wt_kiosk_keyboard: system` uses the desktop's Squeekboard instead, `none` no on-screen keyboard (a USB keyboard works in every case); `wt_kiosk_keyboard_layout: qwerty` switches the layout. **Touch:** the touchscreen sends real touch, not mouse clicks (labwc's `mouseEmulation="no"` in the desktop user's `~/.config/labwc/rc.xml`), so a swipe scrolls and two fingers zoom the plots; `wt_kiosk_touch_mouse_emulation: true` gives the mouse clicks back. Keyboard changes take effect at the next start of the Pi. |
| Not automatic | Hiding the mouse pointer: labwc has no setting for it. It is not shown while only the touchscreen is used on current versions; a mouse makes it appear. |

For maintenance on the screen itself, set `wt_kiosk: false` and apply: the normal
desktop comes back at the next login. `./windtunnel logs kiosk` shows Chromium's output.

## Demo install (Proxmox container, VM, laptop)

The demo profile installs the same software with a simulated fan, tunnel and nodes:
for showing the UI, teaching and development. There is no access point and no kiosk.

**Proxmox LXC container:**

* Template: **Debian 13** (`debian-13-standard`). **Unprivileged** is fine.
* Options → Features: **nesting = on** (the default for new unprivileged containers
  in current Proxmox). Debian 13's systemd sandboxes its own services with namespaces,
  which fail without it. The wind tunnel services and the agent's jobs (`systemd-run`)
  do not need more than that; no other feature (keyctl, FUSE, device access) is needed.
* 2 cores, 2 GB memory (the web UI build needs about 1 GB), 8 GB disk, network by DHCP.

Then, in the container's console as root (a fresh container has no other account,
which is fine for a demo):

```bash
apt update && apt install -y curl
curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash -s -- --profile demo
```

Open `http://<container address>/` (`./windtunnel info` lists the addresses). The UI
always shows a "Simulated data" badge. `./windtunnel demo-reset` deletes the recorded
data and starts fresh.

In a demo, software updates, repair and rollback from the UI are real, as on the Pi.
What a container or laptop does not have is simulated: USB sticks (the Data screen can
pretend one is plugged in), the access point, the internet uplink, setting the clock,
restart and shutdown, and flashing nodes (unless real nodes are tried, below).

The same works on a Debian 13 VM or laptop. On a machine with your own account, run
the installer as that user (not root).

### Testing with real nodes in a demo

A demo container can work with real ESP32 nodes on your own Wi-Fi: flashing over USB,
adoption, configuration, live sensor values, the balance calibration and updates over the
air, all as on the tunnel. The fan stays simulated. What only the Pi can show (its access
point, the fan PWM, the touchscreen, the RTC) still needs the Pi.

1. **In the container**, in `~/windtunnel-controller/config/local.yml` (or
   `/root/windtunnel-controller/config/local.yml`):
   ```yaml
   wt_demo_real_nodes: true     # no simulated nodes; flashing over USB with esptool
   wt_node_wifi_ssid: "YourWiFi"        # your home Wi-Fi: the network the nodes join (WPA2, 2.4 GHz)
   wt_node_wifi_psk: "its passphrase"   # stored in /etc/windtunnel/secrets, not in the config
   wt_node_server: "192.168.1.50"       # the container's address (./windtunnel info)
   ```
   Then `./windtunnel apply`. These are written into each node when it is flashed; the
   tunnel's own access point is not involved. Give the container a fixed address (a DHCP
   reservation), since the nodes keep the address they were flashed with. The network must
   let Wi-Fi clients reach the container on port 80 (no client isolation on that Wi-Fi).
2. **Connect the ESP32**, one of two ways:
   * **To your laptop (simplest):** open `https://<container address>` in Chrome or Edge
     (accept the certificate warning once), Nodes → Add node → *Plugged into this computer*.
   * **To the Proxmox host** (Proxmox VE 8.2 or newer): look up its stable name with
     `ls /dev/serial/by-id/`. Then Container → Resources → Add → **Device Passthrough**:
     that path, access mode `0666` (an unprivileged container needs it to open the port).
     In the container's config file this is a line like
     `dev0: /dev/serial/by-id/usb-Silicon_Labs_CP2102_…-if00-port0,mode=0666`. Restart
     the container. Each ESP32 has its own name; pass each one you flash, or the one at a
     time that is plugged in. Then Nodes → Add node → *Plugged into the Pi*.
3. **Flash and adopt** on the Nodes screen as on the tunnel. The PIN is `1234`.
   System → *Node network* shows the Wi-Fi and server the nodes get; the tunnel network
   and the internet uplink only exist on the Pi, so there is nothing to set there.

Time: the container serves network time to the nodes with chrony, which the installer runs
with `-x` in a container: it leaves the clock alone (the host keeps it right) and still
answers the nodes; the
Nodes screen shows *synced* about a minute after a node connects. Nodes flashed this way
look for your Wi-Fi: on the tunnel, flash them once more from the Pi (about 2 minutes each),
so they join its access point.

## Updating

* **From the UI:** System → *Software update* shows the uplink, the current version and,
  after **Check for updates**, the new commits; **Install update** runs the update as a
  job and shows its log. The UI
  reconnects after the backend restarted.
* **From a terminal:** `cd ~/windtunnel-controller && ./windtunnel update`. It gets the
  newest version (`git pull --ff-only` of the tracked branch), remembers the version it
  replaced, and applies.
* **Repair** (same version, everything put back in place): `./windtunnel apply`, or
  Repair in the UI. No internet is needed when nothing changed.
* `./windtunnel plan` shows what apply would change without changing anything.
* If the pinned node firmware (`firmware/VERSION`) changed, apply downloads it and the
  UI offers to update the nodes over the air.

Only one update, repair or setup runs at a time, whether it was started in a terminal
or from the UI. A second one says so and stops. The UI also refuses to start one (or a
restart) while a node is being flashed.

If an apply fails halfway (often: no internet for a download), the running version
stays as it was where possible: downloads and the web UI build come before anything is
copied into place. Whatever was already changed is still restarted, so a Repair after
the cause is fixed finishes the job.

## Rolling back

`./windtunnel rollback` (or *Roll back* in the UI) checks out the version that was
active before the last update and applies it. The checkout is then not on a branch
("detached HEAD") and updates are paused:

* `./windtunnel update` returns to the newest version of the branch;
* `./windtunnel rollback` again returns to where the rollback started.

Rolling back changes the software only. Recorded data stays. To roll back to a version
from before the backend's account was renamed to `wt-backend` (D68, December 2026), first
give the account its old name back, then roll back:

```bash
sudo systemctl stop windtunnel
sudo usermod --login windtunnel wt-backend
sudo groupmod --new-name windtunnel wt-backend
./windtunnel rollback
```

The older version's login user must then not be called `windtunnel`. If the newer version
had already changed the database layout, the older backend refuses to start on it
rather than write into a layout it does not know: the System screen is then not
reachable, `./windtunnel logs` says so, and `./windtunnel update` brings the newer
version back.

Such an update first copies the database to `/var/lib/windtunnel/backups/`
(`windtunnel_before-v<new>_was-v<old>_<date>.db`; only the newest copy is kept, and
none is made when the disk would get too full). To really go back to the older
version, put that copy in place after the rollback. Everything recorded since the
update is then lost from the database, so export it first:

```bash
sudo systemctl stop windtunnel
sudo -u wt-backend cp /var/lib/windtunnel/backups/windtunnel_before-*.db /var/lib/windtunnel/windtunnel.db
sudo rm -f /var/lib/windtunnel/windtunnel.db-wal /var/lib/windtunnel/windtunnel.db-shm
sudo systemctl start windtunnel
``` Older node firmware versions are kept in
`/var/lib/windtunnel-firmware/`, so the nodes can be rolled back from the UI too.

## The agent

The backend runs without root rights. For the few actions that need root it asks the
agent (`windtunnel-agent.service`, root), through a Unix socket that only the group
`wt-backend` can open. The agent offers a fixed list of actions and checks every
argument; nothing is passed through a shell.

| Action | What it does |
|---|---|
| `update.check` | `git fetch`, lists the new commits |
| `update.install`, `apply`, `rollback` | Runs `./windtunnel update`, `apply` or `rollback` as a job |
| `uplink.status`, `uplink.list`, `uplink.join`, `uplink.forget` | The internet uplink: state (none, connected, internet), saved and visible networks of the USB Wi-Fi stick |
| `ap.get`, `ap.set`, `ap.confirm` | The access point's name, passphrase and channel (undone after 3 minutes unless confirmed) |
| `usb.list`, `usb.mount`, `usb.eject` | USB sticks for the export (FAT32, exFAT, NTFS), mounted at `/run/windtunnel/usb/<label>` for the backend |
| `serial.list`, `serial.detect`, `serial.flash`, `serial.monitor` | Nodes plugged into the Pi's USB; reading the console of the node just flashed (Add node, step 3; `job.stop` ends it); detecting finds out which chip the board has (ESP32, ESP32-S3, ESP32-C3, …), so the backend picks that chip's build; flashing runs esptool (in the agent's own environment, `/opt/windtunnel/agent/venv`) as a job. Images come only from `/var/lib/windtunnel-firmware/` or are files the backend made in `/var/lib/windtunnel/` (the provisioning image); links are not followed, and esptool gets copies the agent made first. |
| `time.set` | Sets the clock by hand, only while it is not synchronised |
| `system.reboot`, `system.shutdown` | 3 seconds later, so the answer still reaches the UI |
| `job.status`, `job.log`, `job.list` | Progress and log of jobs |

**Jobs** (updates, repairs, rollbacks, flashing) run one at a time, each in its own
transient systemd unit `windtunnel-job-<id>`, so they keep running when the backend and
the agent restart during an update. While one runs, the agent refuses another job and
a restart or shutdown. Their record and log are in `/var/lib/windtunnel-agent/jobs/`
(the newest 30 are kept).

For testing on the machine: `sudo python3 /opt/windtunnel/agent/windtunnel_agent.py call ping`
(or any action, e.g. `call uplink.status`, `call job.status '{"job": "<id>"}'`).
The agent's tests: `python3 -m unittest discover -s agent/tests`.

## Settings

Change settings in `config/local.yml`, then `./windtunnel apply`. Every setting and its
default is described in `ansible/group_vars/all/main.yml`; the most used ones are in
`config/local.example.yml`. Settings changed by hand in system files are put back by the
next apply.

## Troubleshooting

| Problem | What to do |
|---|---|
| Something is wrong, no idea what | `./windtunnel apply` repairs whatever this repository describes. `./windtunnel info` shows the state. |
| The UI does not load | `./windtunnel logs` (backend log), `systemctl status windtunnel`. The backend reports itself ready to systemd. A start may take up to 20 min (an update copies the database first); a backend that stops, or whose control loop stalls for 5 s (watchdog), is restarted after 2 s. |
| "already running" | An update, repair or setup runs (maybe from the UI). Wait for it; the UI shows its log, or `journalctl -u 'windtunnel-job-*'`. |
| An update from the UI failed | Its log: in the UI, or `/var/lib/windtunnel-agent/jobs/<id>.log`. Fix the cause (often: no internet), then Repair. |
| `./windtunnel update` says "local changes" | Someone edited files in the checkout. `git status` shows them; `git stash` (or `git checkout -- <file>`) and update again. |
| Wrong version after an experiment | `./windtunnel rollback`, or `./windtunnel update` for the newest. |
| The access point is not visible | `nmcli connection show wt-ap`; `sudo nmcli connection up wt-ap`. Check the Wi-Fi country (`wt_wifi_country`) and `journalctl -u NetworkManager`. |
| Devices on the access point have no internet | Intended (`wt_ap_share_internet: false`): the access point offers no gateway, so they keep their own (cable, mobile data). |
| `windtunnel.local` does not open on a laptop | Use `http://10.42.0.1/` or `http://windtunnel/`. |
| The fan does not react (hardware mode) | Restarted after the first install? `pinctrl get 12` must show `PWM0_CHAN0`; `ls -l /sys/class/pwm/`. The backend's log says which `pwmchip` it found. Check the module's output with a multimeter. |
| The clock is wrong | The RTC battery may be empty and there was no internet. Connect the uplink (chrony syncs), or set the time in the UI (System → *Time* → **Set time by hand**, offered while the clock is not synced). |
| The node firmware is missing | Apply needs internet once to download it; `./windtunnel info` shows whether it is there. |
| The touchscreen shows the desktop instead of the UI | `wt_kiosk` must be true; apply, then restart. `./windtunnel logs kiosk`. |
| The checkout is broken beyond repair | Data is outside it: `mv ~/windtunnel-controller ~/windtunnel-controller.old` and run the installer again (keep `config/local.yml` from the old one). Reflashing the SSD and installing again is supported too; copy `/var/lib/windtunnel/` and `/etc/windtunnel/` first to keep the data and the secrets. |
