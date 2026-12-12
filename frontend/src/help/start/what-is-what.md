# What is what

The wind tunnel is run by a small computer, a Raspberry Pi, with a touchscreen beside the
test section. The Pi sets the fan, reads the sensors and records everything. The sensors sit
on small wireless boards called **nodes**. This page names each part, says what it does and
how the parts talk to each other, so the words on the other pages make sense.

## The tunnel computer and the touchscreen {#pi}

The **Raspberry Pi** is the tunnel computer. It runs the control software, which:

* sets the fan, holds the airspeed you choose and stops the fan when something goes wrong;
* turns what the sensors send into airspeed, forces and moments;
* records every value, all the time, on its own disk;
* serves the screens you see as a web page.

The **touchscreen** on the tunnel shows that page and is the main place to run the tunnel.
It has its own keyboard and number pad on the screen: tap a field and they open.

The Pi has a **power button**. A short press asks on every screen whether to shut down or restart; see
[The Pi's power button](help:tunnel/stop-and-safety#power-button).

## Nodes {#nodes}

A **node** is an ESP32 board: a small microcontroller with Wi-Fi. Nodes measure (the pitot
tube's pressure sensor, the force balance's load cells, a temperature sensor) and switch
things (a servo that turns the model, lights, a motor). Every node runs the same firmware;
what it does is set from the Pi on the [Nodes](app:nodes) screen.

Nodes send their **raw readings** (a pressure in Pa, a load cell's counts) over Wi-Fi to
the Pi. The Pi turns them into physical values with its calibrations. That is why zero and
tare are kept on the Pi, not on the node: a node can be swapped or flashed again without
losing them.

In the header, each node has a chip: **green** when it is online, **red** when it is offline
(or in its safe mode), **amber** when it is new and not adopted yet. Tap a chip to open the
Nodes screen. Adding a new board: [Adding a node](help:nodes/adding-a-node).

## The pitot tube and the airspeed {#pitot}

The **pitot tube** (a Prandtl tube) sits in the test section and points into the flow. Two
thin tubes lead from it to a differential pressure sensor (a Sensirion SDP811) on the
**pitot node**. The sensor measures the dynamic pressure Δp, and the Pi calculates the
airspeed from it:

```
v = √(2 · Δp / ρ)
```

ρ is the air density. The Pi calculates it from the ambient pressure and the air
temperature: either typed in, or measured by a sensor such as a BME280 (see
[The air temperature](help:tunnel/zero-and-tare#air-temperature)).

This sensor lets a little air flow through it, so it sees only part of the real pressure
(about 1/18 in this tunnel). Its **calibration** (System → *Calibration* → *Airspeed*)
corrects that. It depends on the tubes: after changing the tubes or the pitot tube, the
calibration must be made again.

> **Note:** Below about 3 m/s the pressure is so small that the airspeed is not reliable.
> Its value card then says *low confidence*.

## The force balance {#balance}

The **force balance** holds the model and measures the forces on it with load cells: metal
beams whose strain is read by an amplifier (HX711) on the **force-balance node**. The Pi
turns the load cells' readings into the forces and moments on the model:

* the **3-component floor balance** measures **lift**, **drag** and the pitching
  **moment**;
* the **6-component platform balance** also measures the **side force**, the **rolling**
  and the **yawing moment**.

Only one balance is in use at a time. Before it is calibrated with known weights, its
values are *nominal* (from the load cells' data sheets, about ±15 %), and the screens say
so. The model's own weight is taken out by the **tare**; see
[Zero and tare](help:tunnel/zero-and-tare).

## The fan and the drive cabinet {#fan}

The fan is driven by a DC motor. Its **drive cabinet** (an INVENT A 1207 SM controller)
switches and regulates the motor's power. It has its own red **NOT-AUS** (emergency stop),
on and off buttons, a current limit, and a switch for where its speed setpoint comes from:

* **manual**: the knob on the cabinet;
* **external**: a voltage on its BNC input. This is the setting for the tunnel computer.

A **fan node** at the cabinet makes that voltage: an ESP32 that gets the fan power from the Pi
over Wi-Fi and turns it into **0 to 10 V**, and a BNC cable carries it into the cabinet. **0 V means
stopped, 10 V full power.** "Fan power 50 %" on the screens means 5 V at the cabinet once the output voltage has been
measured (see [The fan output and the drive](help:calibration/fan-output)); before that it is
about 5 V.

Whenever the control software is not running the fan (it stopped, crashed, the Pi
restarts, or the Wi-Fi is gone), the fan node sets the output to 0 V by itself. The cabinet's NOT-AUS is still the
emergency stop: the software is a convenience, not a safety device. See
[STOP and what stops by itself](help:tunnel/stop-and-safety).

## The tunnel's Wi-Fi {#wifi}

The Pi makes its own Wi-Fi network, the **access point**, usually called `windtunnel`. The
nodes use it, and so can your laptop or phone. There is no internet on it: the tunnel works
without one. The Pi's address on it is always **10.42.0.1**.

The network's name and password are on [System](app:system) → *Tunnel network* (the
password with the admin PIN), or ask the person in charge of the tunnel.

For software updates the Pi gets internet through a second connection: a phone's hotspot
or USB tethering. The header's last chip says whether it has internet.

## Laptops and phones as more screens {#other-screens}

Any laptop or phone on the tunnel's Wi-Fi can open the same page, with full control, as on
the touchscreen:

1. Join the Wi-Fi `windtunnel`.
2. Open `http://windtunnel.local` in the browser. If that does not open (some phones), use
   `http://10.42.0.1`.

[System](app:system) → *Open on other devices* lists every address that works. Every screen
shows the same tunnel at the same time: a change on one shows on all of them, and STOP works
from each.

On a laptop or phone you can also **download** exports directly (see
[Exporting data](help:measuring/data-export)). As long as at least one screen has the page
open, the fan may run; when none has for 60 s, the fan stops (see
[What stops by itself](help:tunnel/stop-and-safety#automatic)).

## The admin PIN {#admin-pin}

Everything you need to run the tunnel works without a PIN: the fan, runs, zero and tare,
the model and its angle, sequences, export, and the display settings. The **admin PIN**
guards what changes the setup:

* adding and configuring nodes;
* new calibrations and the controller tuning;
* channels and formulas;
* software and firmware updates, the network, the time;
* the PIN itself, restart and shut down.

Buttons that need it show a small lock. Tap the **lock** in the header (or such a button)
and enter the PIN. It stays unlocked for 10 minutes, and each change you make starts the
10 minutes again. Tap the open lock to lock it at once. The PIN has 4 digits unless it was
changed; ask the person in charge of the tunnel for it.

## Demo mode {#demo}

The same software also runs on a normal computer as a **demo**: the fan, the tunnel and
the nodes are simulated, so you can learn the screens without the tunnel. A demo always
shows the chip **Simulated data** in the header. In a demo:

* the airspeed and the forces come from a model of the tunnel, not from sensors;
* a USB stick can be simulated (Data → *USB stick* → **Simulate inserting a stick**);
* the admin PIN is shown in the PIN dialog while it is still the demo's `1234`.

Data recorded in a demo is marked as simulated and stays in the demo.
