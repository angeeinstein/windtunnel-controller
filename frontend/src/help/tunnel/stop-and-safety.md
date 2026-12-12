# STOP and what stops by itself

The red **STOP** button stops the fan from every screen, at any time. The control software
also stops the fan by itself when something goes wrong: the airspeed signal is lost, no air
moves, no screen is connected any more, or the software itself fails. This page lists what
stops, when, and what stays as it is.

> **Warning:** The software is a convenience, not a safety device. The emergency stop is
> the red **NOT-AUS** button on the drive cabinet: it cuts the power to the drive. Use it
> whenever people or the tunnel are in danger.

## STOP {#stop}

![STOP is always at the top right, also above dialogs](img/tunnel-header.webp "The header with STOP")

STOP is at the top right of every screen. On a phone the header stays at the top while
the page scrolls, and STOP stays usable while a dialog is open: one tap is enough.

What STOP does, at once:

* The fan setpoint goes to **0 %**, which is **0 V** at the drive's setpoint input. The fan
  runs down by itself; the cabinet decides how fast.
* Airspeed control and fan power mode end: the fan is *stopped* until someone starts it
  again on the [Tunnel](app:tunnel) screen.
* A running **sequence** ends as *stopped*. Its `at end` lines still run, except those for
  the airspeed, the fan and the motors (motors are set to 0 %).
* The **controller tuning**, if it runs, ends.
* Every **motor** driven through an ESC is set to **0 %**.

What STOP does not change: other outputs on the nodes (lights, switches, a servo's angle)
keep their values, and recording goes on, so you can look at what happened on the
[Data](app:data) screen.

A message at the bottom confirms *Stopped: fan setpoint 0 V; motors, if any, at 0 %*. If
the network is down, it says *STOP over the network failed*: then use the cabinet's
controls.

**Stop fan** on the Tunnel screen does the same as STOP.

## What stops by itself {#automatic}

When the software stops the fan by itself, a red bar under the header says why. It stays
until you tap **Dismiss**, start the fan again, or its cause is gone.

| What happens | When | What the software does |
|---|---|---|
| **Airspeed signal lost** | In airspeed mode, no fresh value from the pitot node (Wi-Fi gap, node off) | The fan holds its power for up to **5 s**. If the signal is back in time, control goes on. If not, the fan stops and stays stopped. |
| **Airspeed reads negative** | In airspeed mode, clearly below 0 for 1 s | The fan ramps down and stops: the pitot tubes are probably swapped. Airspeed mode cannot start while it reads negative. |
| **No airflow** | The fan above 40 % for 10 s, but the airspeed stays near 0 | Airspeed mode: the fan stops. Fan power mode: a warning only. Check that the cabinet is on *external setpoint* and the tubes are connected. |
| **Too fast** | More than 3 m/s above the maximum airspeed for 3 s | The fan stops. |
| **No screen connected** | For **60 s** no screen has the page open (the touchscreen's browser crashed, a laptop was closed, the Wi-Fi was lost) | The fan stops, and any motor goes to 0 %. A page in a background tab still counts as connected. |
| **Fan output lost** | The fan node goes offline (Wi-Fi gone, node off), stops running its setup, or sets its output to 0 by itself | The fan stops and stays stopped (see [The fan output's safe state](#safe-state)). |

Two checks only warn and never stop the fan: an airspeed much lower than the measured fan
curve gives at this power (a leaking or kinked pitot tube), and an air temperature sensor
without a usable value (the typed-in temperature is used instead).

In **fan power mode** the airspeed is not needed: a lost airspeed signal neither stops the
fan nor raises an alarm there.

A **sequence** ends as *failed* when the fan stops by itself, with the reason as its
message. Every end of a sequence also sets every motor to 0 %.

## Motors {#motors}

A motor (a propeller or a model's motor, through an ESC on a node) stops in more cases than
the fan:

* on STOP, on every alarm that stops the fan, and at every end of a sequence;
* when no screen has been connected for 60 s, also while the fan is off;
* on the node itself, within **1 s**, when the node loses the Pi (Wi-Fi gone, Pi off);
* after a restart of the Pi or the node: it is set to 0 % and never starts again by itself.

## The fan output's safe state {#safe-state}

The fan's setpoint is a voltage from the fan node at the drive cabinet (0 V = stopped, 10 V =
full; see [The fan output and the drive](help:calibration/fan-output#fan-node)). It falls to
**0 V** whenever the control software is not running it:

* the fan node sets its output to 0 V by itself when no command arrives for half a second:
  the Wi-Fi is gone, the Pi is off, or the software stopped, crashed or hangs;
* the software then stops the fan with an alarm, and it never starts again by itself, also
  not when the node is back;
* after a restart of the software or of the node, the output starts at 0 V;
* after a stop, the fan node must report its output at 0 % within 2 s, or an alarm says so.

One case is left: if the fan node itself hangs without restarting, its output can stay until
its watchdog restarts it (up to 10 s), although the Pi has stopped the fan on its side. This
is what the cabinet's **NOT-AUS** is for.

To check it on the tunnel (part of the first install): with the BNC cable unplugged from
the drive and a multimeter on the output, set some fan power, then run
`sudo systemctl kill -s KILL windtunnel` on the Pi. The voltage must drop to 0 V within a
second, and the software starts again by itself with the fan stopped. Then do the same and
switch off the Pi's Wi-Fi, or the fan node's supply.

## The Pi's power button {#power-button}

![The question a short press of the power button asks on every screen](img/power-button-question.webp "After a short press of the power button")

* **Pi off:** a press starts it.
* **Pi on:** a short press asks on every screen *Shut down or restart the wind tunnel
  computer?* A second press, or **Shut down**, switches it off; **Restart** starts it again;
  **Cancel** or 30 s without an answer keeps it running. If the fan runs, it is stopped first. If no screen has the page open, or the
  control software does not answer, a short press shuts down at once.
* While an update runs, it neither shuts down nor restarts, and says why. Press again when it is done.
* **Holding the button down** cuts the power without shutting down. Use it only when the Pi
  no longer responds, and stop the drive at the cabinet first.

Switch the power off at the wall only once the screen has gone dark.
