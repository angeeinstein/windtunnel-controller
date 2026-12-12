# Configuring a node

Every node runs the same firmware. What a node does (which sensors it reads, which outputs it
drives, on which pins) is its **configuration**, kept on the Pi and sent to the node over
Wi-Fi. You change it in the node's setup dialog, **Configure**, on the Nodes screen. It needs
the admin PIN. To bring a new board in first, see [Adding a node](help:nodes/adding-a-node).

## What a node's card shows {#card}

Each node has a card on the [Nodes](app:nodes) screen:

* **The title row**: its name, its device id (`wt-…`), *online* or *offline*, and the pills
  *new: not adopted*, *safe mode* or *simulated* when they apply. The buttons **Identify**
  (blinks its LED for 10 s), **Configure** and **Restart**.
* **On the left**: the template it was adopted with, the chip (ESP32, ESP32-S3 …), the
  firmware (see [Node firmware updates](help:nodes/firmware-updates)), its address on the
  network, the Wi-Fi signal, how long it has been running, the data rate (with *samples lost*
  if any went missing) and whether its clock is synced to the Pi.
* **The outputs** with their controls (a switch, a slider, a light, an angle, a motor): see
  [Outputs on a node](help:nodes/outputs).
* **The components table**: each component (one sensor or output), its driver, its pins, its
  settings and its channels with their units. A component with a problem shows it in amber
  under its name, for example *in failsafe: no command arrived in time* or the sensor's own
  error (*no ADS1115 answers at 0x48 (is it plugged in?)*), and remarks the node made when it
  took the configuration (it runs it all the same). Remarks about its pins are in amber under
  its settings (*GPIO 5: strapping pin*, *GPIO 2: status LED*). Some drivers have a button at the end of the
  row, such as **Scan** for an I²C bus.

![The pitot node's card: its state on the left, its I²C bus and SDP8xx sensor in the table](img/nodes-card.webp "A node's card on the Nodes screen")

## Open the setup {#open}

1. Open [Nodes](app:nodes).
2. On the node's card tap **Configure** and enter the admin PIN.
3. The dialog *Configure …* opens. It lists the node's **Name** (what every screen calls the
   node) and its **Components**.

The forms come from the list of drivers the node reported (the Pi keeps it from the last time
the node was connected), so a newer firmware with new drivers needs no other change. Changes are kept in the dialog until you tap **Send to node**;
**Cancel** asks before it throws them away.

![The setup dialog of the pitot node: its name, the I²C bus and the SDP8xx sensor](img/nodes-configure.webp "Configure: one card per component")

## Add a component {#add-component}

A component is one sensor or output wired to the node: one load cell's HX711, one servo, one
I²C bus. A node can have up to 16.

1. Tap **Add component**.
2. Choose what it is. The list is split into **Measures** (sensors) and **Drives an output**.
   [Sensors and outputs](help:nodes/drivers) describes each one.
3. Check the **Name**. It is filled in from the driver (`hx711`, `hx7112` …); change it to
   something that says what it is, such as `lift_front` or `aoa`. Use small letters, digits
   and `_`, starting with a letter, at most 32 characters (the dialog says when a name does
   not fit, and **Add** waits until it does). The name becomes part of its channels' names:
   `aoa` on the node *aoa* gives `aoa.aoa.angle`.
4. Tap **Add**. The new component appears at the end of the list, marked, with its pins still
   empty.

![Add a component: sensors under Measures, outputs under Drives an output](img/nodes-add-component.webp "Add a component")

The driver dropdown at the top of a component's card changes what it is. Its settings then go
back to the new driver's defaults. The **×** beside it removes the component.

## Choose the pins {#pins}

Each pin field (*GPIO pin*, *DOUT pin*, *SCK pin*, *SDA pin* …) is a list of the GPIOs that
this node's chip allows for that job. The node sends that list itself, so a pin that cannot
work (a flash pin, an input-only pin for an output, a pin without an analog input for the
ADC) is not offered at all. A pin with a remark shows it in brackets, for example
*15 (strapping pin)* or *1 (USB serial console)*: it is allowed, but read the remark. The
full remark is in a yellow box under the component.

Write down which GPIO each wire goes to on the board, then choose the same number here.
[Choosing pins](help:nodes/pins) lists the rules and good pins for each chip.

Devices on an I²C bus (SDP8xx, ADS1115, BME280, AS5600) have no pins of their own: choose
their **bus**, the `i2c_bus` component whose SDA and SCL pins they are wired to. Add the bus
first.

### What the dialog marks {#marks}

The dialog checks what it can while you edit and marks it in red:

| Mark | Meaning |
|---|---|
| *Choose the GPIO it is wired to.* | A pin is still empty. |
| *GPIO 12 cannot be an output on the ESP32-C3: choose one from the list.* | A pin from a template or from another chip that this chip does not allow for this job. |
| *GPIO 16 is also used by lift_front DOUT.* | Two pins on one GPIO. Every GPIO can be used once. |
| *Must be from 1 to 64.* | A number outside what the driver accepts. |

While anything is marked, a note at the end says how many settings are marked, and **Send to
node** stays off.

## Settings {#settings}

Under the pins are the driver's settings, each with a line that says what it does (the node's
own description). The values shown are the driver's defaults until you change them. I²C
addresses are shown as on the datasheet with the number beside, `0x26 (38)`. What each setting
means for each driver is in [Sensors and outputs](help:nodes/drivers).

## Outputs: the Tunnel screen and the failsafe {#failsafe}

A component that drives something (a digital output, a PWM output, RGB LEDs, a servo) has
more under its settings:

* **Show on the Tunnel screen**: its control (a switch, a slider, the light, a servo's angle,
  a motor's throttle) also appears beside the value cards on the Tunnel screen.
* A servo has **Use as motor (ESC)**: see [Outputs on a node](help:nodes/outputs#motor).
* A PWM output or a 0–10 V converter (GP8403) has **Drives the fan**: tick it on the output
  wired to the drive cabinet's setpoint input. It also sets *initial* and *max rate pct s* to 0
  and the failsafe to 0 % within half a second (0.3 to 1 s are allowed), which the fan needs; the output then has no
  slider, and only one output drives the fan. It can't be changed while the fan runs. See
  [The fan output and the drive](help:calibration/fan-output#fan-node).
* **If no command arrives**: what the output does on its own when the node hears nothing from
  the Pi, for example when the Wi-Fi drops. The Pi repeats every value twice a second, so this
  happens only when it is really gone.

| Field | Choices |
|---|---|
| **After** | How long the node waits: 0.05 s to 600 s (10 min). Default 1 s. |
| **The output** | **keeps its last value** (default), **goes to a set value**, or **switches off**. |
| **Value** | For *goes to a set value*: on or off for a switch, 0–100 % for a PWM output or LEDs, an angle within min deg … max deg for a servo. |

*Switches off* means: a servo gets no pulses (most servos go limp, an ESC stops); a digital or
PWM output lets its pin go, and the pull resistor on the wiring decides the level; RGB LEDs go
dark. The output goes back to normal with the next command. The card then shows the
component *in failsafe*.

> **Warning:** Choose the failsafe for what the output moves. A servo that *keeps its last
> value* keeps holding the model at that angle; a heater or a lamp on a digital output stays on.

## Send it to the node {#send}

1. Tap **Send to node**.
2. If the node is online, it checks the configuration and applies it at once, without a
   restart: *… configuration checked and applied*. Components you did not change keep
   running; changed ones start again.
3. If the node is offline, the configuration is stored on the Pi and sent when the node
   connects: *… is offline: the configuration is saved and goes to the node when it connects*.

The node checks more than the dialog can: how busy an I²C bus would be, how many servos and
PWM outputs or LED strips its chip can drive, two devices at one I²C address, settings that do
not fit together. If it refuses, the dialog stays open and says why, and the node keeps
running its previous configuration. A configuration sent while the node was offline and
refused later shows on its card: *The node did not accept its configuration and keeps running
the previous one: …*.

> **Note:** Sending a configuration first sets every motor on that node to 0 %, and it stays
> there until someone sets it again. The dialog says so when one is running.

## Templates {#templates}

A template is a configuration to start new nodes from, offered by **Add node** when adopting.
Besides the built-in ones (pitot, force balance, 6-component balance, AoA servo, empty) you
can save your own:

1. Set up a node and check that it works.
2. In its **Configure** dialog tap **Save as template** and give it a name.
3. It is saved with its components, pins, settings and failsafes, and the chip it was made
   on: *Template “…” saved: Add node offers it for ESP32-S3 boards*. A template with the same
   name can be replaced.

Not saved in a template: the node's name, *Show on the Tunnel screen* and *Use as motor*.

A template made for another chip (the built-in ones are for the classic ESP32) brings its
components, names and settings but no pins. After adopting, **Configure** opens with the pins
empty; **Send to node** stays off until each is set. If you close the dialog, the card says
*Pins to set* with a **Set the pins** button, and nothing is lost.

To delete a saved template, choose it under **Start from template** when adopting a node and
tap **Delete template**. Nodes made from it keep their configuration. Built-in templates
cannot be deleted.

## Remove a node {#remove}

**Remove node** (bottom left of *Configure*) makes the tunnel computer forget the node. Its
recorded data stays. The board itself is not changed: while it is on, it reconnects at once
and shows as a new node with an **Adopt** button.

## Safe mode {#safe-mode}

A configuration that makes the node crash 3 times in a row, or lose power 5 times in a row
soon after starting (a servo or a motor drawing too much current at start-up), would make it
restart for ever. So the node then starts in **safe mode**: it connects, but runs none of its
components. The card shows *safe mode* and why, for example *Safe mode: 3 crashes in a row
(panic)*, with a **Check configuration** button.

1. Tap **Check configuration** (or **Configure**).
2. Look at the pins and the wiring, and at the power supply of servos and motors.
3. Tap **Send to node**. Sending the configuration, changed or not, ends safe mode and the node
   tries it again. **Restart** also tries the stored configuration again.

## If something goes wrong {#troubleshooting}

| What you see | What to do |
|---|---|
| *Loading the driver list…* stays | The node has not reported its drivers yet: wait until it is online. |
| **Send to node** stays grey | A setting is marked in red (see [What the dialog marks](#marks)), or a pin is still empty. |
| The node refuses the configuration | Read the message: it names the component and the setting. Typical: too many servos and PWM outputs for the chip, more than 4 different PWM frequencies, two devices at one I²C address, an I²C bus too busy (lower *rate hz* or *avg*). |
| A component shows *no … answers at 0x..* | Check its wiring, its address and its **bus**. **Scan** on the bus's row lists the addresses that answer. |
| A sensor stays flat or shows a timeout | Check the pins against the wiring. HX711 boards go on 3.3 V. See [Sensors and outputs](help:nodes/drivers). |
| *safe mode* | See [Safe mode](#safe-mode). |
| *Stop the fan first: this node drives the fan.* (on **Send to node**, **Restart** or **Remove node**) | The fan node is not changed while the fan runs. Stop the fan on the Tunnel screen first. |
| A template's pins do not fit the board | The built-in templates are for the ESP32-WROOM-32. On other boards choose the pins again. |
