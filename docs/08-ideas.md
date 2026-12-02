# 8. Ideas and open questions from the December review

On 2026-12-02 five reviewers with a fresh context each went through one part of the system:
the backend core, the API and node link, the firmware, the UI, and the installer with the
agent. Every bug they found was checked and fixed (pull request #4). This page collects what
is **not** a plain bug: improvements, features and decisions to discuss with the owner. What
the owner chose from it was built and is recorded in D47; what is left here is not built yet,
and the proposals are a suggestion, not decided.

## Fan safety and control

* **What the fan measurement keeps.** Where the airspeed stops rising (the tunnel's limit near
  20 m/s), the measured points are shown but not used by the controller. The dialog could say
  which ones, and warn that a later change of the output voltage correction makes the measured
  curve out of date.
* **The fan power slider.** A tap anywhere on the slider track jumps to that value, also
  while the fan runs. *Proposal:* while running, only dragging the knob changes the value, so a
  brush with a glove cannot command 90 %.

## Data and storage

* **Retention and kept runs.** Retention never deletes runs marked "keep". A disk full of
  kept runs would stop all recording. *Proposal:* raise an alarm when only kept data is left to
  delete, and show it on the Data screen.
* **Channel history.** A channel's label and unit live in one row per key, so renaming a
  formula or a node template relabels its whole history. *Proposal:* a new channel identity for
  each definition, so old data keeps the label it was recorded with.
* **Export: the "Run" column** is filled only when one run is exported; range exports could
  name the run each row belongs to.
* **Sample timestamps.** sdp8xx with averaging stamps each value at the end of its
  averaging window, and HX711 at the middle. Using the middle everywhere would line the
  channels up better, by up to half a sample period (1–5 ms).
* **Old timestamps from a node.** Samples dated in the future are now re-timed or dropped;
  samples dated far in the past are not bounded yet (a buggy node could write over stored
  samples at the same microsecond).
* **Statistics precision.** The standard deviation is computed as mean of squares minus the
  square of the mean, which loses precision for channels with a large offset (raw load-cell
  counts). A two-pass or Welford computation would not.

## Nodes and firmware

* **Brownouts and safe mode.** A crash counts towards safe mode, a brownout does not: a
  configuration whose servo or ESC draws so much current at start-up that the node browns out
  loops for ever. *Option:* count brownouts too once they repeat (e.g. 5 in a row).
* **Actuators on configuration changes.** Changing `batch_ms` or any field of a servo restarts
  the servo, so it goes limp mid-run under aerodynamic load until the next setpoint arrives.
  *Proposal:* keep actuators running across such changes, and have the server resend setpoints
  after `config.applied`.
* **Timing under a stuck sensor.** One lock is held during every sensor poll. A stuck I²C bus
  can make setpoints and keepalives wait and cause a spurious failsafe. *Proposal:* poll
  outside that lock.
* **NVS space.** A configuration near the 8 KiB maximum may not fit twice in the 24 KiB
  partition while it is rewritten. Check on hardware, or make the partition bigger at the next
  full reflash.
* **Task watchdog** for the link and command tasks, so a stuck task is noticed.

## Security (to weigh against D37 and D46)

The tunnel is in a locked basement with access granted per person, and the admin PIN is meant
as "don't change this". These are therefore questions, not recommendations:

* **One token for all nodes.** Any device with the node token can claim an adopted node's
  identity, push the real node off and send made-up airspeed to the controller. The token can
  be read from any node's flash. *Option:* a separate secret per node, issued at adoption.
* **Nodes trust any server.** A node accepts any host it finds on the access point, which can
  then command actuators or push a firmware update. *Option:* the server proves itself in
  `welcome`.
* **Catalogue contents.** A new driver catalogue is stored under the hash the node announces,
  without checking that the hash belongs to the content. A token holder could store a wrong
  catalogue under a hash no real node has used yet.
* **PIN attempts.** The limit of 5 wrong PINs per minute is shared by everyone, so one device
  trying wrong PINs locks everyone out. *Option:* count per device, or wait longer after each
  wrong attempt.

## Screens

* **Phone navigation.** The 6-item bottom bar scrolls sideways and hides System. Material's
  guideline is at most 5 items plus "More".
* **Plots on phones.** They take every vertical swipe, so the page is hard to scroll.
  *Proposal:* two fingers to pan, as embedded Google Maps does.
* **Data timeline.** It always spans the whole recording; after months, a 2-minute run is
  less than a pixel wide. *Proposal:* zoom and presets ("Today", "Last hour", a run), like
  Grafana's time picker.
* **Display settings per device.** Theme, and perhaps units, could be kept per device, with
  only the export settings global.

## Spec and code differ: which is right?

* `GET /api/control/settings`: the spec says admin only, the code leaves it open. (It only
  reads the controller settings.)
* `POST /api/calibration/capture`: the spec says open, the code needs the PIN.
* The operator watchdog: the spec says the UI's `ping` counts, the code counts connected
  screens.

## To check on the hardware

* Whether the desktop automounts USB sticks to `/media/<user>`. If it does, the export refuses
  them as "mounted elsewhere". The kiosk setup probably prevents it.
* The parts that only run on the Pi (the access point, the `become` path) have not run
  anywhere. A Debian 13 VM with a simulated Wi-Fi adapter (`mac80211_hwsim`) could test them
  before the first install.
