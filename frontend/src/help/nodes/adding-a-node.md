# Adding a node

Nodes are the small ESP32 boards that measure (the pitot tube's pressure sensor, the force
balance's load cells) and switch things (a servo, lights, a motor). Every node runs the same
firmware; what it does is set by its configuration on the Pi. Adding a node means: flash the
firmware onto a new board over USB, let it join the tunnel's Wi-Fi, and **adopt** it, which
gives it a name and a configuration. Flashing takes about two minutes. You need the admin
PIN.

## Flash a node plugged into the Pi {#flash-pi}

This works from any screen: the touchscreen, a laptop or a phone.

1. Plug the ESP32 into one of the Pi's USB ports with a **data cable**. Many USB cables
   only charge; with those the board does not appear.
2. Open [Nodes](app:nodes) and tap **Add node**. Enter the admin PIN when asked.
3. Step **1. Connect** shows the board it found, for example
   *Found /dev/ttyUSB0 · USB 10c4:ea60 · …CP2102…*. With several boards plugged in, choose
   the port.
4. Tap **Flash firmware**.
5. Step **2. Flashing** finds out which chip the board has (ESP32, ESP32-S3, ESP32-C3 …),
   then writes the firmware for it and the network settings: the tunnel's Wi-Fi, the Pi's
   address and the node's key. The log below shows each step. If the fast speed fails, it
   tries again at a lower speed by itself.
6. Continue with [Joining the network](#joining).

![Add node, step 1: the ESP32 found on the Pi's USB port](img/nodes-add-node.webp "Add node: the board found on the Pi's USB")

## Flash a node plugged into a laptop {#flash-laptop}

With the board on your laptop's USB port, the browser flashes it itself. This needs Chrome
or Edge on a computer (phones and Firefox cannot reach USB ports) and the page opened
over **https://**.

1. Open the page over https, for example `https://windtunnel.local/` or
   `https://10.42.0.1/`. The browser warns once that the connection is *not private*: the
   Pi has its own certificate. Choose *Advanced* → *Proceed*.
2. [Nodes](app:nodes) → **Add node** → **Plugged into this computer**. If the dialog says
   it needs the https address, it shows a link to it.
3. Tap **Choose the port and flash**. The browser lists the serial ports: choose the
   ESP32 (often *CP2102* or *USB Serial*).
4. Flashing then works as on the Pi, and the dialog continues with
   [Joining the network](#joining).

> **Note:** On the touchscreen this choice is not shown: there the board is always plugged
> into the Pi.

## Joining the network {#joining}

After flashing, step **3. Joining** reads what the node writes on its USB console and shows
how far it got. This usually takes less than a minute:

1. **Node started**, with its firmware version and its name (`wt-…`).
2. **Joins the Wi-Fi "windtunnel"**, then shows the address it got.
3. **Reaches the server 10.42.0.1** (the Pi).
4. **Appears here, ready to adopt.**

When a step does not move on, a yellow box below says what is probably wrong and what to
do, for example *The node cannot find "windtunnel"* or *The node waits in its download
mode*. If the board stays silent, or waits in its download mode, the dialog restarts it once
by itself. **Restart the node** does it again by hand. *The node's console* opens the lines
the node wrote: copy them if you need to ask someone.

If the board was adopted before (flashed again, for example with a new firmware), the
dialog says so: it comes back with its old name and configuration, and nothing else is to
do.

## Adopt the node {#adopt}

Step **4. Adopt** appears as soon as the node is online. You can unplug it from the USB
port once it has its own power supply: from here on it works over Wi-Fi, also for later firmware updates and changes.

1. **Name**: what the node is called on every screen, for example *Pitot* or *AoA servo*.
2. **Start from template**: what the node starts with.

   | Template | For |
   |---|---|
   | Empty (configure later) | A node you set up yourself in *Configure* |
   | Pitot node | The pitot tube's pressure sensor (SDP811) on an ESP32 |
   | Force-balance node | The 3-component floor balance: three load cells on an ESP32 |
   | 6-component balance node | The 6-component platform balance: six load cells on an ESP32-S3 |
   | AoA servo node | A servo that turns the model |
   | Fan node (PWM → 0–10 V module) | The fan's setpoint: a PWM output (GPIO 25) into a PWM to 0–10 V module at the drive cabinet |
   | Fan node (GP8403 0–10 V converter) | The fan's setpoint: a GP8403 0–10 V converter on I²C (GPIO 21 and 22) at the drive cabinet |
   | Saved from a node | Templates saved earlier with *Configure* → *Save as template* |

3. Tap **Adopt node**.

![Add node, step 4: the new node is online; give it a name and a template](img/nodes-adopt.webp "Add node: adopting the new node")

A template made for another chip (*pins to set*) brings its parts, names and settings but
not the pins: *Configure* opens right after adopting, to choose the pins for this board.

A node that is online but not adopted also shows on the Nodes screen with an **Adopt**
button, for example one flashed on another day.

## After adopting {#after-adopting}

The node's card on the Nodes screen shows *online*, its chip, firmware, signal and data
rate, and each part with its pins and channels. Check that the values move: the pitot
node's Δp is near 0 Pa in still air, and each load cell changes when you press on it.

* **Identify** blinks the node's LED for 10 seconds, to find the board.
* **Configure** (admin PIN) changes its parts, pins and settings, and saves a configuration
  as a template for further nodes: see [Configuring a node](help:nodes/configuring).
* **Restart** restarts it; it is back within about 10 seconds.

## The tunnel's Wi-Fi {#network}

The Pi makes its own Wi-Fi network, **windtunnel** (2.4 GHz, channel 6), for the nodes and
for laptops and phones. The Pi is always at `10.42.0.1`, also reachable as
`http://windtunnel/` and `http://windtunnel.local/`. Its name, password and channel are
shown and changed under [System](app:system) → *Tunnel network*.

Nodes only see 2.4 GHz networks. The node learns the network and the Pi's address when it
is flashed: a node flashed on another installation (a test at home on your own Wi-Fi, say)
must be flashed again on the tunnel's Pi before it can join there.

## The node's LED {#led}

Most boards have a status LED (on the ESP32 usually GPIO 2; boards with a colour LED show
the colour too). Espressif's own ESP32 DevKitC has none: look at the Nodes screen instead.

| LED | Colour | Meaning |
|---|---|---|
| Fast blink | blue | Connecting to the Wi-Fi |
| Double blink | yellow | On the Wi-Fi, but the Pi does not answer |
| Solid | cyan | Connected, not adopted yet |
| Slow pulse | green | Connected, adopted, running |
| Rapid flash | white | *Identify* was tapped |
| Short-long | red | Error: a part failed, a failsafe acts, or safe mode |

## If something goes wrong {#troubleshooting}

| What you see | What to do |
|---|---|
| *No ESP32 found* | Try another cable: charge-only cables are common. Then **Search again**. Try another USB port. |
| *The ESP32 does not answer* or *Flashing failed* | Try another cable. Hold the board's **BOOT** button while it connects (or hold BOOT, tap **EN**, let go of BOOT), and flash again. |
| *The node waits in its download mode* | Press its **EN** (RESET) button once. If it comes back, the BOOT button may be stuck. |
| *The node restarts again and again* (brownout) | Its power drops: use another USB port or cable, or a powered hub. |
| *The node cannot find "windtunnel"* | Bring it closer to the Pi. Check that the network is on: System → *Tunnel network*. |
| *… refuses the password* or *does not accept the node* | It was flashed for another network or installation: flash it again from here. |
| The node is online but a sensor stays flat | Check the pins in **Configure** and the wiring. HX711 load-cell boards go on 3.3 V, not 5 V. |
| A template's pins do not work on the board | The tunnel's templates are for the **ESP32-WROOM-32**. A WROVER module uses GPIO 16 and 17 for its memory. |

> **Tip:** The node's console in step 3 says most about a node that does not come online.
> Open *The node's console*, tap the copy button and keep the text.
