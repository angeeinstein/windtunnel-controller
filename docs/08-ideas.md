# 8. Ideas and open questions

On 2026-12-02 five reviewers with a fresh context each went through one part of the system:
the backend core, the API and node link, the firmware, the UI, and the installer with the
agent. Every bug they found was fixed (pull request #4). This page keeps what is **not** a
plain bug and is not built yet: improvements and features to discuss with the owner. What the
owner chose was built and is recorded in D47 and D48. The proposals here are suggestions, not
decided.

## Fan safety and control

* **The fan power slider.** A tap anywhere on the slider track jumps to that value, also
  while the fan runs. *Proposal:* while running, only dragging the knob changes the value, so a
  brush with a glove cannot command 90 %.

## Data and storage

* **Retention and kept runs.** Retention never deletes runs marked "keep". A disk full of
  kept runs would stop all recording. *Proposal:* raise an alarm when only kept data is left to
  delete, and show it on the Data screen.

## Nodes and firmware

* **Actuators on configuration changes** (only once servos are used). Changing `batch_ms` or
  any field of a servo restarts the servo, so it goes limp mid-run under aerodynamic load until
  the next setpoint arrives. *Proposal:* keep actuators running across such changes, and have
  the server resend setpoints after `config.applied`.
* **NVS space.** A configuration near the 8 KiB maximum may not fit twice in the 24 KiB
  partition while it is rewritten. Check on hardware, or make the partition bigger at the next
  full reflash.

## Screens

* **A simpler phone screen.** The owner's idea for later: on phones, a basic remote control
  (airspeed or fan power, Start, STOP, the live values) instead of every screen. The layout
  now works at every size, so this is about less, not about fitting.

## To check on the hardware

* Whether the desktop automounts USB sticks to `/media/<user>`. If it does, the export refuses
  them as "mounted elsewhere". The kiosk setup probably prevents it.
* The parts that only run on the Pi (the access point, the `become` path) have not run
  anywhere. A Debian 13 VM with a simulated Wi-Fi adapter (`mac80211_hwsim`) could test them
  before the first install.
* Firmware 1.0.3 on a real node: a stuck I²C bus while setpoints keep flowing, the task
  watchdog, and a real brownout (see the firmware README's "Not tested").
* The HX711 delay: a load step seen by both a load cell and a fast sensor (or a GPIO input)
  shows whether "2 conversion periods before data-ready" lines the force up with the pressure.
* Whether the Pi's Chromium reports the touchscreen as `pointer: coarse` (then small buttons
  are a little taller on the kiosk too).

## Only known host names (DNS rebinding)

Since D54 the UI is also advertised on the uplink's network (a phone hotspot whose laptop also
browses the internet). A malicious web page in a browser without Local Network Access (Firefox,
Safari; Chrome blocks it) could rebind its own name to the Pi's address and send control requests
there. Secrets stay safe (the admin cookie is host-bound and SameSite=strict), but running the fan
needs no PIN (D37). A check of the Host header against the names the Pi has (`<hostname>.local`,
`windtunnel`, `localhost`, IP addresses) would stop it; it would also refuse names a router hands
out (`pi.fritz.box`), so it is left for when the basement gets a shared network (D54).
