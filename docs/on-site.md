# On-site sheet: first install on the tunnel

One page for the visit: what to do in which order, what to look at when something fails,
and which commands show the logs. The riskiest steps come first, so a problem shows up while
there is still time to fix it. Details are in [deployment-guide.md](deployment-guide.md);
the full list of what has not been tried on the hardware yet is in [07-status.md](07-status.md).

## Before the visit (at home)

* **Flash the SSD** with Raspberry Pi Imager (deployment guide, step 1): desktop OS, host
  name `windtunnel`, your user (e.g. `windtunnel`), SSH on, **Wi-Fi left empty**. This saves 10 minutes on site.
* If the Pi can come home: **run the whole install there** (installer, restart, touchscreen,
  access point, the three nodes (pitot, balance, fan) flashed through the Pi's USB, the fan
  node's 0–10 V output checked with a multimeter).
  On site only the sensors, the fan drive and the calibration are left.
* If you tested the nodes on your own Wi-Fi (demo container): they must be **flashed again
  on the tunnel's Pi** (Nodes → Add node), about 2 minutes each. Zero, tare and calibrations
  made at home stay at home.
* Take along: the official 27 W supply, a separate supply for the touchscreen, a micro-HDMI
  cable, two **data** USB cables for the ESP32s (not charge-only), the phone for tethering or
  the USB Wi-Fi stick, a multimeter, a laptop, the PCE-PDA handheld.

## On site, in this order (about 1½ hours)

| Time | Step | It is right when |
|---|---|---|
| 0–5 | Pi on the 27 W supply, screen on its own supply, phone tethering on (or the stick on the hotspot). Fan drive **off**, BNC **unplugged** from the drive. | The desktop appears. |
| 5–30 | Run the installer (deployment guide, step 4), then `sudo reboot`. Meanwhile: check the wiring (see *Wiring* below). | It ends with "Restart needed … sudo reboot". |
| 30–33 | `./windtunnel info`. | Power ok (no undervoltage), node firmware present. The touchscreen shows the UI. |
| 33–38 | **Fan output, BNC still unplugged, multimeter on the 0–10 V output.** Nodes → *Add node* for the fan node (template *Fan node*), adopt it, Configure → its output → *Drives the fan*. System → Calibration → Fan → *Measure output voltage*. Then fan power 50 % on the Tunnel screen and `sudo systemctl kill -s KILL windtunnel`; again, and switch the fan node's supply off. | The voltage follows the fan power. After the kill, and with the node's Wi-Fi gone, it drops to **0 V** within a second; the fan does not start again by itself. |
| 38–45 | Nodes → *Add node* for each ESP32 on the Pi's USB, then adopt: *Pitot node* and *Force-balance node*. | Both show *online*. The pitot node shows Δp near 0 Pa; each load cell changes when its cell is pressed by hand (note which is which). About 10 samples/s per load cell. |
| 45–50 | Plug the BNC in, drive to **external setpoint**, drive on. Fan power 20 % (fan power mode). | Airspeed reads **positive** and rises with the fan. STOP stops it. |
| 50–55 | Stop the fan, wait for still air: *Zero* (airspeed) and *Tare* (balance). Type in the air temperature from a thermometer (Channels → Air temperature). | Zero and tare are accepted. |
| 55–80 | Test section empty: System → Calibration → Airspeed controller → automatic tuning, *quick* (about 20 min). Read the report and apply it. | It runs to the end; the dead time is a second or two, and the trial with the proposed settings is not worse than the simulation shows. |
| 80–85 | Airspeed mode: 5 → 10 → 15 m/s. Pull the pitot node's power while it runs. | It settles without large overshoot. Without the pitot node the fan ramps down with an alarm. |

Left for later, if time is short: a *standard* controller tuning (about 40 min), the comparison with the PCE-PDA,
the access point change and revert, and an update from the UI (07-status, steps 6, 8 and 9).

## Wiring

* **HX711 boards on 3.3 V**, not 5 V: at 5 V their DOUT drives 5 V into the ESP32's pins.
* **ESP32 module:** the label must say **WROOM-32**. A WROVER uses GPIO16 and 17 for its
  memory, and the templates need them.
* **SDP811** on SDA 16, SCL 5, 3.3 V. If the airspeed reads negative, the two tubes are swapped.
* **Fan node** (D70), at the drive cabinet, on its own USB supply (its only link to the Pi is
  Wi-Fi): with a PWM to 0–10 V module, the node's GPIO 25 to the module's PWM input and the
  module on its own 12–24 V supply; with a GP8403 converter, SDA 21, SCL 22, 3.3 V. The 0–10 V
  output to the BNC's centre pin, its ground to the BNC's shield.
* The status LED is on GPIO2. Espressif's own DevKitC has none (only a red power LED): then
  look at the Nodes screen instead.
* **Power button** on the Pi 5's J2 header (marked PWR BUT). Off: a press starts the Pi.
  On: a short press asks on the screen whether to shut down (a second press or *Shut down*
  confirms; the fan stops first). Holding it down cuts the power without shutting down: only
  when the Pi no longer responds.

## If something fails

| What you see | Look at |
|---|---|
| The installer stops | Its last lines name the task. Usually no internet: phone tethering, then `./windtunnel apply` again (safe to repeat). |
| The UI does not load | `./windtunnel logs` (backend). `systemctl status windtunnel`. |
| The fan does not react | The Tunnel screen says why under **Start**. Is the fan node *online*, with *drives the fan* on its output (Nodes)? A multimeter on the 0–10 V output while the fan power changes. Is the cabinet on *external setpoint*? |
| The ESP32 does not appear in *Add node* | Another cable (charge-only cables are common). `ls /dev/serial/by-id/`. `./windtunnel logs agent`. |
| Flashing fails | The flash log in the dialog. It already retries at a lower speed by itself. If it cannot connect to the chip: hold BOOT, tap EN, let go of BOOT, flash again. |
| The node stays offline after flashing | Step 3 of *Add node* reads its console and says which step hangs and why; *The node's console* there shows the lines. Its LED (fast blink: no Wi-Fi; double blink: no server). `nmcli connection show wt-ap`. |
| A load cell or the Δp stays flat | The pins in the node's config (Nodes → the node → Configure); the wiring above. |
| Zero or tare is refused | The fan has not stopped yet, or the tubes are swapped (airspeed negative). |
| Undervoltage in `./windtunnel info` | The supply: only the official 27 W one; the touchscreen on its own supply. |
| The clock is wrong | `chronyc tracking`; `sudo hwclock -r`. With internet it corrects itself within a minute. |

## Logs to send

Over SSH from the laptop on the `windtunnel` network (`ssh <your user>@10.42.0.1`), so the
text can be copied:

```bash
./windtunnel info
```

```bash
./windtunnel logs | tail -100
```

```bash
./windtunnel logs agent | tail -100
```

```bash
journalctl -b -u windtunnel --no-pager > ~/backend.log
```

The node's own log lines also reach the backend log once the node is connected.
