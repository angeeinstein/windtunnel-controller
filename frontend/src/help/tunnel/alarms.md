# Alarms and warnings

When the tunnel computer stops the fan by itself, or sees something that does not look
right, a **red bar** appears under the header on every screen, with the reason in plain
words. This page lists every message, what caused it and what to do. Some of them stop the
fan (*alarms*); others only tell you (*warnings*) and the fan keeps running.

## The red bar {#bar}

* It appears on every screen that has the page open, also on laptops and phones.
* **Dismiss** hides it on this screen only. A new alarm shows again.
* It also goes away when you start the fan again, or, for a warning, when its cause is
  gone (the signal is back, the sensor reports again).
* While the connection to the tunnel computer is lost, that message takes the bar's place
  (see [Connection lost](#connection)).

An alarm that stops the fan also ends a running sequence (as *failed*, with the message as
the reason) and sets every motor on the nodes to 0 %. The fan stays stopped until someone
starts it again. Recording goes on, so you can see on the [Data](app:data) screen what
happened before.

## Alarms that stop the fan {#stopping}

### Airspeed signal lost {#airspeed-lost}

> *Airspeed signal lost: the fan holds its power for up to 5 s. Check the Pitot node.*

In airspeed mode the controller got no fresh airspeed reading: a gap in the Wi-Fi, or the
pitot node is off. The fan keeps its power for up to **5 s**. If the reading is back in
time, the bar goes away and control goes on. If not:

> *The airspeed signal stayed away for 5 s: the fan was stopped. Check the Pitot node.*

**What to do:** look at the pitot node's chip in the header and at the [Nodes](app:nodes)
screen. Is the node powered, is it in Wi-Fi range? Once it is online again, start the fan.
In fan power mode a lost airspeed signal neither stops the fan nor shows this.

### Airspeed reads negative {#airspeed-reversed}

> *The airspeed reads negative while the fan runs: the pitot tubes are probably swapped.
> The fan was stopped. Check the tubing, or use fan power mode.*

In airspeed mode the airspeed read below −3 m/s for 1 s. The fan was ramped down and
stopped: with a negative reading the controller would push the fan ever higher.

**What to do:** the two tubes from the pitot tube to the sensor are most likely swapped.
Swap them back, zero the airspeed (fan off), then start again. Airspeed mode refuses to
start while it reads negative.

### No airflow {#no-airflow}

> *The fan output was above 40 % for 10 s but the airspeed stayed near 0: the fan was
> stopped. Check that the drive cabinet is on external setpoint and that the pitot tubes
> are connected.*

The fan power was above **40 %** for **10 s**, but the airspeed stayed below 1 m/s. Either
the fan did not turn, or the pitot tube does not feel the air.

**What to do:** check at the drive cabinet that it is switched on and its setpoint switch
is on **external**; check that both tubes are connected to the pitot tube and the sensor.
In fan power mode the same thing is only a [warning](#no-airflow-warning).

### Too fast {#overspeed}

> *The airspeed was above 33 m/s (the maximum is 30 m/s): the fan was stopped.*

The airspeed was more than **3 m/s above the maximum airspeed** for **3 s** (the numbers
in the message follow the maximum that is set).

**What to do:** in fan power mode, choose less power. In airspeed mode this should not
happen: if it does, the airspeed reading may be wrong (check the calibration), and the
person in charge should look at the controller's settings.

### No screen connected {#operator-lost}

> *No screen connected: the fan was stopped.*

For **60 s** no screen had the page open: the touchscreen's browser crashed, the only
laptop was closed or lost the Wi-Fi. The fan stops, so it never runs with nobody able to
stop it. With the fan off, the same happens to a motor running on a node:

> *No screen connected: the motors were stopped.*

**What to do:** open the page again and start the fan. A page in a background tab still
counts as connected. If you run the tunnel from a laptop, keep it open and awake.

### Fan output failed {#fan-output}

> *The fan output could not be written: the fan was stopped. See the log.*

The Pi could not set its fan output (the 0–10 V signal). The fan was stopped.

**What to do:** ask the person in charge: the backend log says why. After the first
install, the Pi needs one restart before the output works.

### Controller error {#controller-error}

> *The controller stopped the fan after an internal error: … See the log.*

Something went wrong inside the Pi's airspeed controller (a fault in its program, not in the
tunnel). It stopped the fan.

**What to do:** you can start again. If it comes back, ask the person in charge and give them
the time: the backend log at that time says what went wrong.

## Warnings: the fan keeps running {#warnings}

### No airflow in fan power mode {#no-airflow-warning}

> *The fan output is above 40 % but the airspeed stays near 0. Check that the drive cabinet
> is on external setpoint and that the pitot tubes are connected.*

As [No airflow](#no-airflow), but in fan power mode, where the airspeed is not needed: the
fan keeps running. The warning goes when the airspeed rises or the power drops below 40 %.

### Airspeed lower than the fan gives {#airspeed-low}

> *At 60 % fan power the measured fan curve gives about 15.0 m/s, but the airspeed reads
> 7.2 m/s. Check the pitot tubes for a leak or a kink.*

Once the controller tuning has measured the tunnel's fan curve, the Pi knows roughly what
airspeed each fan power gives. If the airspeed stays below 60 % of that for 20 s while it
is not changing, the pitot reading is probably too low: a leaking, kinked or loose tube.
The controller would then push the fan too high.

**What to do:** stop the fan, check the tubes between the pitot tube and the sensor, zero
the airspeed. The warning goes once the airspeed is clearly back near what the fan gives.

### Air temperature typed in {#air-temp}

> *The air temperature sensor gives no fresh, plausible value: the air density uses the
> typed-in 20 °C until it is back. Check the sensor.*

A temperature sensor is chosen for the air density, but it sends nothing or a value
outside −30 to 70 °C. The Pi uses the typed-in temperature meanwhile; the airspeed may
step a little when it switches.

**What to do:** check the sensor's node on the [Nodes](app:nodes) screen. Keep the
typed-in temperature about right (see
[The air temperature](help:tunnel/zero-and-tare#air-temperature)). The warning goes when
the sensor reports again.

## Connection lost {#connection}

> *Connection to the tunnel computer lost. The values shown are the last ones received.
> Reconnecting…*

This screen lost its connection to the Pi (Wi-Fi, or the Pi restarts). Everything shown
is old, and the fan controls are grey. The page reconnects by itself. The fan is **not**
stopped by this alone: it stops only when no screen at all has been connected for 60 s.

*Connecting to the tunnel computer…* is shown while the page starts.

**What to do:** wait a few seconds. If it lasts, check the Wi-Fi of this device, or use
the touchscreen. To stop the fan at once without a connection, use the drive cabinet:
its NOT-AUS, or its off button.

## Other signs on the screens {#other-signs}

| What you see | What it means |
|---|---|
| A node's chip in the header is red, *offline* | The node does not reach the Pi. Its values show *node offline* and *—*. |
| *Recording error* in the header | Samples are not being stored (for example the disk is full). Hold the mouse over it, or ask the person in charge. |
| *low confidence* on the airspeed card | Below 3 m/s the airspeed is not reliable. |
| *needs flow* on a card | A value that needs airflow (a coefficient) has none to work with. |
| *nominal* on a force card | The balance is not calibrated with weights yet: about ±15 %. |
| *rough* on the moment card | The moment has not been checked on the tunnel yet. |
| The *Now* panel's *measured* angle is amber | The model's angle sensor differs by more than 1° from the AoA typed in. |
| *STOP over the network failed* | The STOP did not reach the Pi. Stop the fan at the drive cabinet. |

See also [STOP and what stops by itself](help:tunnel/stop-and-safety).
