# 7. Status of the rewrite and on-site checklist

State: first complete version of every part (backend, frontend, firmware, deployment), merged
into `main` (pull request #1) after about 35 Codex review rounds and one review by separate
reviewers per area. Everything that can be tested without the tunnel hardware has been tested.
**Nothing has run on the Pi, on a real ESP32 or on the tunnel yet.**

* Node firmware **1.0.0 to 1.0.11 are released** (GitHub releases `fw-v…`); `firmware/VERSION` pins **1.0.12** (the `gp8403` 0–10 V DAC driver for the fan node, D70; released after its pull request is merged), built for the ESP32, S2, S3, C3, C5 and C6 (D53), which the installer and the Nodes screen download. It has run on real ESP32s and an ESP32-S3 against a demo container, not on the tunnel yet.
* A review by five separate reviewers (one per area) found about 50 bugs, all fixed with tests
  where they can run here; what is not a plain bug is collected in [08-ideas.md](08-ideas.md).
* The first real install, the **demo profile in a Proxmox container**, is being tried
  (2026-12-02). Before that the installer had only run as dry runs.
* A **review for what only shows on the hardware** (Pi, ESP32s, sensors; D52) was done before
  the first visit and its findings fixed. Real ESP32s can be tried at home with a demo
  container ([deployment guide](deployment-guide.md#testing-with-real-nodes-in-a-demo)).
  The visit itself follows the one-page [on-site sheet](on-site.md); the list below is the
  complete one.

## What is tested

| Part | How |
|---|---|
| Backend | 423 pytest tests: physics against the calibration data, formula parser, sequences (D63: parser/formatter round trip, every syntax error, the check and the plan, the runner end to end against a fast simulated tunnel with STOP, pause, skip, failures and results/CSV, the migration, the API), controller against the plant model (step, saturation, ramp, gains per speed, Smith predictor, a restart while the air still coasts, an error in its loop), the controller tuning (the step fit and the periodogram on synthetic data, SIMC, the whole program against a fast simulated tunnel, stopped part-way too, its API), the typed-in air temperature, API incl. PIN flow, node handshake/adoption, config-hash compatibility with the firmware and template/catalogue compatibility, the force balances (D65: the platform balance's nominal matrix against its datasheet, what each preset measures, the transfer to the tunnel's axes against the old 2D formula and the datasheet's model-point rule, the inverted mounting, the fan driven by a node output (D70: its role, the checks before it may run, the stop when its node goes away or its failsafe acts), the nominal scale, the weight-calibration fit from the suggested plans of both presets and its refusals in words, the balance setup API, the old calibrations removed; D67: the calibration session through the API with live captures, the zeros around each case taking out drift, every flag, the robust average leaving out spikes, a load plan from CSV, a check with known loads, the session kept over a restart), and a full end-to-end run in demo mode with simulated nodes, the balance wizard on both balances included. ruff clean. |
| Frontend | eslint + `tsc` + Vite build clean. Every screen and the main flows were clicked through in headless Chromium against the demo backend at 1920×1080 and 400×860 (the layout also at 360×740 to 2560×1440, phones in landscape included, with no page scrolling sideways; plot gestures with simulated touch): airspeed/fan control, slider live update, keypad, STOP, plots (pan/zoom/readout), runs, USB export (simulated), PIN, node configure/adopt/flash/OTA (simulated), sequences, formulas, calibration, theme/units. 1 h of 100 Hz data in two plots draws at about 20 ms per frame with 4× CPU slowdown. |
| Firmware | Builds for the ESP32, S2, S3, C3, C5 and C6 with ESP-IDF 5.5.3 without warnings (59 to 71 % of an OTA slot); the release package of all six is made and checked locally, downloaded by the Pi's script and read by the backend. 1695 host unit-test checks, the pin rules of every chip included: validation, catalogue, batching, failsafe, decoding, and the config hash against the Python reference. |
| Deployment | shellcheck, yamllint, ansible-lint (production profile), playbook syntax check, 37 agent unit tests, dry runs (`--check`) of both profiles on Ubuntu, CLI update/rollback in a throwaway clone, firmware release packaging against the real build. |

## On-site checklist (first install)

1. **Flash the SSD** with Raspberry Pi OS (64-bit, desktop, Trixie), connect the phone (USB tethering) or a USB WiFi stick, and run the installer (see [deployment-guide.md](deployment-guide.md)). Restart when asked.
2. **Touchscreen:** the kiosk starts on the UI. Check the UI's own keyboard in text fields (run names, a formula) and that a swipe over a plot scrolls the page and two fingers zoom it (touch, not mouse clicks). `./windtunnel info` shows the AP passphrase and the admin PIN.
3. **Nodes:** flash the pitot and balance ESP32s (and the fan node, step 4) from the Nodes screen (USB to the Pi), adopt them with the Pitot and Force-balance templates. **Check the HX711 pin mapping** (which cell is lift front/rear/drag) and the SDP address (0x26 for SDP811). The 6-component balance's ESP32-S3 is adopted with the *6-component balance node* template (its six HX711s on the datasheet's pins, [hardware/force-balance.md](hardware/force-balance.md)).
4. **Fan node and fan output (D70), with the cabinet switched to external setpoint:** adopt the fan node (template *Fan node*), Configure → *Drives the fan*; check that killing the backend or switching off the Wi-Fi drops the output to 0 V within a second. Then System → Calibration → Fan → **Measure output voltage**: a multimeter at the BNC input, the voltage at a few fan powers; saving corrects the output so that x % gives x % of 10 V. This also answers the open question about saturation near 20 m/s (module potentiometer or the drive's current limit). The fan curve is measured by the controller tuning (step 7).
5. **Zero the airspeed** with the fan off, and **type in the air temperature** from a thermometer in the room (Channels → Air temperature; the pitot sensor's own temperature is that of its warm box, D62). Then check the airspeed against the handheld PCE-PDA at a few speeds; recalibrate in the UI if needed.
6. **Models and the balance:** enter each model in the library (Model screen → Change model → New airfoil): a number to write on it, name, section shape, chord, span, rod position. Then set up the balance in use (D65, [hardware/force-balance.md](hardware/force-balance.md)): System → Calibration → Force balance → **Setup**: **choose the preset** (3-component floor or 6-component platform), check each cell's channel and the mounting, and **measure the model point** (where the model is held; for the platform balance the preset's (0, 0, 100) mm is a placeholder). **Tare**, then do the **sign check** on the setup screen (push along +x, +y, +z: the cells of that direction must rise; else tick Invert). The loads are now *nominal* (about ±15 %). While the platform balance is still on the desk without a sting, its **quick calibration** (weights only, a few minutes) measures the cells' scales: lift, rolling and pitching moment are then calibrated, the rest stays nominal. Then **calibrate the balance** (Force balance → Calibrate, following the suggested plan, each load between two zeros, D67: the floor balance about 10 minutes with 500–700 g weights and the pulley; the platform balance 35 load cases on the cross of profiles, about an hour, with 150–1000 g weights and pulls over a ball-bearing pulley; it is kept on the Pi as it goes, and Export CSV gives every reading). **The force-balance calibrations made before D65 are removed at the first start of this version** (they were test calibrations; recorded runs are not touched): calibrate again. Check the result once: a weight at a new place should read its own weight and moment; then check the moment as described in [hardware/force-balance.md](hardware/force-balance.md) (until then it is marked rough). The C_m formula and the 6-component coefficients C_Y, C_l, C_n are only added to a fresh install: on this Pi add those wanted on the Channels screen (`cm`: `moment / (q * area * chord)`; `cy`: `side / (q * area)`; `cl_roll`: `roll / (q * area * span)`; `cn`: `yaw / (q * area * span)`).
7. **Controller tuning** (D62, [spec/tuning.md](spec/tuning.md)): with the test section empty, System → Calibration → Airspeed controller → start the automatic tuning, *standard* (about 40 min; *quick* takes about 20 min). It measures the fan curve, the tunnel's dead time and time constants, works out the settings and tries the current and the proposed ones. Read the report (the dead time and time constant should look plausible, the model check and the trial should agree with the simulation) and apply it. Then step the target (e.g. 5 → 10 → 15 m/s): it should settle without large overshoot. The defaults come from the plant model, not from the real tunnel.
8. **Safety behaviour:** STOP; pull the pitot node's power while running in airspeed mode (the fan must ramp down with an alarm); with the fan in fan power mode, check that the airspeed reads positive (swapped tubes read negative and airspeed mode refuses to start); close the browser while running (the fan must stop after 60 s).
9. **Access point change:** on the System screen change the AP passphrase and do *not* confirm. After the revert time the old passphrase must work again, and both nodes must reconnect by themselves (they get the old credentials back 15 s before the revert). Then change it again and confirm, and check that the nodes follow.
10. **Update path:** with internet over the phone, run *Check for updates* and *Install update* once from the System screen.
11. **Power button (J2):** a short press shows the question on the touchscreen; *Cancel* closes it. A press and a second press shuts down (the fan output drops to 0 V first). With the service stopped (`sudo systemctl stop windtunnel`), a single press shuts down at once. Pressed again, the Pi starts.

## Known limitations / later

* Response bodies in the OpenAPI schema are untyped (the frontend has hand-written response types).
* The UI WebSocket learns about admin unlock/lock only on reconnect (the frontend reconnects after unlock/lock).
* Statistics for older history ranges come from stored bucket means (marked "≈" in the UI).
* CBOR and the `stepper` / `uart_lines` drivers are not implemented in the firmware yet.
* The `ads1115`, `bme280` and `as5600` drivers (firmware 1.0.8) and the measured ambient pressure,
  humidity and model angle (D59) are tested on the host and in demo mode only, not on the chips.
  An energy meter for the cabinet's three-phase supply is planned; the meter is still to be chosen.
* The `pulse_counter` driver (firmware 1.0.10: the fan's speed in rpm from a hall or optical sensor
  on the shaft, or any pulse source up to about 20 kHz) is tested on the host and in demo mode only
  (the simulated node reports about 1500 rpm at full drive), not with a sensor on a chip. Channels
  in rpm can be shown in Hz or 1/s.
* The 6-component platform balance (D65) has run only in demo mode and the tests: its node (ESP32-S3, six HX711s) has not been flashed, the positions of cells 1, 5 and 6 are still assumed (datasheet), and the model point is a placeholder until measured. Its suggested load plan is checked to calibrate all six loads against a simulated balance only. Whether the known loads part every load is judged by a fixed share (each load's part the others do not explain, at least 0.2 %); check it against real calibrations.
* The fan through a node output (D70) is tested on the host only: no fan node has driven the
  cabinet yet. The `gp8403` driver (firmware 1.0.12) has not run on a chip: its address switches,
  running from 3.3 V, the 0/5/10 V levels, the 0 V at every boot (log line "GP8403 outputs done …")
  and unplugging it are to be checked with a DFR0971. With the PWM module: the voltage follows
  the fan power, and a backend kill, the Wi-Fi off and the node's power off each drop it to 0 V
  within about a second. A fan node that hangs without restarting keeps its output until its
  10 s watchdog; the cabinet's NOT-AUS covers that.
* Motors on a servo output (D64) are tested on the host only: no ESC has been driven yet; check
  that min_us/max_us match the ESC's range and that the node's failsafe stops it.
* Sequences (D63) have run only against a fast simulated tunnel in the tests (not on the Pi, the
  ESP32s or the tunnel): how long `wait until steady` takes, the node outputs' ramps and the results
  of a real polar are untested.
* The controller tuning (D62) has run only against the demo's simulated tunnel: its durations, the step fits and the recommendation are untested on the real tunnel, and the simulated tunnel's dead time, lags and drive ramp are estimates until real recordings exist.
* Test matrix (airspeed × AoA) is a placeholder, as agreed.
* The in-app help (D66) has five articles so far (the screens at a glance, STOP and what stops by
  itself, exporting data, adding a node, the quick balance calibration); the other groups have no
  articles yet. Screens without an article of their own point their ? button at their section of
  *The screens at a glance*. Rendered and clicked through in headless Chromium at 1920×1080,
  800×480 and 390×844, light and dark; not seen on the touchscreen yet.
* Outputs on a node (a switch, the dimmable `pwm_out`, RGB LEDs, a servo) are controlled from
  the node cards and, where chosen in Configure, from the Tunnel screen; a servo moves the AoA
  once it is chosen for it (D57, D58). Not tried on hardware yet: no servo, LED strip or WS2812
  so far. For a light, the output's failsafe should be "hold" (the default), not "off".
