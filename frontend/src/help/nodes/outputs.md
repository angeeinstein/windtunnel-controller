# Outputs on a node

Nodes do not only measure: they also switch and move things. A node's **outputs** are a
digital output (a switch), a PWM output (a dimmable level), RGB LEDs (a light), a servo (an
angle) and a servo signal used for a motor's ESC (a throttle). Each one gets a control on the
node's card, and on the Tunnel screen if you want. Setting an output needs no PIN, like the
fan; setting one up in *Configure* does.

## The controls {#controls}

Each output is listed at the top of its node's card on the [Nodes](app:nodes) screen, by its
component's name, with its control:

| Output (driver) | Control | Range |
|---|---|---|
| Digital output (`gpio_out`) | A switch: tap it for *On* or *Off*. | on or off |
| PWM output (`pwm_out`) | A slider, with the value in %. | 0–100 % |
| RGB LEDs (`rgb_led`) | A colour swatch and a brightness slider. | 0–100 %, any colour |
| Servo (`servo_pwm`) | A button with the angle: tap it and type the angle. | *min deg* … *max deg* |
| Motor (a servo used as ESC) | A slider, a button to type the throttle, and **Stop**. | 0 % … its highest throttle |
| The output that drives the fan (*drives the fan*) | No control: only the value it drives. The fan is run from the Tunnel screen. See [The fan output and the drive](help:calibration/fan-output#fan-node). | 0–100 % |
| 0–10 V converter (`gp8403`) | A slider, with the value in % of its range (100 % = 10 V). | 0–100 % |

Beside a servo's angle, *now …* shows the angle the node reports it is sending (it lags while
the servo turns at its rate limit); a motor shows it when it differs from what was set.
*node offline* means the node cannot be reached: the controls are off.

The Pi keeps every value you set and sends it to the node again twice a second, and again
after the node reconnects or restarts (except motors, see [What stops a motor](#motor-stops)).
A value outside the output's limits is refused with its range, for example *aoa on AoA servo
goes from -15° to 25°.*

## A light (RGB LEDs) {#light}

The swatch shows the light's colour; the slider beside it sets the brightness.

1. Tap the swatch. A dialog opens with a colour wheel: the colour around it, the saturation
   from white in the middle to full colour at the edge.
2. Tap or drag on the wheel, or tap one of the favourite colours below it (white, warm white,
   red, orange, yellow, green, cyan, blue, purple, pink).
3. The switch and the slider at the bottom turn the light on and off and set its brightness.
   Switching on goes back to the last brightness.

## The servo that moves the model {#aoa}

A servo moves the model's angle of attack only when it is chosen for that: a servo may move
something else.

1. Open the [Tunnel](app:tunnel) screen. In the **Now** panel, find **AoA moved by**.
2. Choose *Servo … on …* (admin PIN). *Set by hand* goes back to typing the angle only.
3. From now on, setting the AoA (tap **AoA** in the same panel) moves that servo first. An
   angle it cannot reach is refused and not stored.

The AoA that was set is what the coefficients use. To see the angle the model really has, add
an angle sensor ([AS5600](help:nodes/drivers#as5600)) and choose it as *Model angle,
measured* on the Channels screen: it then shows beside the AoA, in amber when they differ by
more than 1°.

> **Note:** After a node starts, its servo gets no pulses until the first command, and that
> first command moves it at once, at full speed. Later moves follow its *max rate deg s*.

## A motor through its ESC {#motor}

A propeller or a model's motor is driven by a motor controller (ESC), which reads the same
signal as a servo. So a servo output can be used **as a motor**: it is set as throttle,
0–100 %, and the node sends it as the servo's angle on its range. 0 % is *min deg*
(*min us*), 100 % is *max deg* (*max us*).

### Set it up {#motor-setup}

1. Wire the ESC's signal wire to a free pin and its ground to the node's GND. The ESC gets its
   power from its own battery or supply.
2. Nodes → the node → **Configure** (admin PIN). Add a **Servo (50 Hz PWM)** component, or
   use an existing one, and choose its **SIGNAL pin**.
3. Set **min us** to 1000 and **max us** to 2000: most ESCs expect that range (check yours).
4. Tick **Use as motor (ESC)**. The dialog shows how the throttle maps: *0 % = −45° (1000 µs)
   … 100 % = 45° (2000 µs)*.
5. Set **Highest throttle**, 1–100 %: the screens and sequences cannot set more.
6. Under **If no command arrives**, *After* is at most 1 s, and *The motor goes to 0 %
   throttle (it stops)*: this is fixed for a motor. Its *max rate deg s* is fixed at 0 (no
   limit), so it stops at once; the ESC ramps up by itself, and sequences can ramp.
7. Tap **Send to node**.

![A servo component used as a motor: its pin, pulse range, Use as motor (ESC), the highest throttle and the fixed failsafe](img/nodes-servo-motor.webp "A servo output set up as a motor")

A servo chosen to move the AoA cannot be a motor, and a motor cannot move the AoA. Switching
an output between servo and motor puts it to its lowest end first.

### Run it {#motor-run}

On the node's card (and on the Tunnel screen, if chosen) the motor shows *Motor (ESC)*:

* drag the slider, or tap the number and type the throttle;
* **Stop** sets it to 0 % at once.

The motor runs above 0 % only while it is safe. Otherwise the card says *Can't run:* and why:

| *Can't run:* … | What to do |
|---|---|
| *Set the motor's failsafe to 0 % first …* | Configure: *Use as motor* sets this; send the configuration. |
| *Set the motor's rate limit to 0 first …* | Configure: *Use as motor* sets this; send the configuration. |
| *The node is offline.* | Bring the node back. |
| *The node does not run its stored setup yet …* | Wait a moment after sending a configuration. |
| *The node did not take its setup (…)* | Fix the configuration in Configure and send it again. |

It is also refused while still air is measured (zeroing the airspeed, taring, zeroing a scaled
sensor): *… is in progress: the motor can run when it is done*. A motor that a running
sequence has set cannot be raised by hand; setting it to 0 % ends the sequence.

### What stops a motor {#motor-stops}

A motor stops (0 %) on its own:

* on **STOP**, on every alarm that stops the fan, and at every end of a sequence;
* when no screen has had the page open for 60 s, also with the fan off;
* on the node itself, within the failsafe's wait (at most 1 s), when commands from the Pi stop
  arriving or the Wi-Fi drops;
* when its node connects again (after a dropped link or a restart), and when the Pi's
  software starts: it is set to 0 % before anything else and **never starts again by
  itself**;
* when a new configuration is sent to its node.

After any of these, it stays at 0 % until someone sets it again. See also
[STOP and what stops by itself](help:tunnel/stop-and-safety#motors).

### Test it without a propeller first {#motor-test}

> **Warning:** A spinning propeller can cut and throw parts. Test a new motor setup with the
> propeller **off**, and keep hands away when it is on.

1. Without the propeller, set a low throttle, such as 5 %. The motor should turn slowly.
2. Tap **Stop**: it stops at once.
3. Set 5 % again and press **STOP** in the header: it stops.
4. Set 5 % again and tap **Restart** on the node's card: the motor stops within 1 s, and stays
   at 0 % when the node is back.
5. Only then fit the propeller.

## On the Tunnel screen {#tunnel-screen}

In **Configure**, tick **Show on the Tunnel screen** under an output: its control then also
appears beside the value cards on the Tunnel screen, as a switch, a slider, the light, the
angle or the motor's throttle. The choice is kept on the Pi, not on the node.

## When the connection drops: the failsafe {#failsafe}

If the node hears nothing from the Pi for a while (1 s by default), each output does what its
failsafe says: keeps its last value, goes to a set value, or switches off. A motor always goes
to 0 %. You set it per output in
[Configure → If no command arrives](help:nodes/configuring#failsafe). The card then shows the
component *in failsafe: no command arrived in time*. The next command brings it back.

## If something goes wrong {#troubleshooting}

| What you see | What to do |
|---|---|
| A control is grey, *node offline* | The node is not connected: see [Adding a node](help:nodes/adding-a-node#troubleshooting). |
| *… goes from … to …* | The value is outside the output's limits (for a servo *min deg* and *max deg*, set in Configure). |
| The servo jitters, or the node restarts when it moves | The servo needs its own supply, with its ground joined to the node's. |
| *now …* stays behind the value set | The servo turns at its rate limit (*max rate deg s*). |
| Red shows as green on the LEDs | Change *order* in Configure (WS2812: grb). |
| A PWM-dimmed LED strip flickers | Raise *freq hz* to 1000 or more. |
| The motor shows *Can't run:* | See [Run it](#motor-run). |
| The motor does not start at a low throttle | Check *min us* and *max us* against the ESC's manual; some ESCs start only above a few percent. |
