# Example sequences

Complete programs to copy and change. Each one is explained line by line where it matters.
To use one: on [Sequences](app:sequences) tap **New sequence**, switch the editor to
**Code**, replace the text with the example and look at the **Check** tab. Names such as
`aoa` (the servo that turns the model) or `light` only work when your tunnel has that
output; the check says which names it knows. The statements are explained in
[The sequence language](help:sequences/language).

## A polar at three speeds {#polar}

The tunnel's own example *Polar at three speeds*: for each airspeed, every angle of attack
from −4° to 12° in steps of 2°, with a capture at each point.

```matlab
% Polar at three speeds
for v = [10 15 20]
    set airspeed to v over 10 s     % ramp from the current value
    wait until steady
    for a = -4:2:12
        set aoa to a                % a step
        wait 3 s
        capture 10 s as "polar"
    end
    if tair > 35
        stop "Air too warm"
    end
end

at end
    set aoa to 0
end
```

* `for v = [10 15 20]` runs the lines inside three times, with `v` = 10, 15 and 20.
* `set airspeed to v over 10 s` ramps the airspeed target from where it is to `v` in 10 s.
  `wait until steady` then waits until the controller holds it (at most 2 min).
* `for a = -4:2:12` is −4, −2, 0, … 12: nine angles. `set aoa to a` moves the servo at
  once, `wait 3 s` lets the model and the flow settle, `capture 10 s as "polar"` averages
  every channel for 10 s and adds one row to the table *polar*.
* `if tair > 35` checks the air temperature after each speed and ends the sequence with
  that message when it is too warm.
* `at end` puts the model back to 0° however the sequence ends, also after STOP.

The table *polar* gets 27 rows (3 speeds × 9 angles). On the results screen the preset
**C_L vs α** draws one line per airspeed. See [Results tables](help:sequences/results).

## A speed sweep {#speed-sweep}

The example *Speed sweep*: one row at each airspeed from 5 to 25 m/s, in steps of 2.5.

```matlab
% Airspeed sweep against the reference probe
for v = 5:2.5:25
    set airspeed to v at 1 m/s per s
    wait until steady (max 1 min)
    capture 15 s as "sweep"
end
```

* `5:2.5:25` is 5, 7.5, 10, … 25: nine values.
* `at 1 m/s per s` ramps at a fixed rate instead of a fixed time, so each 2.5 m/s step
  takes 2.5 s.
* `(max 1 min)` gives `wait until steady` its own limit instead of 2 min. If the airspeed is
  not steady by then, the sequence ends as failed, saying so.

Useful to compare the tunnel's airspeed with a handheld probe, or to see how the forces
grow with speed. Values above the maximum airspeed (*Max airspeed*, under System → Calibration →
*Airspeed controller*) are refused by the check, naming the value.

## Repeat and average: a noise check {#noise-check}

The same point five times, to see how much a measurement varies.

```matlab
% Noise check: the same point five times
set airspeed to 15 over 10 s
wait until steady
repeat 5 times
    wait 5 s
    capture 10 s as "noise"
end
```

* `repeat 5 times` runs the lines inside five times; it has no loop variable.
* Each row holds every channel's **mean** and **spread** (standard deviation) over its 10 s.
  The spread in one row is the noise *within* a capture; how much the five means differ is
  the repeatability *between* captures. In MATLAB: `mean(T.lift)`, `std(T.lift)` and
  `mean(T.lift_std)`.

## Weights with long waits and Skip wait {#weights}

A sequence can also run with the fan off, for example to load the balance with weights by
hand. Each `wait 10 min` gives you time; tap **Skip wait** in the running view as soon as
the weights are on.

```matlab
% Weights on the balance, the fan off: one row per weight
for m = [0 100 200 500]        % grams on the platform
    wait 10 min                % put the weights on, then tap Skip wait
    wait 5 s                   % the platform settles
    capture 10 s as "weights"
end
```

* The loop value `m` is only a label here: it is written into each row (column `m`), so
  the table says which weight was on.
* **Skip wait** ends the current `wait` at once. If you are not ready, let it run: the
  waiting goes on for up to 10 minutes.
* Do not touch the platform during the `wait 5 s` and the capture.

This is not the balance's calibration: for that, use the calibration on the Calibration
screen ([Quick calibration of the force balance](help:balance/quick-calibration)).

## Waiting for a condition: wait until and while {#wait-until}

`wait until` waits for a measured value. It always needs a limit, so it can never wait for
ever; when the limit passes first, the sequence ends as failed.

```matlab
% Each speed only once the air has cooled below 30 °C
for v = [10 15 20]
    set airspeed to 5 over 5 s
    wait until tair < 30 (max 10 min)
    set airspeed to v over 10 s
    wait until steady
    capture 20 s as "speeds"
end
```

`while` repeats lines as long as a condition holds, also with a limit:

```matlab
% Run at 20 m/s as long as the air stays below 35 °C
set airspeed to 20 over 20 s
wait until steady
while tair < 35 (max 30 min)
    capture 30 s as "endurance"
end
```

* The limit of `while` is a time, `(max 30 min)`, or a number of rounds, `(max 20 times)`.
  When it is reached, the loop simply ends and the sequence goes on.
* A condition reads the newest value of a channel. If that channel has no fresh value (its
  node went offline), the sequence ends as failed: it never acts on old data.

## At the end: smoke and lights {#at-end}

The `at end` block holds `set` lines that run however the sequence ends: finished, its own
`stop`, STOP, or a problem.

```matlab
% Smoke over the wing, for photos
set light to white 100
set airspeed to 4 over 5 s
wait until steady
for a = [0 5 10 15]
    set aoa to a over 2 s
    mark "new angle"
    wait 20 s
end

at end
    set aoa to 0
    set light to off
end
```

* `set light to white 100` sets a light's colour and brightness (%). `light` is the name of
  a light output on a node; yours may be called differently.
* `mark "new angle"` writes a marker with that text and the time into the recording, so
  you can find the moments later.
* Without the `at end` block the light would stay on and the model at 15° after STOP. The
  fan needs no line: it turns off at the end (unless you took it over by hand).
* `at end` cannot set the airspeed, the fan or a motor (they stop by themselves) and has
  only `set` lines, which run at once (a ramp there is left out).
