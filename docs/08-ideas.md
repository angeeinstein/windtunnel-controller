# 8. Ideas and open questions from the December review

On 2026-12-02 five reviewers with a fresh context each went through one part of the system:
the backend core, the API and node link, the firmware, the UI, and the installer with the
agent. Every bug they found was checked and fixed (pull request #4). This page collects what
is **not** a plain bug: improvements, features and decisions to discuss with the owner. Nothing
here is built yet. The proposals are a suggestion, not decided.

## Decided earlier, but not built

* **Full-rate export (D43).** D43 agreed one row per 10 Hz frame *with optional full-rate
  raw rows*. The export today always averages into 100 ms frames, so 100–500 Hz pressure data
  can never leave the Pi at its full rate. *Proposal:* a second file option "raw samples, one
  row per sample", with channel, time, value and status columns.

## Fan safety and control

* **A deliberate fan start.** Start goes straight to the remembered value, for example 80 %
  left over from a calibration. Options:
  * set fan power back to 0 on STOP, like cruise control needing "Resume";
  * hold Start for a second, as on industrial panels;
  * confirm when the start target is above about 10 m/s.

  Also show "Run program" with its top speed and length before it starts.
* **The fan power slider.** A tap anywhere on the slider track jumps to that value, also
  while the fan runs. *Proposal:* while running, only dragging the knob changes the value, so a
  brush with a glove cannot command 90 %.
* **Airspeed signal lost.** Today the fan ramps down and resumes if the signal comes back
  before it reaches 0. A flaky Wi-Fi link would make the fan surge up and down. *Question:*
  should a lost signal always stop the fan?
* **Overspeed guard.** Stop when the airspeed stays above the maximum plus a margin for a few
  seconds. A fan stronger than the controller's table does overshoot (the controller now still
  settles at the target).
* **Fit the controller to the real fan.** The feedforward table and the PWM linearisation come
  from a model and the old calibration data, and nothing in the UI can set them. *Proposal:* a
  guided "measure the fan" step on the Calibrate screen. It steps the fan power and records the
  settled airspeed (the table) and asks for the BNC voltage at a few points (the linearisation;
  checklist item 4).

* **A pitot that reads too low.** The controller's integral now removes a mismatch between
  the fan and its table, but by the same rule a leaking pitot tube that still reads above
  1 m/s makes it push the fan up to 100 % (the no-airflow check only catches readings near
  0). *Proposal:* a plausibility check of airspeed against fan power from the measured fan
  table, once that table exists.
* **Start during an update.** Update, repair and rollback are refused while the fan runs, but
  the fan can still be started while such a job is running; the restart then stops it.
  *Proposal:* refuse a start while a system job runs.

## Data and storage

* **Idle data volume.** While nothing runs, about 80 rows per second are still written:
  fan output, setpoint, forces and coefficients at 10 Hz. That is about 8 MB per hour, or
  roughly 70 GB per year. *Proposal:* compact these during idle as well, or store system
  channels only when they change.
* **Retention and kept runs.** Retention never deletes runs marked "keep". A disk full of
  kept runs would stop all recording. *Proposal:* raise an alarm when only kept data is left to
  delete, and show it on the Data screen.
* **A backup before updates.** An update that changes the database layout cannot be rolled
  back: the older version now refuses to start on it and says so. *Proposal:* the update takes
  a copy of the database first, if the disk has room for it. This touches recorded data, so it
  is the owner's decision.
* **Channel history.** A channel's label and unit live in one row per key, so renaming a
  formula or a node template relabels its whole history. *Proposal:* a new channel identity for
  each definition, so old data keeps the label it was recorded with.
* **Export details.**
  * Fill the "Run" column for range exports too; it is empty unless one run is exported.
  * Offer "Download to this device" next to the USB stick for laptops and phones on the Wi-Fi.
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

* **Boot-loop guard.** A stored configuration that crashes the node makes it reboot forever,
  and the server never sends it again because the hash matches. *Proposal:* after about three
  crash resets in a row, the node starts without its stored configuration and reports that.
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

* **Phone navigation.** The 7-item bottom bar scrolls sideways and hides Calibrate, Nodes and
  System. Material's guideline is at most 5 items plus "More".
* **Plots on phones.** They take every vertical swipe, so the page is hard to scroll.
  *Proposal:* two fingers to pan, as embedded Google Maps does.
* **Data timeline.** It always spans the whole recording; after months, a 2-minute run is
  less than a pixel wide. *Proposal:* zoom and presets ("Today", "Last hour", a run), like
  Grafana's time picker.
* **Small things:**
  * the status chip "Offline" reads as if the tunnel were offline; it means "No internet";
  * the "connection lost" message could be a full-width strip under the header rather than a
    box over the plot controls;
  * the program step list repeats itself ("Hold | Hold 5.0 m/s");
  * the node configuration could show I²C addresses in hex ("0x26 (38)") as the datasheet
    does, and flag duplicate pins and input-only pins (GPIO 34–39) as outputs right away;
  * theme, and perhaps units, could be kept per device, with only the export settings global.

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
