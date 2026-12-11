# Tuning the airspeed controller

In airspeed mode a controller sets the fan power so that the airspeed reaches and holds the
target. How strongly it reacts (its *gains*) has to suit the tunnel: too weak and it is slow,
too strong and it overshoots, because the air takes a second or two to come round the
circuit to the pitot tube. The **automatic tuning** measures how the tunnel responds to the
fan, works out the best settings for it and tries them out. Nothing changes until you apply
its report. Run it once when the tunnel is set up, and again after a change to the fan, the
drive or the [output voltage correction](help:calibration/fan-output).

## Before you start {#before}

* The **test section is empty**: no model, nothing loose. The fan runs up to the highest power
  you allow, for a long time.
* The drive is on **external setpoint** and switched on (see
  [The fan output and the drive](help:calibration/fan-output#external-setpoint)).
* The fan is stopped, and the airspeed has a reading (the pitot node is online). Zero the
  airspeed first, with the fan stopped ([Zero the airspeed](help:calibration/airspeed#zero)).
* If you want to correct the output voltage, do it **before** the tuning.
* No sequence is running. The admin PIN.

## Start the tuning {#start}

1. Open [System](app:system) → *Calibration*. In the **Automatic tuning** panel tap
   **Tune automatically** (admin PIN).
2. Under **How long**, choose:

   | Length | Time | For |
   |---|---|---|
   | **Quick** | about 20 min | a first look, less precise |
   | **Standard** | about 40 min | normal use |
   | **Thorough** | about 1 h 40 min | the best result, with a check of the model |

3. **Highest fan power:** tap the number to change it (30 to 100 %). The run never goes above
   it, and also stays 1.5 m/s below the controller's maximum airspeed.
4. Tick **The test section is empty**.
5. Tap **Start**. If it is grey, the text beside it says why (*Stop the fan first*, *There is no
   airspeed reading*, …).

## While it runs {#running}

The view *Controller tuning* shows the progress, the time left, the steps with the current one
highlighted, a live plot of the fan power and the airspeed, and the last lines of its log.

| Step | What it does | Quick / standard / thorough |
|---|---|---|
| Warming up | The fan at half power while the drive and the air settle | 1 min / 5 min / 10 min |
| Fan curve | Fan power in steps up from 5 %, then down: which power gives which airspeed | 10 % steps / 5 % steps / 5 % steps, twice |
| Steadiness | A few powers held: how much the airspeed wanders by itself | 3 levels × 30 s / 4 × 90 s / 6 × 3 min |
| Small steps | ±5 % steps at each level: how strongly and how quickly the airspeed follows | 3 levels / 4 levels, twice / 6 levels, 4 times |
| Large steps | For example 20 % to 60 % and back: how fast the drive lets the fan speed up and slow down | 1 pair / 2 pairs / 2 pairs, twice |
| Model check | Quick random switching around two powers: checks the model on new data | thorough only: 2 × 4 min |
| Analysis | The tunnel computer works out a model of the tunnel and the best settings | about 20 s |
| Trying the settings | Target steps in airspeed mode: first with the current settings, then with the proposed ones | 1 / 1 / 2 sequences |

Good to know:

* **Closing the view does not stop the tuning.** The Calibration screen shows *The automatic
  tuning is running*; **Show** opens the view again.
* **STOP** (or **Stop** in the view) ends it at any time. What was measured until then is kept
  and analysed, and the report is marked *stopped early*.
* It also ends by itself when someone switches the mode or sets a value by hand, when the
  airspeed is lost or no air moves, or on an alarm. The fan is always stopped at the end.
* The whole run is recorded as a run *Controller tuning …* on the [Data](app:data) screen, for
  export. The tuning starts and ends it itself: the Tunnel screen shows *Ends with the tuning*
  instead of **End run** meanwhile.
* While it runs, the controller settings cannot be changed.

## Read the report {#report}

When the tuning ends, its report opens. Later, it is in the list **Reports** in the Automatic
tuning panel, with the date, the length, *completed* or *stopped early*, and *in use* or
*applied*. The buttons at the top of the report jump to its sections:

| Section | What it shows |
|---|---|
| **Summary** | Completed or stopped early (and why), the duration, the air temperature and density during the run, and the **usable airspeed** range the fan reaches. |
| **Recommendation** | The settings it proposes, next to the ones in use now, with notes in words. |
| **Before and after** | The same target steps, simulated on the model of the tunnel and measured on the tunnel, with the settings before and the recommended ones. |
| **How the tunnel responds** | Per airspeed, for steps up and down: the **dead time** (how long until the airspeed starts to change) and the **time constant** (how long it then takes to get about two thirds of the way). |
| **Step responses** | Each small step with its fitted curve. |
| **Steadiness** | How much the airspeed moves by itself at a few powers: peak to peak, drift per minute, main frequency. |
| **Fan curve** | Which fan power gives which airspeed, stepping up and down. |
| **Model check** | Thorough only: how well the model predicts data it was not made from. |
| **Large steps** | How fast the drive lets the airspeed rise and fall. |

![A tuning report: the summary and the recommendation with the settings now and recommended](img/tuning-report.webp "The tuning report")

### The recommendation {#recommendation}

The structure is one of:

* **PI:** one Kp and Ki for all speeds, with the feedforward from the fan curve.
* **PI with settings per speed:** Kp and Ki change with the target airspeed (a table), because
  the tunnel reacts differently at low and high speed.
* **Smith predictor:** PI with settings per speed, plus a model of the tunnel, so that the dead
  time does not make it overshoot. It is chosen only when it is clearly better, as it relies
  more on the model.

Beside it: **Kp** (how much the fan power changes at once per m/s of difference from the
target), **Ki** (how quickly the remaining difference is worked off), **Steady within ±** (twice
the airspeed's normal fluctuation: within this it counts as steady) and the **Setpoint ramp**
(how fast a new target is approached, a little slower than the drive can follow).

How the settings were chosen: many candidates are simulated on the measured model. Each must
still work with the dead time and the gain 30 % off (*Robust*), with less than 15 % overshoot.
Of those, the one with the smallest error (*IAE*) and at most 5 % overshoot wins.

### Before and after: the trial {#trial}

The right-hand side of *Before and after* is measured on the tunnel during the last step of the
run: the same target steps with the settings before and with the recommended ones, each with
its **overshoot** (how far past a new target, in % of the step), **settling time** (until it
stays within the tolerance) and **IAE** (the difference from the target added up; smaller is
better). A trial that overshoots past the tuning's limit is ended early and says so.

The recommendation should be at least as good here as in the simulation on the left.

## Apply the settings {#apply}

1. In the report tap **Apply** (or **Apply the recommendation**) (admin PIN).
2. Confirm *Apply the recommended settings?*.

The controller now uses the structure, the gains (and the table per speed), the tolerance, the
ramp and the measured **fan curve** as its feedforward. The report shows **In use**, and the
Airspeed controller panel shows *Tuned: automatically, on …*. The settings it had before are
kept in the report for comparison; applying an older report goes back to that one's settings.

Applying is refused while the fan holds an airspeed (stop it first), while a tuning runs, for a
report without a recommendation, and for a report made before the output voltage correction
was changed.

## Tune by hand {#by-hand}

The **Airspeed controller** panel shows the settings in use. **Tune by hand** (admin PIN) opens
them for changes; each change applies at once:

| Setting | Range | What it does |
|---|---|---|
| **Kp** | 0–50 %/(m/s) | Fan power change per m/s of error, at once |
| **Ki** | 0–20 %/(m·s⁻¹·s) | How fast the remaining error is worked off |
| **Setpoint ramp** | 0.2–20 m/s per s | How fast a new target is approached |
| **Max airspeed** | 5–40 m/s | The highest target allowed |
| **Steady within ±** | 0.05–5 m/s | Within this the airspeed counts as steady |
| **Feedforward from fan map** | on or off | Starts from the fan power the fan curve gives for the target |

* With settings per speed or a Smith predictor from a tuning in use, Kp and Ki here have no
  effect. **Use one Kp and Ki for all speeds** (or **Use a plain PI**) switches to a plain PI
  first.
* Change one gain at a time and watch the airspeed plot after a target step.
* A change of Kp, Ki or the structure by hand ends *Tuned: automatically*; the panel then says
  *by hand, or not yet*.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Start* is grey: *Stop the fan first* | Stop the fan. The tuning starts with the fan stopped. |
| *There is no airspeed reading* | Check the pitot node on [Nodes](app:nodes). |
| *The fan power allowed is too low for a tuning* | Allow at least 30 %. |
| *… the airspeed changes too little for a tuning. Allow a higher fan power.* | The airspeed still rises at the highest power allowed, but the range is too small. Allow more fan power. |
| *No airflow* or *The airspeed does not rise enough with the fan power* | The drive is not on external setpoint (or is off), or the pitot tubes are not connected. |
| *The airspeed reading was lost* | The pitot node dropped out: check it on [Nodes](app:nodes) and its Wi-Fi. |
| *The tuning was stopped (STOP, or the fan was changed by hand)* | Someone pressed STOP or changed the fan. Start it again. |
| *Not enough was measured for a recommendation* | The run stopped before the fan curve and a small step were measured. Run it again and let it finish. |
| Applying is refused: the fan curve is out of date | The output voltage correction changed after this report. Run the tuning again. |
| The airspeed overshoots in use | Run a *standard* or *thorough* tuning, or lower Kp by hand. |
