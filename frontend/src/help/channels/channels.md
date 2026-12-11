# Channels

A **channel** is one value the tunnel knows, with its unit and its history: the pitot
sensor's pressure, the airspeed, the air density, the lift, C_L. Everything is recorded as
channels, the plots and exports show channels, and the fan controller holds one. The
[Channels](app:channels) screen lists every channel, shows how each is made, and is where you
choose which channels the tunnel uses.

## The kinds of channels {#kinds}

The list *All channels* reads from the bottom up: what the nodes send, scaled to a unit,
worked out from it.

| Group | Kind | Example |
|---|---|---|
| **From the nodes** | **Node channels**: what a sensor sends, raw, in its own unit. Set up on the [Nodes](help:nodes/configuring) screen. | `pitot.sdp.dp` (Pa), `balance.lift_front.raw` (counts) |
| **Measured and computed** | **Built-in values**: the airspeed and the dynamic pressure q, the air density and temperature, the forces of the balance. Each takes its inputs from channels you choose. | `airspeed`, `q`, `rho`, `tair`, `lift` |
| | **Scaled sensors**: a node channel turned into a physical unit, (x − x₀) · k. | an ADS1115's mV as Pa |
| | **Formulas**: worked out from other channels and the model's constants. | C_L, L/D |
| **Fan controller** | Set by the controller itself. | the fan output (%), the airspeed setpoint |

The columns: **Channel** (its label, and below it its name for formulas), **Now** (its value),
**Unit**, **Built from** (what it is made from: the channels it uses are in bold) and **Used
by** (what uses it: the fan controller, the air density, a formula …). A pill beside a name
says *not computed* (a formula whose units no longer fit), *calibrate again* (its calibration
was made with another sensor) or *nominal* (balance forces not calibrated with weights yet).

Tap a channel to open its setup. Everyone can look; changes need the admin PIN (**Unlock**
in the dialog).

To make a new one, tap **New channel** (admin PIN) and choose **Scaled sensor** or
**Formula**: see [Scaled sensors](help:channels/scaled-sensors) and
[Formulas](help:channels/formulas).

## Label, name, unit and colour {#names}

Every channel's dialog ends with *Appearance*:

| Field | Meaning |
|---|---|
| **Label** | What the screens, plots and exports call it, for example *Pressure tap 1*. Any words. |
| **Name, used in formulas** | How formulas write it, for example `tap1`: letters, digits and `_`, starting with a letter, at most 64. It must not be taken by another channel (also one whose node is offline, or one that is only in the recordings), a model constant or a function. A new channel's name follows its label until you change it. |
| **Unit** / **Shown in** | A node channel's unit is the sensor's. Speeds follow System → *Display*. Other channels can be shown in another unit of the same quantity (hPa instead of Pa): *Stored in …* says what is recorded. |
| **Decimals** | How many decimals the screens show. |
| **Colour** | Its colour in plots and lists. *Chosen automatically until you pick one.* |

Label and name can change at any time. Inside, every channel also has a fixed key that
never changes: the recordings, the tunnel's uses and the formulas refer to that, so they
follow the channel by themselves, and formulas show the new name. A node channel's key (and
its first name) is `<node>.<component>.<channel>` (`pitot.sdp.dp`), made from the node's short name
from its template, not the name you gave the node.

> **Note:** A channel that already has recorded values keeps their unit: *… already has
> recorded values in Pa. For another unit, make a new channel.* The recordings keep the
> meaning they were made with.

## What the tunnel uses {#roles}

The panel *What the tunnel uses* at the top of the Channels screen says which channel does
what. Each is a channel you choose (admin PIN: **Unlock to change**):

* **Airspeed the fan controller holds**: any channel in m/s, measured or computed. By default
  the built-in *Airspeed* from the pitot tube. The controller's setpoints and limits are in
  m/s.
* **Model angle, measured**: a channel in degrees from a sensor on the model, such as an
  [AS5600](help:nodes/drivers#as5600)'s `angle`. It is shown beside the AoA on the Tunnel
  screen, in amber when the two differ by more than 1°. *Not measured*: only the angle typed
  in is used. The coefficients always use the AoA that was set.

The forces and moments come from the force balance, whose load cells are chosen in its setup;
q comes from the airspeed.

> **Note:** While the fan controller holds an airspeed, nothing that airspeed is made from can
> change (its sources, scaled sensors, formulas): *The fan controller holds an airspeed made
> from this. Stop the fan or switch to fan power first.*

## Airspeed from a pitot tube {#airspeed}

Tap *Airspeed* (or *q*) to see how it is made:

1. **Source**: the differential pressure of the pitot tube: a node channel or a scaled sensor
   in any pressure unit, normally the SDP8xx's `dp`.
2. **Calibration**: the zero and the pitot curve, made on the
   [Calibration](app:calibration) screen (**Calibration** opens it).
3. **Physics**: q = Δp (calibrated), v = √(2 · q / ρ), with ρ from *Air density*.
4. **Output**: `airspeed` and `q`.

After choosing another pressure sensor, the calibration was made with the old one: the
screens say *calibrate again*. A scaled sensor that gives the pitot pressure is zeroed with
**Zero airspeed** on the Tunnel screen.

## Air density {#air-density}

Tap *Air density* (or *Air temperature*). The density ρ is made from three inputs; each is
either **measured by** a sensor channel or typed in:

| Input | Measured by | Otherwise |
|---|---|---|
| **Ambient pressure** | a channel in a pressure unit, such as a BME280's `pressure` | the typed-in pressure (default 975 hPa) |
| **Air temperature** | a channel in °C, such as a BME280's `temp` in the airstream | the typed-in temperature (default 20 °C) |
| **Humidity** | a channel in %, such as a BME280's `humidity` | dry air |

**Change** beside a typed-in value sets it; anyone may (also in the *Constants* panel). A
measured value that is not plausible (pressure outside 500–1200 hPa, humidity outside
0–100 %, temperature outside −30 to 70 °C) or not fresh is not used: the typed-in value, or
dry air, takes its place until the sensor reads sensibly again (for the temperature, a
warning says so).

> **Tip:** Do not use the pitot sensor's own temperature: it is that of its box, which warms
> up. A sensor in the airstream, or a thermometer reading typed in, is better.

With humidity, ρ is that of moist air (50 % at 20 °C is about 0.4 % lighter). The outputs are
`rho` and `tair` (the temperature the density uses).

## Force balance {#forces}

`lift`, `drag` and `moment` (and `side`, `roll`, `yaw` on a balance that measures them) come
from the load cells, their tare and the balance's calibration. The cells are chosen in the
balance's setup (System → *Calibration* → *Force balance*); see
[Quick calibration of the force balance](help:balance/quick-calibration).

## Constants {#constants}

The panel *Constants* at the end of the screen shows the model's values (from the
[Model](app:model) screen) and three values anyone can change with **Change**: the angle of
attack, the ambient pressure and the air temperature as typed in. They are saved with every
run. Formulas can use them as `aoa` (°), `area` (m²), `chord`, `span`, `pivot`, `ref_offset`
(m) and `p_amb` (hPa); see [Formulas](help:channels/formulas#names).

## Delete a channel {#delete}

Scaled sensors and formulas can be deleted in their dialog (**Delete**, admin PIN). Their
recorded values stay in the history. A channel that something still uses cannot be deleted
until that use is changed, for example *It is the pitot pressure: choose another channel for
that first.* or *The formula … uses it.* Node channels go away when their component is
removed from the node; built-in values cannot be deleted.

## If something goes wrong {#troubleshooting}

| What you see | What to do |
|---|---|
| A value shows — | The channel has no fresh value: its node is offline, its sensor fails, or a formula has no flow (see [Formulas](help:channels/formulas#flow)). |
| *not computed* beside a formula | Its units no longer fit (an input changed its unit): open it, the dialog says why. |
| *calibrate again* | The airspeed's or the balance's calibration was made with other sensors: calibrate again on the Calibration screen. |
| *(not available now)* in a dropdown | The chosen channel is not there now, for example its node has not connected since the Pi started. |
| A change is refused while the fan runs | The fan controller holds an airspeed made from it: stop the fan or switch to fan power. |
| *'…' is already the name of …* | Another channel has that name: choose another. |
