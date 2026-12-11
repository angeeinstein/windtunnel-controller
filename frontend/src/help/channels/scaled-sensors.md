# Scaled sensors

Nodes send raw values: an ADS1115 gives millivolts, an HX711 counts. A **scaled sensor**
turns one node channel into a physical value with a straight line:

**value = (x − x₀) · k**

where x is the node channel, x₀ the **zero** (the input when the value is 0) and k the
**slope** (how much value per unit of input). For example an XGZP6847A pressure sensor on an
ADS1115: mV in, Pa out. The scaled sensor is then a channel of its own, in its unit, and can
be the pitot pressure, the ambient pressure, the air temperature, the airspeed (in m/s) or an
input of formulas.

## Make a scaled sensor {#make}

1. Open [Channels](app:channels) and tap **New channel** (admin PIN), then **Scaled sensor**.
   Or tap a node channel in the list and **Scale it to a unit…**: it starts with that channel.
2. **1 Source**: choose the node **Channel**. Its value now shows on the right.
3. **2 Scaling**: enter the **Zero x₀** (in the input's unit) and the **Slope k** (in the
   output unit per input unit). Both take long numbers and powers of ten such as `2.3e-6`.
   Where they come from: [From the datasheet](#datasheet) or [From two known
   values](#two-points). **Zero now** takes x₀ from the input as it is now (see
   [Zero it](#zero)).
4. **3 Output** shows the value the scaled sensor gives now, with the numbers entered.
5. Under *Appearance*: the **Label**, the **Name, used in formulas**, the **Unit** it is scaled
   to (Pa, hPa, N, °, °C, %, m/s, V …), the **Decimals** and the **Colour**.
6. Tap **Add**.

## From the datasheet {#datasheet}

Open **Slope and zero from the datasheet** under the scaling and fill in:

| Field | What to enter |
|---|---|
| **Range from**, **Range to** | The sensor's measuring range, in the unit you scale to. |
| **Output from**, **Output to** | Its output at the two ends of that range, in the input's unit. |
| **Divider** | A voltage divider between the sensor and the input: the factor it divides by (× 1 = none). |

The line below shows the result, k = range / (output span / divider) and x₀ = output from /
divider − range from / k. Tap **Use these** to take them.

> **Note:** For example, a sensor for 0 to 10 kPa with an output of 500 to 4500 mV, read
> through a 10 kΩ / 20 kΩ divider (which divides by 1.5): Range 0 to 10000 (Pa), Output 500
> to 4500 (mV), Divider 1.5 gives k = 3.75 Pa/mV and x₀ = 333.3 mV.

The datasheet gives the typical values. Zero it in place, and check it against a known value.

## From two known values {#two-points}

With two known states, for example the sensor at 0 and at a reference pressure:

1. Note the input x₁ at the first known value v₁, and x₂ at v₂ (the *Source* stage shows the
   input live).
2. k = (v₂ − v₁) / (x₂ − x₁), and x₀ = x₁ − v₁ / k.

## Zero it {#zero}

Most sensors drift a little: their zero is taken again in still air.

* **A scaled sensor that is already added**: tap **Zero now** (admin PIN), with the fan
  stopped, every motor at 0 % and the air still. The Pi takes the mean of the last 2 s of the
  saved input as x₀, and the fan cannot start meanwhile: *Zeroed: x₀ = …*.
* **A new one, not added yet**: **Zero now** takes the input's value right now.
* **The one that gives the pitot pressure** is zeroed with **Zero airspeed** on the Tunnel
  screen instead: its zero is the airspeed's zero, and the airspeed calibration was made on
  top of it.
* After choosing another input, **Save** first: zeroing uses the saved input.

## Change or delete it {#change}

Tap the scaled sensor in the list. Change what you need and **Save**, or **Delete** it. While
the fan controller holds an airspeed made from it, it cannot change. A new unit must still fit
everywhere it is used (a pitot pressure must stay a pressure).

A calibration remembers the sensors it was made with, for a scaled sensor also its input,
zero and slope. If you change them under the airspeed or the balance, the screens ask you to
**calibrate again**.

## If something goes wrong {#troubleshooting}

| What you see | What to do |
|---|---|
| *Its sensor sends no value now.* | The node channel has no value: the node is offline or the sensor fails. |
| *Its sensor sent no readings in the last seconds.* | The same, while zeroing. |
| *Stop the fan first and wait for still air.* / *There is still flow in the tunnel.* | Zeroing needs still air: wait until the fan has stopped and the airspeed is near 0. |
| *Set the motors to 0 % first and wait for still air.* | A motor on a node is running: stop it. |
| **Zero now** is grey | It gives the pitot pressure (use **Zero airspeed**), its input was changed and not saved yet, or a zero is running. |
| **Add** or **Save** stays grey | x₀ or k is not a number, or k is 0; or no input or unit is chosen. A comma works as decimal sign too. |
| *A scaled sensor is made from a channel of a node.* | Choose a node channel as input (not another scaled sensor or a formula: use a formula for that). |
