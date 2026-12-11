# Your first measurement

A first measurement from start to finish, in about ten minutes: check that everything is
ready, zero the sensors, set the model, run the fan at a fixed airspeed, record a run,
look at it in a plot and take the data home as a CSV file. Each step links to the page
with the details.

You need no admin PIN for any of this.

![The Tunnel screen with the fan holding 10 m/s: Fan control on the left, the live plots on the right](img/tunnel-running.webp "The Tunnel screen in airspeed mode, steady at 10 m/s")

## 1. Check that everything is ready {#ready}

1. Look at the header. The fan chip says *Fan stopped*. The chips of the pitot node and
   the force-balance node (for example *Pitot* and *Force balance*) are green. A red chip
   means a node is offline: see the [Nodes](app:nodes) screen.
2. At the drive cabinet: it is switched on, and its setpoint switch is on **external**.
   If you are not sure, ask the person in charge of the tunnel.
3. The model is fixed in the test section, and nothing else is in it.

## 2. Zero and tare {#zero}

With the fan stopped and the air still:

1. On the [Tunnel](app:tunnel) screen, in *Measurement*, tap **Zero airspeed**, then
   **Zero now**. Wait 2 s for *Airspeed zeroed*.
2. Do not touch the model. Tap **Tare balance**, then **Tare now**. Wait 2 s for
   *Balance tared*.
3. Check the air temperature: [Channels](app:channels) → *Constants* → *Air temperature
   (typed in)* → **Change**, and type what the room thermometer says.

Details: [Zero and tare](help:tunnel/zero-and-tare).

## 3. Tell the tunnel about the model {#model}

1. In the *Now* panel, the **model button** shows the model the tunnel thinks is mounted.
   If it is not yours, tap it and choose yours on the [Model](app:model) screen
   (**Change model**). A different model needs a new tare (step 2).
2. Tap the **AoA** button and type the angle of attack the model is set to, for example
   `4`. It is saved with your data.

## 4. Run the fan {#fan}

1. In *Fan control*, tap **Airspeed**.
2. Tap the big number and type the airspeed, for example `10`, or use the slider and the
   ± buttons.
3. Tap **Start**. The pill at the top of the panel shows *Ramping*, then *Settling*.
4. Wait until it says **Steady**: the airspeed has stayed within ±0.2 m/s of the target
   for 3 s.

Details: [Running the fan](help:tunnel/fan-control).

> **Warning:** Keep hands and loose things away from the test section while the fan
> runs. To stop at once, tap the red **STOP** at the top right; in an emergency, press the
> **NOT-AUS** on the drive cabinet.

## 5. Record a run {#run}

1. In *Measurement*, tap **Start run**. A red dot and the run's name appear.
2. Let it run for as long as you want to average, for example 30 s. Watch the *Airspeed*
   and *Forces* plots and the value cards.
3. Tap **End run**. A message says *Run saved*.

To measure more angles, set the next AoA (step 3), wait for **Steady** again and record
another run: one run per angle.

Everything is recorded anyway; the run only marks the time range. Details:
[Runs](help:measuring/runs).

## 6. Stop the fan {#stop}

Tap **Stop fan**. The fan runs down by itself.

## 7. Look at your run {#look}

1. Open [Data](app:data). Your run is at the top of the *Runs* list.
2. Tap **Edit** and give it a name you will understand later, for example
   *NACA 0012 · 10 m/s · AoA 4°*. Tap **Save**.
3. Tap **Open**. The Plot dialog shows the run's airspeed, setpoint, lift and drag.
4. Below the chart, the table shows the **mean** and the spread of each value over what
   you see. Zoom in on the steady part (two fingers, or the mouse wheel) to read the mean
   lift and drag there.

Details: [Plots](help:measuring/plots).

## 8. Take the data home {#export}

1. In the run's row, tap **Export**.
2. Leave the layout on **Every 0.1 s**, and look at the preview.
3. On the touchscreen: plug in a USB stick, tap **Save to USB stick**, wait for *Saved*,
   then **Eject** in the *USB stick* panel before you pull it out. On a laptop or phone:
   tap **Download to this device**.

Details: [Exporting data](help:measuring/data-export) and [USB stick](help:measuring/usb-stick).

## If something does not work {#problems}

| What you see | What to do |
|---|---|
| *Stop the fan and wait for still air first* | The fan still runs, or the air still moves. Wait a little. |
| *No current airspeed reading …* | The pitot node is offline. See the [Nodes](app:nodes) screen. |
| The pill stays on *At fan limit* | The tunnel cannot reach that airspeed. Choose a lower one. |
| A red bar under the header | The fan was stopped, or something needs a look: [Alarms and warnings](help:tunnel/alarms). |
| The forces do not read 0 with the fan off | Tare again (step 2), with nothing touching the model. |
