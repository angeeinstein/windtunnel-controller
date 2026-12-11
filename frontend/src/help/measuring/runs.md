# Runs

The tunnel computer **records every value all the time**, whether you measure or not:
the airspeed, the fan, the forces, every sensor. A **run** is a name for a stretch of that
recording, with a start, an end and notes, such as *NACA 0012, AoA 4°, 15 m/s*. Runs make
a measurement easy to find, plot and export later. Starting or ending a run changes
nothing about what is recorded.

## Start and end a run {#start}

1. On the [Tunnel](app:tunnel) screen, in *Measurement*, tap **Start run**.
2. The panel now shows a red dot, the run's name, its start time and how long it has run.
   The header's recording chip says *Run: …*, on every screen.
3. Measure: set the airspeed, wait until it is steady, change the angle, …
4. Tap **End run**. A message says *Run saved*.

A new run is named after the time and the angle of attack, for example
*Run 14:05 · AoA 4.0°*. Rename it afterwards on the Data screen (see
[Name, notes and keep](#edit)).

Good to know:

* Only one run is open at a time. Starting a new one ends the open one.
* A run started on the Tunnel screen stores the **model and the constants** at its start: the
  model, the angle of attack, the reference values, the typed-in pressure and temperature.
  The Data screen shows its AoA and model. A run made afterwards from a selection stores
  them as they are when you save it: if the angle or model changed since, note the right one
  in its notes.
* The fan does not end a run: stop the fan, change the angle, start it again, all in one
  run if you like. Or one run per angle: then each run is one point of a polar.
* **Sequences** start a run of their own, named *Sequence · …*, which ends with the
  sequence. The Tunnel screen then says *Ends with the sequence* instead of **End run**.
  The controller tuning also starts a run of its own (*Controller tuning …*), which ends with
  the tuning.
* If the Pi was switched off with a run open and stays off for more than 10 minutes, the
  run ends where the recording stopped.

## Find a run {#find}

Open [Data](app:data). The **Runs** list shows every run, newest first, with:

* its **name**, and below it the notes (or the model, without notes); *recording* while it
  is open;
* the **time** it started and ended, its **length**, and the **AoA** at its start;
* **Open**: the run's airspeed, setpoint, lift and drag in a [plot](help:measuring/plots);
* **Edit**: [name, notes and keep](#edit);
* **Export**: a CSV file of the run (see [Exporting data](help:measuring/data-export)).

![The Data screen: the recorded history with the runs shaded, the list of runs, the USB stick and the storage](img/data-screen.webp "The Data screen")

*Recorded history* at the top draws the airspeed over time, with every run as a shaded
band. Choose what it shows with **All**, **7 days**, **Today**, **1 hour**, **10 min**, or
**Show a run…**. The mouse wheel zooms around the pointer; Shift + wheel moves along the
time. **Zoom out** widens the view three times.

## Make a run afterwards {#afterwards}

Forgot to start a run? Everything was recorded anyway:

1. On the [Data](app:data) screen, find the time in *Recorded history* (for example
   **1 hour**).
2. Drag across the history, from where the measurement started to where it ended. The
   selected range is marked, and its times and length are shown below.
3. Tap **Zoom to selection** if you want to see it closer, and drag again more precisely.
4. Tap **Save as run**, type a name and notes, and tap **Save run**.

With a selection you can also **Open in plot** or **Export selection** without making a
run. **Clear** removes the selection; a single tap on the history does the same.

## Name, notes and keep {#edit}

On the Data screen, tap **Edit** in the run's row (a range saved with **Save as run** asks
for the same name and notes):

* **Name**: up to 120 characters. Use something you will understand in a month:
  *NACA 0012 · 15 m/s · AoA −4…12°*.
* **Notes**: up to 4000 characters: the setup, what you noticed, what went wrong.
* **Keep this run when old data is deleted to free space**: see
  [When the disk fills up](#retention).

Tap **Save**. **Delete run** removes only the name and the range: the recorded data stays,
and you can make a run of it again.

## What is recorded, and how finely {#recording}

* **Always:** every channel, at the rate its sensor delivers (the pitot sensor and the
  load cells many times a second, the tunnel's own values 10 times a second).
* **While the tunnel is idle:** when for **10 minutes** the fan has been stopped, no run
  was open and no sequence ran, the Pi stores only **one mean per second** for each
  channel. This keeps long idle times small. The *Storage* panel says *Idle* while it does.
* **Back to full rate** at once when the fan starts or a run starts (a sequence starts
  its own run).

So start the fan or a run before the moment you want at full detail. A range recorded
while idle still has its values, one per second.

## When the disk fills up {#retention}

Nothing is deleted while there is room. Only when less than **10 %** of the disk is free
does the Pi delete the oldest day of samples, and again until there is room. Runs marked
**Keep** are skipped: their data stays.

The *Storage* panel on the Data screen shows how full the disk is and about how much an
hour of recording takes. *Lost* appears there if samples could not be written.

> **Tip:** Export what matters to you to a USB stick or your laptop. The Pi is a
> recorder, not an archive.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *No runs yet* | Start one on the Tunnel screen, or select a range on the Data screen and save it as a run. |
| A run is far too long (it ran over lunch) | Edit is for the name and notes only. Select the part you want in *Recorded history*, save it as a new run, and delete the long one: the data stays. |
| No **End run** button | The run belongs to a running sequence and ends with it. |
