# The model and the model library

The tunnel has to know which model is mounted: its size gives the reference values that turn
forces into coefficients (C_L, C_D, C_m), and the place of its rod tells where the moment is
taken. Each model the institute has is kept in the **model library** under the number written
on it, so you choose it by its number instead of measuring it again. Everything here is on the
[Model](app:model) screen.

## Put a model in the tunnel {#choose}

1. Open the [Model](app:model) screen and tap **Change model**.
2. The list *Which model is in the tunnel?* shows every model with its number, outline, name,
   kind and size. Type the number or part of the name in the search box (for example `7` or
   `2412`).
3. Tap the model's row. A message says *Model 7 (NACA 2412) is in the tunnel*, and the row
   gets the mark *in the tunnel*.
4. If a different model was mounted before, the Model screen shows a yellow note: *A different
   model is mounted … tare the balance*. Stop the fan, wait until the air is still, take your
   hands off the model and tap **Tare balance** in the note. The new model weighs differently,
   so the balance needs a new zero.

Runs keep the model values they were recorded with: choosing another model, or changing a
library entry later, does not change old runs.

## Add a model to the library {#add}

1. On the Model screen tap **Change model**, then **New airfoil** for a wing section that
   spans the test section, or **New model (not an airfoil)** for anything else (an aircraft
   model, a car, a cylinder).
2. **Number (written on the model):** the next free number is filled in. Write the same
   number on the model with a marker. Two models cannot have the same number.
3. **Name:** for example *NACA 2412, rough print*.
4. For an airfoil, choose the **section shape** (next section).
5. Enter the dimensions **on the drawing**: tap a number on it, type the value on the keypad,
   then **Set**. See [Dimensions](#dimensions).
6. **Note** (optional): for example *3D-printed PETG, 2026*.
7. Tap **Add to library**.

![The New airfoil dialog: number, name, section shape and the drawing with its dimensions](img/model-editor.webp "Adding an airfoil to the library")

To change an entry later, tap the pencil at the end of its row. **Remove** in that dialog
takes it out of the library; runs recorded with it keep its values, and if it is in the
tunnel now, its values stay as the model's own.

### The section shape {#shape}

The shape is only used for the drawings. Choose it with the tabs:

* **Common:** the usual NACA sections (0006 to 0021, 2412, 4412, 6412 …).
* **NACA 4-digit:** any 4-digit section by its three numbers: *Max camber*, *Camber at* and
  *Thickness*, each with − and +.
* **NACA 5-digit:** a few 5-digit sections (21012 to 25012).
* **Coordinates:** a section from a `.dat` file as on airfoiltools.com or in the UIUC
  database: a name line, then one `x y` pair per line in chord fractions (8 to 400 points).
  Paste it into the box, or tap **Load a file** (for example from a USB stick).

Choosing a NACA section also names the model, as long as its name is empty or only a NACA
name. Without a shape, a NACA 0012 is drawn as a stand-in.

## The dimensions {#dimensions}

All lengths are entered in millimetres and stored in metres.

| Kind | Dimension | What it is |
|---|---|---|
| Airfoil | **Chord** | From the leading edge to the trailing edge. |
| Airfoil | **Rod position** | From the leading edge to the middle of the rod the model is mounted on. It must lie on the chord. |
| Airfoil | **Span** | The width of the model across the tunnel. |
| Other model | **Reference area** | The area C_L and C_D use, usually the wing area, in m². |
| Other model | **Reference length** | The length C_m uses, usually the mean chord of the wing. |
| Other model | **Moment reference point** | How far behind the mount the moment is taken, for example at the centre of gravity. In front of the mount: a negative number. |

From these the tunnel works out the **reference values**, shown on the Model screen under
*Reference values*:

| | Airfoil | Other model |
|---|---|---|
| Reference area (`area`) | chord · span | as entered |
| Reference length (`chord`) | the chord | as entered |
| Moment about | the quarter chord: chord / 4 − rod position behind the rod | the moment reference point |

The formulas use them by these names: C_L = lift / (q · area), C_m = moment / (q · area ·
chord). See [Coefficients and reference values](help:balance/nominal-and-accuracy#coefficients).

## A model that is not in the library {#own}

For a model used once, tap **Edit** on the Model screen while no library model is in the
tunnel: the dialog *Model in the tunnel (own values)* takes its name and dimensions without a
number. The Model screen then shows *not in the library*, and **Add to library** next to it
adds it with the next free number.

**Edit** on a model from the library opens its library entry: saving it changes the entry,
and the model in the tunnel follows.

## The angle of attack {#aoa}

The angle of attack is stored with the data and used for the coefficients. Set it to the
angle the model really has:

* **By hand:** turn the model in the tunnel, then on the Model screen drag the drawing to the
  same angle, or tap **−0.5°** and **+0.5°**. The big number shows the angle (−20° to 25°).
  On the [Tunnel](app:tunnel) screen, the **AoA** button under *Now* takes the angle on a
  keypad, and the *Constants* panel of the [Channels](app:channels) screen too.
* **By a servo:** if a node has a servo that turns the model, choose it on the Tunnel screen
  under *Now* → **AoA moved by** (admin PIN). From then on, setting the angle (on any of these
  screens) moves the servo there at once, within the servo's own limits (set on its node)
  instead of −20° to 25°; the Model screen says which servo turns it. Choose *Set by hand* to
  go back.

If a sensor on the model measures its angle (chosen on the [Channels](app:channels) screen as
*Model angle, measured*), the Tunnel screen shows *measured …°* beside the AoA, in yellow when
the two differ by more than 1°.

A change of angle needs **no** tare: the balance does not turn with the model.

## The drawing on the Model screen {#drawing}

* **Dot:** the rod (or the mount of another model).
* **Cross:** the moment reference point (an airfoil's quarter chord). Lift and drag are drawn
  there as arrows, drag 10 times longer than lift so it can be seen. They are the 5-second
  means of the balance.
* The moment is not drawn: the balance measures it only roughly so far (see
  [How good the moment is](help:balance/nominal-and-accuracy#moment)).
* *nominal* beside the legend: the balance is not calibrated with weights yet, so lift and
  drag are about ±15 % off.

## The moment reference point and the balance {#reference-point}

The balance measures its moments about its own origin. They are moved to the model's moment
reference point with three things: the **model point** in the balance setup (where the rod is,
see [Setting up the force balance](help:balance/balance-setup#model-point)), the distance from
the rod to the reference point (from the model's dimensions), and the angle of attack. So a
wrong rod position or chord gives a wrong moment, even with a perfect balance.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Number … is already used by …* | Each model needs its own number: choose another one, or open the existing entry. |
| *The rod … would be behind the trailing edge* | Change the rod position first, then the chord. |
| *NACA … cannot be drawn: a stand-in shape is shown* | The code is not a 4- or 5-digit section the program can draw: check the digits. |
| *Not readable yet* under the coordinates | The file needs a name line and then 8 to 400 lines of two numbers, x from 0 to 1. |
| The yellow note *A different model is mounted* stays | Tap **Tare balance** in it with the fan stopped and the air still. |
| *Stop the fan and wait for still air first* | The tare needs the fan stopped. |
| *There is still flow in the tunnel* | The airspeed is still above 1.5 m/s (3 m/s before the airspeed sensor's first zero): wait until the fan has run down and the air is still. |
| The servo angle is refused | The angle is outside what the servo can reach (its limits are set on its node). |
