# Formulas

A **formula** is a channel worked out from other channels and the model's constants, ten
times a second: a coefficient such as C_L, a ratio such as L/D, a pressure from two taps. Its
unit is worked out from its inputs and checked, so a formula that adds a force to a pressure
cannot be saved. Formulas are recorded like every other channel.

## Write a formula {#write}

1. Open [Channels](app:channels) and tap **New channel** (admin PIN), then **Formula**. To
   change one, tap it in the list (for example *C_L*).
2. Type the formula in **1 Formula**. A new one starts with `q / (0.5 * rho)` as an example.
3. Under the box the Pi checks it as you type:
   * *unit checked*, *Result in m/s*: it works, and its value now shows on the right of
     **2 Output**;
   * *Not possible: …*: what is wrong (see [Errors](#errors)).
4. Under *Appearance*: the **Label** (for example *C_L*), the **Name, used in formulas** (`cl`),
   the **Unit**, the **Decimals** and the **Colour**.
5. Tap **Add** (or **Save**).

![The formula C_L: the expression, its unit checked, and its appearance](img/channels-formula.webp "A formula: C_L = lift / (q * area)")

## What you can write {#syntax}

| Write | For | Example |
|---|---|---|
| Numbers | with a point as decimal sign, and powers of ten | `0.5`, `1.225`, `2.3e-6` |
| `+ - * /` | add, subtract, multiply, divide | `lift / drag` |
| `^` | power | `airspeed ^ 2` |
| `( )` | grouping | `lift / (q * area)` |
| Names | channels and constants ([below](#names)) | `q`, `rho`, `pitot.sdp.dp`, `area` |
| `sqrt(x)`, `abs(x)` | square root, absolute value | `sqrt(2 * q / rho)` |
| `min(a, b, …)`, `max(a, b, …)` | the smallest or largest of 2 to 16 values | `max(q, 0)` |
| `sin(x)`, `cos(x)`, `tan(x)` | take **radians** | `sin(radians(aoa))` |
| `radians(x)`, `degrees(x)` | degrees to radians and back | `degrees(atan2(lift, drag))` |
| `atan2(y, x)` | the angle of y over x, in radians | |
| `exp(x)`, `log(x)` | e to the power x, natural logarithm | |
| `pi` | 3.14159… | |

`*` and `/` go before `+` and `-`; `^` goes before a minus sign: `-q^2` is −(q²). Use
parentheses when in doubt. The comma separates the values of a function, so decimals take a
point.

## The names you can use {#names}

Open **Names and functions you can use** under the formula: it lists every name with its unit.
Tap a name to put it into the formula where the cursor is.

| Name | What | Unit |
|---|---|---|
| a channel's name | every channel, by its *Name, used in formulas*: node channels such as `pitot.sdp.dp`, built-in values, scaled sensors, other formulas | its unit |
| `airspeed`, `q` | airspeed and dynamic pressure | m/s, Pa |
| `rho`, `tair` | air density and the air temperature it uses | kg/m³, °C |
| `lift`, `drag`, `moment` (`side`, `roll`, `yaw`) | the force balance | N, N·m |
| `aoa` | the angle of attack that was set | ° |
| `area`, `chord`, `span` | the model's reference area, reference length (chord) and span | m², m, m |
| `pivot`, `ref_offset` | the rod's position from the leading edge, the moment reference point behind the mount | m |
| `p_amb` | the ambient pressure: measured, if a sensor is chosen for it, else typed in | hPa |

The model's values come from the [Model](app:model) screen; `aoa` and `p_amb` from the
*Constants* panel. A formula is stored with the channels' fixed keys and shown with their
names: if you change a channel's name, its formulas follow by themselves.

## Units {#units}

The Pi works out the unit of the result from the units of the inputs:

* Adding or subtracting needs the same quantity: `lift + drag` (two forces) works,
  `lift + q` does not: *cannot add N and Pa*.
* Multiplying and dividing combine units: `lift / (q * area)` has no unit (a coefficient),
  `sqrt(2 * q / rho)` is in m/s.
* A plain number added to a value is in that value's unit: `q + 1.5` is q plus 1.5 Pa.
* `sin`, `cos`, `tan` take radians: `sin(aoa)` is refused, write `sin(radians(aoa))`.

**Values compute in the units their channels store, without conversion.** `p_amb` is in hPa
and `q` in Pa, so `q / 100 + p_amb` is right, and `q + p_amb` adds pascals to hectopascals.
When the inputs of a formula are in different scales of one quantity, the dialog says
*Choose the unit: its inputs are in different scales*: choose the unit the formula really
gives, and write it so that it gives that unit.

The **Unit** field offers the units of the worked-out quantity (Pa, hPa, kPa, mbar for a
pressure; no unit or % for a ratio). Choosing another one does not convert the values: the
formula must give that unit itself, for example `q / 100` for hPa.

## The built-in formulas {#built-in}

A new installation starts with these. They can be changed or deleted like your own.

| Label | Name | Formula |
|---|---|---|
| L/D | `ld` | `lift / drag` |
| C_L | `cl` | `lift / (q * area)` |
| C_D | `cd` | `drag / (q * area)` |
| C_m | `cm` | `moment / (q * area * chord)` |
| C_Y | `cy` | `side / (q * area)` |
| C_l | `cl_roll` | `roll / (q * area * span)` |
| C_n | `cn` | `yaw / (q * area * span)` |

C_Y, C_l and C_n have values only with a balance that measures side force, rolling and
yawing moment (the 6-component balance).

## No flow, no value {#flow}

A formula that uses `q`, `airspeed` or a force has **no value while q is below 3 Pa**: in still
air these are mostly noise, and a coefficient would jump wildly. The dialog then says *No value
without flow: it is given once q is above 3 Pa*. The value comes as soon as the tunnel runs.

The one exception is the airspeed that the fan controller holds, and everything it is made
from: they are computed at any speed, since the controller needs them from rest.

A formula also has no value while one of its inputs has none (*no value now: an input has no
current value*), or when the result is not a number (a division by 0).

## Errors {#errors}

| *Not possible:* … | What to do |
|---|---|
| *Unknown name 'x'* | No channel or constant has that name: check the spelling, or pick it from the list of names. |
| *Unknown function 'x'* | Only the functions in the table above exist. |
| *'…' is not allowed. Use numbers, names, + - * / ^ and parentheses.* | A character that formulas do not use, such as `=` or `%`. |
| *Expected ')'*, *The formula ends too early*, *Unexpected '…'* | A parenthesis or a value is missing. |
| *sqrt() takes 1 value, not 2* | The function has the wrong number of values. |
| *cannot add N and Pa* | The inputs are not the same quantity (see [Units](#units)). |
| *sin() takes radians, not °* | Use `radians(…)` around an angle in degrees. |
| *A formula cannot use itself*, *Circular reference through '…'* | Formulas that use each other in a circle: break the circle. |
| *'x' is the name of several channels (…): rename one.* | Give one of them another name. |
| *The formula gives Pa, not N.* | The unit chosen is not the formula's quantity. |

A formula saved earlier whose inputs changed their unit shows *not computed* in the list and,
in its dialog, *This formula is not computed:* and why. Fix the formula or the input's unit.
Changes to a channel's unit that would break a formula are refused: *The formula … would no
longer work*.
