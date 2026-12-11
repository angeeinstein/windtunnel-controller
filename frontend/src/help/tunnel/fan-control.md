# Running the fan

The fan is run from the [Tunnel](app:tunnel) screen, in the *Fan control* panel. You choose
how: **Airspeed**, where the tunnel computer holds the airspeed you set by adjusting the fan
by itself, or **Fan power**, where the fan runs at a fixed power you set and the airspeed is
whatever results. This page explains both, what *steady* means, the limits, and the other
panels on the Tunnel screen: *Now* with the model and its angle, and the cards of outputs
on the nodes.

![The Tunnel screen with the fan holding 10 m/s: Fan control on the left, the live plots on the right](img/tunnel-running.webp "The Tunnel screen in airspeed mode, steady at 10 m/s")

## Before you start {#before}

* The drive cabinet is switched on and its setpoint switch is on **external**. Otherwise
  the fan does not react, and once the fan power is above 40 % for 10 s the software
  reports *no airflow* (see [Alarms and warnings](help:tunnel/alarms)).
* The pitot node is online (green chip in the header): airspeed mode needs its reading.
* The airspeed was zeroed with the fan off (see [Zero and tare](help:tunnel/zero-and-tare)).
* Nothing loose is in the test section, and the model is fixed.

## Hold an airspeed {#airspeed}

1. In *Fan control*, tap **Airspeed**.
2. Set the **Target airspeed** (see [Set the value](#set-value)), for example 10 m/s.
3. Tap **Start**. A message confirms *Airspeed control started*.
4. The setpoint now climbs from the airspeed measured at the start to your target, at the
   **ramp** rate written below the buttons (2 m/s per second unless it was changed). The
   fan follows.
5. The pill at the top right of the panel shows how far it is: *Ramping*, then
   *Settling*, then **Steady** once the airspeed stays close to the target (see
   [Steady](#steady)).

You can change the target while the fan runs: the setpoint ramps to the new value, and
the pill goes through *Ramping* and *Settling* again.

You can start again right after a STOP, while the air is still moving: the setpoint starts
from the airspeed measured then, and the fan picks up from there (about 10 s back to the
target).

> **Tip:** Use airspeed mode for measurements. It keeps the airspeed the same when the air
> warms up or the model changes, and it knows when the flow is steady.

## Run at a fixed fan power {#fan-power}

1. Tap **Fan power**. The value is now in % (0 to 100).
2. Set the power, for example 30 %.
3. Tap **Start**. The pill shows *Manual power*.

The fan power goes straight to the cabinet's input (30 % ≈ 3 V), without the airspeed
controller. It rises by at most 20 % per second; going down is at once (the cabinet slows
the fan by itself). This mode works without the pitot node, so use it to try out the fan,
or when the airspeed reading is not trusted.

## Set the value {#set-value}

There are three ways, the same in both modes:

| Control | What it does |
|---|---|
| **Slider** | Drag for a rough value. While the fan runs, the fan follows as you drag. |
| **± buttons** | Fine steps. Airspeed: −1, −0.1, +0.1, +1 m/s (in km/h: ±0.5 and ±5). Fan power: −5, −1, +1, +5 %. |
| **The big number** | Tap it (or the pencil) to type an exact value on the number pad. |

The value is kept: the next Start uses the last target you set, also after a restart.
The value cannot go above the [maximum airspeed](#limits) or 100 %.

## Switch while the fan runs {#switch}

You can switch between **Airspeed** and **Fan power** while the fan runs, without a jump:

* to **Fan power**: the power stays where the controller had it;
* to **Airspeed**: the target becomes the airspeed measured now (to 0.1 m/s).

With the fan stopped, the two buttons only choose the mode for the next Start. Each screen
remembers its own choice.

## Stop the fan {#stop}

Tap **Stop fan** (or the red **STOP** at the top right, which works on every screen). The
setpoint goes to 0 at once and the fan runs down by itself. See
[STOP and what stops by itself](help:tunnel/stop-and-safety).

## What "steady" means {#steady}

The airspeed is **steady** when:

1. the setpoint has reached the target (it no longer ramps), and
2. the measured airspeed has stayed within the **tolerance** of the target (±0.2 m/s
   unless it was changed) for **3 s** without a break.

*Now* → *Steady* then shows how long it has been steady and the tolerance, for example
*12 s within ±0.2 m/s*. One reading outside the tolerance starts the count again, and the
pill shows *Settling*.

Start a measurement only when it says **Steady**. Sequences wait for the same thing
(`wait until steady`).

| Pill | Meaning |
|---|---|
| *Stopped* | The fan is off. |
| *Manual power* | Fan power mode. |
| *Ramping* | The setpoint is still on its way to the target. |
| *Settling* | The setpoint is there, the airspeed not yet (or not for 3 s). |
| **Steady** | The airspeed has been within the tolerance for 3 s or more. |
| *At fan limit* | The fan is near full power for over 2 s, but the airspeed is still more than 0.3 m/s below the target: the tunnel cannot go faster. Choose a lower target. |
| *Airspeed signal lost* | No fresh airspeed reading. The fan holds its power for up to 5 s, then stops. |

## The *Now* panel {#now}

* **Airspeed**: the airspeed measured now.
* **Error**: target minus airspeed, in airspeed mode. Positive means too slow.
* **Fan**: the fan power the tunnel computer sends, in %.
* **Steady**: see [above](#steady).
* **Model** and **AoA**: see [The model and its angle](#model).

## The model and its angle {#model}

The *Now* panel shows the model in the tunnel and its angle of attack (AoA):

* The **model button** (its name) opens the [Model](app:model) screen, where you choose the
  model or enter its dimensions.
* The **AoA button** opens the number pad. Type the angle the model is at, in degrees.
  The angle is stored with the data and used for the coefficients (CL, CD); it does not
  measure anything.
* **AoA moved by** says what sets the angle. *Set by hand*: you turn the model yourself and
  type the angle in. If a servo on a node turns the model, choose it here (admin PIN):
  then the AoA button moves the servo to the angle you type, and refuses an angle the servo
  cannot reach.
* If a sensor measures the model's angle, *measured …°* is shown beside the AoA. It turns
  amber when it differs from the AoA by more than 1°: the model is not where you think.

> **Note:** A new model weighs differently: tare the balance after changing it (the Model
> screen reminds you). See [Zero and tare](help:tunnel/zero-and-tare#when).

## Outputs of the nodes {#outputs}

Outputs on the nodes (a light, a switch, a dimmer, a servo, a motor through its ESC) can
get a card on the Tunnel screen, after the value cards. It has the same control as on its
node's card on the [Nodes](app:nodes) screen: a switch, a slider in %, or an angle on the
number pad. Which outputs get a card is chosen on the Nodes screen (the node's
*Configure*, *Show on the Tunnel screen*, admin PIN).

Outputs need no PIN, like the fan. **STOP** stops the fan and sets every **motor** to 0 %;
lights, switches and a servo's angle stay as they are.

## Limits {#limits}

* **Maximum airspeed**: the slider ends there (30 m/s unless it was changed, under System →
  *Calibration* → *Airspeed controller*). If the airspeed is more than 3 m/s above it for
  3 s, the fan stops.
* **What the tunnel can reach**: so far the tunnel has not gone faster than about 20 m/s:
  above about 85 % fan power the airspeed stopped rising. The cause (the 0–10 V module or
  the cabinet's current limit) is still to be checked. A target above that ends in *At fan
  limit*.
* **Fan power** is 0 to 100 %.

## While a sequence runs {#sequence}

A running sequence sets the airspeed itself. The panel then shows the sequence, what it
does now and how long it has left, with **Pause** and **Stop sequence**. The mode buttons,
the slider, the ± buttons and the number are locked until the sequence ends or you stop it.
**Stop fan** and **STOP** still work, and end the sequence.

## If something does not work {#problems}

| What you see | What to do |
|---|---|
| *No current airspeed reading. Check that the Pitot node is online.* | The pitot node is offline. Look at its chip in the header and at the [Nodes](app:nodes) screen. Fan power mode still works. |
| *The airspeed reads negative: the pitot tubes are probably swapped.* | Swap the two tubes at the sensor, or use fan power mode. |
| *Zeroing the airspeed: the fan can start when it is done.* | A zero or a tare is measuring still air (2 s). Start again when it is done. |
| *The fan output is not ready …* | The Pi's fan output was not found. After the first install, restart the Pi once; otherwise ask the person in charge. |
| **Start** and the controls are grey | The connection to the tunnel computer is lost (a bar under the header says so), or a sequence runs. |
| The pill stays on *Settling* | The airspeed moves by more than the tolerance by itself: is something loose in the test section? A higher tolerance can be set under System → *Calibration* (admin PIN). |
| *At fan limit* | The target is more than the tunnel can reach. Lower it. |
| The fan does not turn; a *no airflow* message | The cabinet is off, or not on *external* setpoint. |
