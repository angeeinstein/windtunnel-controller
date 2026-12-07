# Automatic controller tuning (D62)

The tuning program finds out how the tunnel responds to the fan, and from that the controller
settings. It runs once on site: 20 minutes to about 1 h 40 min, test section empty. It replaces
measuring the fan curve and tuning Kp/Ki by hand: the fan curve the feedforward uses now comes
only from an applied tuning report. This file is the contract between the backend
(`backend/windtunnel/tuning.py`, `control.py`, `api.py`) and the screens
(`frontend/src/views/Calibration.tsx` and the tuning views).

## 1. What it measures, in this order

Everything runs in fan power mode. The run ends at once on STOP,
another mode, a hand-set value, a lost airspeed, no airflow, or an alarm, and the fan is stopped at
the end. This is watched during the analysis too, which runs while the fan still turns. A stopped
run keeps what it has measured: it is analysed as far as possible and marked `completed: false`.
If the analysis itself fails (a fault in the program), the report keeps the measured series and
the fan curve without statistics, fits or recommendation, with `stopped_reason` "The analysis
failed: …"; the details go to the log.

The run never asks for a fan power above `max_fan` (from the request, at least 30 %: below that
the airspeed changes too little for a tuning, and the start is refused), and never for one whose
airspeed would exceed the controller's `max_airspeed` − 1.5 m/s. The fan curve phase finds that
limit: it stops stepping up at the first step that settles above it, when the next step would
(going on as the last one did) come within 0.5 m/s of `max_airspeed`, when the airspeed passes
`max_airspeed` − 0.5 m/s during a step (that step is left out), or when the airspeed no longer
rises (two steps of less than 0.15 m/s: the tunnel saturates). The later phases stay in the
usable range it found: from the first power that gives 2 m/s to the last one where the airspeed
still rises, below the limit. That range needs at least 3 such powers spanning 15 %; when the
airspeed still rises at `max_fan` but the range is smaller, the run stops with "allow a higher fan
power". An airspeed above `max_airspeed` + 0.5 m/s ends the run.

In a closed-loop trial (`verify`) the controller may overshoot, above all with the current
settings. When the airspeed passes the limit (`max_airspeed` − 1.5 m/s) there, only that trial
ends: the fan goes to fan power mode at the fan curve's power for the middle of the usable range,
the trial is marked `stopped: "overshoot"` with its `v_peak`, and the run goes on (the proposed
settings are still tried).

| # | Phase (`phase` key) | quick | standard | thorough | What for |
|---|---|---|---|---|---|
| 1 | `warmup`: fan at 50 % of the allowed range (5 % to `max_fan`), reached in 5 % steps every 2 s, or less once the airspeed reaches half the limit | 1 min | 5 min | 10 min | the drive and the air settle; drift |
| 2 | `fan_curve`: steps up from 5 %, then down; settled mean at each step (finer steps, in 0.5 % units, when `max_fan` would give fewer than 8 powers) | 10 % steps | 5 % steps | 5 % steps, twice | feedforward table, up/down difference |
| 3 | `steady`: hold several powers | 3 levels × 30 s | 4 × 90 s | 6 × 180 s | normal fluctuation: spread, drift, dominant frequency |
| 4 | `steps`: 5 % up from each level and back down (one repeat: a step up and a step down) | 3 levels × 1 | 4 × 2 | 6 × 4 | gain, dead time, time constant, per speed and direction |
| 5 | `large_steps`: e.g. 20↔60 %, 30↔80 % | 1 pair | 2 pairs | 2 pairs × 2 | how fast the drive lets the fan accelerate and slow down |
| 6 | `prbs`: ±3 % pseudo-random switching (a 7-bit maximal-length sequence, one bit per half the dead time plus time constant, 1–5 s) around 2 levels | – | – | 2 × 4 min | checks the fitted model on data it was not fitted to |
| 7 | `verify`: closed-loop target steps, current settings, then the proposed ones | 1 sequence | 1 | 2 | the real result of the recommendation |

**How a step is held.** A step is held until the airspeed has settled: the 1 s means 2 s apart
differ by less than 0.1 m/s. The minimum hold is max(20 s, 5 × the time constant found so far),
and the maximum is 120 s. Each step is recorded at the airspeed's full rate.

**Approximate lengths:**

| Length | Duration |
|---|---|
| `quick` | about 20 min |
| `standard` | about 40 min |
| `thorough` | about 1 h 40 min |

These were measured against the demo's simulated tunnel. Every step holds at least 20 s, so the
fan curve alone takes a third of a quick run.

Progress reports the phase, the step and an estimate of the time left: the job's progress
fraction, and a log line per step such as "Fan curve: 35 % gives 7.41 m/s (pass 1 of 1). About
20 min left."

**Recording.** The whole program is recorded as a normal run named
`Controller tuning <date>` (`runs`), so the raw data can be exported.

## 2. Analysis (pure functions, host-tested on synthetic data)

**Steadiness.** For each level it reports:

| Field | Meaning |
|---|---|
| `v_mean` | mean airspeed |
| `v_std` | standard deviation |
| `v_p2p` | peak to peak, as the 1st to 99th percentile |
| `drift_per_min` | linear slope |
| `peak_hz` | dominant frequency of the fluctuation (periodogram of the detrended series; null when there is no clear peak) |

**Step model.** Each small step is fitted with first order plus dead time (FOPDT) by least
squares over the response. The parameters are:

| Parameter | Meaning |
|---|---|
| `gain` | Δv/Δu, in m/s per % |
| `dead_time_s` | delay before the airspeed starts to react |
| `time_constant_s` | how quickly it then settles |

The fit does a grid search over dead time and time constant, with gain and offset in closed form.
The result reports `fit_rmse` and the samples (`t`, `v`, `v_fit`, downsampled to at most 300 points).

Repeats at the same level and direction are combined in `operating_points`, which gives the
median and spread (half the range) of each parameter per level, for up and for down; `fan` and
`v` are the middle of the level's steps. Steps whose airspeed changed by less than 0.2 m/s are
left out. Each entry of `steps` also has its `level` (0, 1, …).

**Large steps.** One entry per step: `max_accel` on the way up, `max_decel` (positive) on the
way down (m/s², from the 1 s smoothed derivative), and `rise_s` (10–90 % of the change, either
way).

**Model of the tunnel.** The fan curve (up and down averaged) is the static map. Gain, dead time
and time constant are interpolated over the airspeed from the operating points (up and down
separately). The drive's rate limits come from the large steps (the airspeed cannot change faster
than the largest `max_accel` and `max_decel` measured). With PRBS data, the model's simulated
response on it gives `model_check` (`rmse`, `r2`; r² around each level's own mean).

**Recommendation.**
1. Candidates are simulated on that model with the real controller code (`AirspeedController`)
   on a reference sequence (target steps through the usable range, up and down: 30, 70, 45, 85
   and 20 % of it, with 55, 25, 75, 40 and 90 % added for `thorough`; each held 8 × (dead time
   + time constant), 20–60 s), with sensor noise like the measured `v_std`. They use the
   measured fan curve as the feedforward table, as applying them would.
2. The candidates are:
   - `pi`: one Kp/Ki for all speeds (the smallest of the per-speed values);
   - `pi_scheduled`: Kp/Ki per speed (`kp`/`ki`: their median);
   - `smith`: Smith predictor with scheduled Kp/Ki.
   Each is computed with the SIMC rule (Kc = T / (K · (τc + L)), Ti = min(T, 4 (τc + L)),
   Ki = Kc / Ti), per speed with the larger gain and dead time and the shorter time constant of
   up and down; for `smith` with L = 0, as the predictor takes the dead time out of the loop.
   Kp and Ki are limited to what the controller settings accept (Kp 0.001–50, Ki 0–20; the
   candidates are simulated with the limited values); when the recommended one was limited, a
   note says so.
   τc goes from 0.5 L to 3 L (0.5, 0.75, 1, 1.5, 2, 3). The integral time is also tried 2 and
   4 times longer: the feedforward already does most of the work on a target change, and with
   SIMC's Ti the integral of the lag while the airspeed follows makes every candidate overshoot
   by 10–25 % (found on the simulated tunnel).
3. Each candidate is also simulated with the dead time 30 % longer and shorter and the gain 30 %
   higher and lower: a candidate must stay stable, with overshoot under 15 %, in all of them.
   The gain is changed around the operating point (where the feedforward puts the fan), so the
   feedforward stays right and only the loop gain changes. Stable: in the last third of each
   target the airspeed swings by less than the tolerance (its range less its net change, so a
   slow creep towards the target is no swing).
4. Of the robust ones, the lowest integral of absolute error (IAE) with overshoot ≤ 5 % wins. A
   `smith` result is chosen only if it is clearly better (IAE at least 15 % lower) than
   `pi_scheduled`, because it depends more on the model. `pi_scheduled` is chosen over `pi` only
   with an IAE at least 1 % lower. Without such a candidate: the robust one with the least
   overshoot; without a robust one, the most cautious `pi`, with a note saying so.
   Overshoot is in % of the target step (the largest), `settle_s` the longest time until the
   airspeed stays within the tolerance (null: one did not settle within its hold), IAE over the
   target steps in m/s · s; on the tunnel (verification) all three on the 1 s mean.
5. Also recommended:
   - `tolerance` = max(0.1, 2 × the largest `v_std`), rounded to 0.05, at most 5 m/s (the most
     the settings accept; a note says when it was limited);
   - `ramp` = 0.8 × the smaller of `max_accel` and `max_decel`, between 0.5 and 5 m/s per s,
     rounded to 0.1 (the current ramp without large steps). Each candidate is simulated with
     this ramp, the current settings with the current one. When the proposed ramp is slower than
     the current one, a note says why: the drive cannot change the airspeed faster, so with a
     faster ramp the airspeed falls behind the target and then overshoots.
6. `comparison` lists the current settings and the best candidate of each structure, with their
   simulated series; for the recommended structure it is the recommended candidate itself (in the
   fallbacks of step 4 it need not be that structure's best). `chosen` is true on exactly that
   entry. `settings` holds `kp`, `ki` and, for gains per speed, `gain_table`.

## 3. Controller (control.py)

`ControllerSettings` gains these fields. Without them it behaves as before.

| Field | Meaning |
|---|---|
| `structure` | `"pi"` (default) or `"smith"` |
| `gain_table` | `[[v, kp, ki], …]`, sorted by v. Empty: `kp` and `ki` for all speeds. Otherwise Kp and Ki are interpolated linearly at the current setpoint, and held flat beyond the ends. |
| `model` | `{"points": [[v, gain, dead_time_s, time_constant_s], …]}`, for the Smith predictor (default `{"points": []}`) |
| `tuned` | `created` (µs) of the tuning report the settings came from, or null; a change by hand to Kp, Ki, `structure`, `gain_table` or `model` sets it to null |

**Smith predictor.** The controller keeps an internal model:
- `vm` follows the fan curve's airspeed for the current output with the model's time constant at
  `vm`, without a delay;
- `vmd` is `vm` delayed by the model's dead time at `vm`, kept in a buffer of the last 10 s of `vm`.

The PI then works on `v_meas − vmd + vm` instead of `v_meas`. On a bumpless start the model starts
at the measured airspeed. The integral separation, anti-windup and slew limit apply as before;
the rate of change that tells whether the airspeed has settled is that of `v_meas − vmd + vm`.
The model has one dead time and time constant per speed, the average of up and down, although
the airspeed falls more slowly than it rises; separate up and down time constants are a possible
later step if the real tunnel shows a large difference.

While the airspeed signal is briefly lost (the fan holds its power for up to 5 s) the model goes
on with the held output, so nothing jumps when the signal is back.

**Changing the settings while the airspeed is held** is bumpless: after the change the integrator
is preloaded again so that the output stays where it was (with the new Kp, gain table, structure
or feedforward), and switching to the Smith predictor starts its model at the measured airspeed.

The ramp, feedforward, watchdogs and safety stops are unchanged.

## 4. API

All writes need the admin PIN (🔒).

| Endpoint | What it does |
|---|---|
| 🔒 `POST /api/control/tuning` `{length: "quick"\|"standard"\|"thorough", max_fan: 30–100 (100), confirm_empty: true}` | Starts the program as a job (`Job`, kind `tuning`; title "Controller tuning"; progress fraction and lines). It is refused unless the fan is stopped, there is an airspeed reading and `confirm_empty` is true (400 `confirm_empty`). A `max_fan` below 30 % is refused with 400 `max_fan_too_low` ("The fan power allowed is too low for a tuning: allow at least 30 %. …"). When it ends, the job's result is `{"report": <id>}`. |
| `GET /api/control/tuning` | `{"reports": [{id, created, length, completed, applied, summary}]}`, newest first. `summary` is `{duration_s, structure, kp, ki, dead_time_s: [min, max], time_constant_s: [min, max], v_range: [min, max]}`; `v_range` is the report's `conditions.v_range`. |
| `GET /api/control/tuning/{id}` | The full report (section 5). |
| 🔒 `POST /api/control/tuning/{id}/apply` | Applies the recommendation (structure, Kp/Ki, gain table, model, fan curve as the feedforward table with `ff_measured` = the report's `created`, tolerance, ramp) and returns the new `ControllerSettings`. Refused (409) without a recommendation (`no_recommendation`), while a tuning runs (`busy`), when the output linearisation (*Measure output voltage*) was changed after the report was made, as its fan curve in % no longer fits (`fan_curve_outdated`: "… Run the tuning again."), and while the airspeed is held or when Kp, Ki, tolerance or ramp are outside what the settings accept (`cannot_apply`). |
| `GET /api/control/settings` (the controller settings, as today) | Also returns `structure`, `gain_table`, `model` and `tuned`. 🔒 `PUT` takes them too, and is refused (409) while a tuning runs. |

Starting is also refused while an update, repair or rollback runs or another tuning runs (409
`busy`), and while a program runs (409 `tunnel_running`). Events: `tuning.changed` (a report was
added or applied), `controller.changed`.

Reports are stored in the calibrations table as `kind = "tuning"`, so they are versioned and kept.
`active` marks the applied one.

## 5. Report

Times are in seconds from the start of the run; speeds in m/s; fan in %.

```jsonc
{
  "id": 12, "created": 1796000000000000, "length": "standard", "completed": true,
  "stopped_reason": null, "duration_s": 2710, "run_id": 41,
  "conditions": {"tair": [21.3, 23.9], "rho": [1.181, 1.172], "max_fan": 100, "v_limit": 28.5,
                 "v_range": [2.4, 27.9]},
  "steady": [{"fan": 30, "v_mean": 8.1, "v_std": 0.06, "v_p2p": 0.24, "drift_per_min": 0.01,
              "peak_hz": 0.8, "t": [...], "v": [...]}],
  "steps": [{"fan_from": 30, "fan_to": 35, "direction": "up", "v_from": 8.1, "v_to": 9.3,
             "gain": 0.24, "dead_time_s": 1.4, "time_constant_s": 3.2, "fit_rmse": 0.05,
             "t": [...], "v": [...], "v_fit": [...]}],
  "operating_points": [{"v": 8.7, "fan": 32.5,
                        "up": {"gain": 0.24, "dead_time_s": 1.4, "time_constant_s": 3.2, "n": 2,
                               "spread": {"gain": 0.01, "dead_time_s": 0.1, "time_constant_s": 0.2}},
                        "down": {"...": "same fields"}}],
  "large_steps": [{"fan_from": 20, "fan_to": 60, "max_accel": 1.9, "max_decel": null,
                   "rise_s": 9.5, "t": [...], "v": [...], "fan": [...]}],
  "fan_curve": {"up": [[5, 0.0], [10, 0.6]], "down": [[90, 19.8]]},
  "model_check": {"rmse": 0.11, "r2": 0.98, "t": [...], "v": [...], "v_model": [...]},
  "recommendation": {"structure": "pi_scheduled", "kp": 3.1, "ki": 0.9,
                     "gain_table": [[5, 4.0, 1.1], [15, 3.0, 0.8]],
                     "model": {"points": [[5, 0.3, 1.6, 4.0]]},
                     "tolerance": 0.15, "ramp": 1.5,
                     "notes": ["The dead time grows from 1.2 s at 20 m/s to 2.1 s at 5 m/s."]},
  "comparison": [{"name": "Current settings", "structure": "pi",
                  "settings": {"kp": 3, "ki": 1.2},
                  "overshoot_pct": 12.0, "settle_s": 41.0, "iae": 55.2,
                  "robust": true, "chosen": false, "t": [...], "target": [...], "v": [...], "fan": [...]}],
  "verification": {"current":  {"overshoot_pct": 9.5, "settle_s": 35.0, "iae": 48.0,
                                "stopped": null, "v_peak": 25.1,
                                "t": [...], "target": [...], "v": [...], "fan": [...]},
                   "proposed": {"...": "same fields"}}
}
```

`conditions.v_range` is the usable airspeed range the fan curve phase found (null before it).
In `verification`, `stopped` is null, or `"overshoot"` when the trial was ended early because the
airspeed passed the limit: its series then end there, `overshoot_pct` is what it reached until then
(at least that), and `settle_s` and `iae` are null (part of the sequence does not compare). `v_peak`
is the highest airspeed of the trial, the few seconds after such a stop included.

`verification` is null when the run stopped before it; `recommendation` (and `model_check`) is
null, and `comparison` empty, when the run stopped before it measured enough (the fan curve and
at least one small step). The fit fields of a step that could not be fitted are null.

**The `structure` of the recommendation:**

| Value | Controller settings it becomes |
|---|---|
| `pi` | `structure: "pi"`, empty `gain_table` |
| `pi_scheduled` | `structure: "pi"` with `gain_table` |
| `smith` | `structure: "smith"` with `gain_table` and `model` |

## 6. Air temperature (with D62)

The SDP8xx's own temperature is the temperature of the sensor box, which warms up. So the air
temperature source may now also be **typed in**, like the ambient pressure:

- `sources.temp` may be null, and that is the default;
- the constant `t_air` (°C, default 20) is used while there is no source;
- a source is also replaced by `t_air` while it reports nothing plausible (−30 to 70 °C) or nothing
  fresh. That is not silent: a warning (alarm code `air_temp_typed_in`, "The air temperature
  sensor gives no fresh, plausible value: the air density uses the typed-in … °C until it is
  back.") shows until the sensor is back or the source is set to typed in; it never replaces
  another alarm;
- the `tair` channel shows the temperature the density uses, typed in or measured;
- a run's `air` keeps `t_air` beside `p_amb` and `humidity`.

The Channels screen offers *Typed in* for the air temperature, with a keypad, the way it does for
the ambient pressure. A BME280 or another sensor in the airstream is the measured choice.
