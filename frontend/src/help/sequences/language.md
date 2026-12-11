# The sequence language

Every statement a sequence can use, with its exact form and what it does, the outputs and
their units, values and conditions, comments, the limits, and what the check looks at.
The language looks like MATLAB: one statement per line, `%` starts a comment, blocks end
with `end`. The Blocks view of the editor writes the same code. For a first walk-through,
see [Your first sequence](help:sequences/first-sequence); for complete programs,
[Example sequences](help:sequences/examples).

## The statements {#statements}

| Statement | What it does |
|---|---|
| `set <out> to <value>` | A step: the output goes to the value at once (a node's output as fast as it can move, a servo at its own speed limit). |
| `set <out> to <value> over <n> s` (or `min`) | A ramp from the output's current value to the new one, taking that long. |
| `set <out> to <value> at <n> <unit> per s` | A ramp at that rate: `at 1 m/s per s` for the airspeed, `at 2 deg per s` (or `°`) for an angle, `at 5 per s` for a percentage (no unit: `%` would start a comment). |
| `wait <n> s` (or `min`) | Waits that long. |
| `wait until steady` | Waits until the airspeed controller reports *steady*: the airspeed within the controller's tolerance (*Steady within* on the Calibration screen) for 3 s. At most 2 min, unless you add a limit: `wait until steady (max 5 min)`. Only while the sequence controls the airspeed. |
| `wait until <condition> (max <n> s)` (or `min`) | Waits until the condition is true. The limit is required. |
| `capture <n> s as "<table>"` | Averages every measured channel over that time and adds one row to the results table of that name. See [Results tables](help:sequences/results). |
| `mark "<text>"` | Writes a marker with this text and the time into the recording. The plots on the Tunnel and Data screens show it as a thin dashed line with a small flag; hover over it or tap it to read its text. |
| `stop "<text>"` or `stop` | Ends the sequence here, as *stopped*, with this message (or a plain one of its own). |
| `for <var> = [a b c]` … `end` | Runs the lines inside once for each value in the list. |
| `for <var> = a:step:b` … `end` | The same for a range: `-4:2:12` is −4, −2, 0, … 12; `12:-2:-4` counts down. `a:b` counts in steps of 1. |
| `repeat <n> times` … `end` | Runs the lines inside n times. |
| `while <condition> (max <n> times)` … `end` | Repeats the lines inside while the condition is true. The limit is required: a number of rounds, or a time (`(max 10 min)`). When it is reached, the loop ends and the sequence goes on. |
| `if <condition>` … `elseif <condition>` … `else` … `end` | Runs the first part whose condition is true, else the `else` part. `elseif` and `else` are optional. |
| `at end` … `end` | `set` lines that run when the sequence ends, however it ends (see [At the end](#at-end)). |

**When a limit passes first:** a `wait until` (also `wait until steady`) whose limit passes
before the condition is true ends the sequence as *failed*: *"tair < 30" did not happen
within 10 min.* or *The airspeed did not get steady within 2 min.* A `while` whose limit is
reached just ends.

## Outputs and their units {#outputs}

`<out>` is what a `set` line changes. The names your tunnel knows are listed in the
editor's output picker, and the check suggests the nearest one for a misspelt name.

| Output | Unit | What it is |
|---|---|---|
| `airspeed` | m/s | The airspeed controller's target. Starts airspeed control if the fan is stopped or in fan power mode. At most the maximum airspeed. Always in m/s, also when the screens show km/h. |
| `fan` | % | Fan power by hand (fan power mode), 0 to 100. A sequence may switch between `airspeed` and `fan`; the change is smooth, as on the Tunnel screen. |
| `aoa` | ° | The servo chosen to move the model's angle of attack (Tunnel screen → **Now** → **AoA moved by**), if one is chosen. |
| A servo | ° | Within the angles set for it on the node. |
| A motor | % | A propeller or motor through an ESC: 0 up to its maximum throttle. Values above 0 are refused unless the node's failsafe brings it to 0 % within 1 s (*Nodes → Configure → If no command arrives*). |
| A switch | – | `on` or `off` (or 1 and 0). It cannot ramp. |
| A light | % | A brightness, `on` (100), `off`, or a colour word and a brightness: `set light to cyan 80`. It changes at once. |
| Other node outputs | their own | A level in %, or a value in the output's unit. |

The colour words are red, orange, yellow, green, cyan, blue, purple, magenta and white;
they set the light's hue and saturation. A light's parts can also be set alone:
`light.level` (%), `light.hue` (°) and `light.sat` (%).

**Names of node outputs.** An output is named by its component's name (`light`, `pump`)
when only one output has that name. A component with several outputs uses
`<component>.<channel>` (`light.hue`). When two nodes have a component of the same name, the
node's name comes first (`smoke.pump`, `model.pump`): the check names the choices when a
name is ambiguous.

**Write numbers without units.** `set airspeed to 15`, not `15 m/s`; `set fan to 40`, not
`40 %` (the `%` would start a comment). Each output has its own unit (table above). Units
are written only for times (`s`, `min`) and rates (`m/s`, `deg` or `°`, nothing for %).

## Values and conditions {#expressions}

A value in a `set` line can be a number or a calculation:

* numbers: `40`, `-4`, `2.5`, `1e-3`;
* `+ - * / ^` and parentheses;
* the loop variables of the loops around the line (`v`, `a`);
* every channel by its name as on the [Channels](app:channels) screen: `airspeed`, `tair`,
  `q`, `lift`, `drag`, `cl` …;
* `pi` and the functions `sqrt`, `abs`, `min`, `max` (2 to 16 values), `sin`, `cos`, `tan`
  (in radians), `exp`, `log` (natural), `atan2(y, x)`, `radians`, `degrees`.

Example: `set airspeed to v + 2`, `set aoa to a / 2`.

A **condition** (after `if`, `elseif`, `while`, `wait until`) compares values:

| Write | Meaning |
|---|---|
| `==` `~=` | equal, not equal |
| `<` `>` `<=` `>=` | less, greater, … |
| `&&` `\|\|` | and, or |
| `~` | not: `~(tair > 30)` |

`&&` and `||` stop as soon as the left side decides, as in MATLAB: `q > 0 && lift / q > 1`
is simply false when q is 0. `!=`, `and`, `or`, `not`, `true` and `false` are not used: the
check names the right form.

A channel read in a condition or a value must have a **fresh value**. If it has none (its
node is offline, the sensor has an error), the sequence ends as failed with *… has no fresh
value*: it never acts on old data.

A loop variable named like a channel (for example `for q = …`) hides that channel inside its
loop; the check warns.

Ranges in `for` lines, times and limits are plain numbers, not calculations.

## Comments and text {#comments}

* `%` starts a comment, to the end of the line. A comment on a line of its own is a **note**
  in the Blocks view; a comment after a statement is that block's note.
* Text in `mark`, `stop` and the table name of `capture` goes in double quotes:
  `mark "smoke on"`. A `%` inside quotes is text. The text cannot contain double quotes.
* MATLAB habits are accepted: a `;` at the end of a line is ignored, and single quotes work
  like double quotes (`mark 'smoke on'`).
* Names are case-sensitive: `Lift` is not `lift`.
* Blocks end with `end` (not `endfor`), and `elseif` is one word.

## Not part of the language {#not-included}

Each of these gets an error that says what to use instead:

| Instead of | Use |
|---|---|
| `x = 3` (setting a variable) | `set <out> to …`; loop variables come from `for` |
| `break` | `stop "message"` to end the sequence, or `while` with a condition |
| `continue` | `if … end` around the lines to skip |
| `switch`, `case` | `if … elseif … else … end` |
| `pause(3)` | `wait 3 s` |
| `disp(…)`, `fprintf(…)` | `mark "text"` |
| functions, `return`, `try` | (a sequence is one program) |

## At the end {#at-end}

```matlab
at end
    set aoa to 0
    set light to off
end
```

* At most one `at end` block, at the outer level (not inside a loop or `if`), usually last.
* Only `set` lines. They run at once, one after the other; a ramp there is left out
  (warning: *At the end, outputs are set at once*).
* They run when the sequence finishes, at a `stop` line, after its **STOP sequence**, after
  **STOP**, and after a problem.
* They cannot set the airspeed, the fan or a motor: when a sequence ends, the fan turns off
  (unless you took it over by hand) and motors always go to 0 %, before the `at end` lines.
* If an `at end` line fails (its node does not answer), a finished sequence counts as failed,
  with the line named.

## Limits {#limits}

So that a typo can never run for ever or overload the tunnel computer:

| What | Limit |
|---|---|
| A line | 300 characters, its comment not counted |
| Blocks inside blocks | 20 deep |
| A value or condition | 200 numbers, names and signs |
| Numbers | up to 10^15 |
| A `wait` | 0.1 s to 2 h |
| A ramp (`over`) | 0.1 s to 1 h; a rate so slow that the output's whole range takes over 1 h is refused |
| A `capture` | 1 s to 10 min |
| The limit of `wait until` and of a `while` | 0.1 s to 1 h, or 1 to 1000 times |
| `wait until steady` without a limit | 2 min |
| Loops | at most 1000 values (`for`), 1 to 1000 times (`repeat`) |
| `mark` and `stop` texts | 200 characters |
| A table's name | letters, digits and `_`, starting with a letter, at most 31 (it becomes a MATLAB name) |
| A sequence | a name of 1 to 80 characters (each name once), at most 20 000 characters of code |
| A run of a sequence | at most 24 h; at most 10 000 rows per results table |

The runner works in steps of 0.1 s, so times are rounded up to whole tenths.

## The check {#check}

The tunnel computer checks the sequence as you edit it, against the tunnel as it is now
(its outputs, their limits, the maximum airspeed, which nodes are online), and again when
it starts. **Errors** (red) stop it from running; it is still saved, as a draft.
**Warnings** (yellow) let it run, after a question.

It checks:

* every line can be read; for a wrong line it shows the right form, and "Did you mean …?"
  for a misspelt word;
* every output and channel name exists and is not ambiguous;
* units: `over` takes s or min, a rate the output's own unit, a switch on or off;
* values against each output's limits, **for every value of the loops** (`for v = [10 40]`
  with a maximum airspeed of 25 m/s names the 40). With very many combinations of loop
  values it tries evenly spread ones, the lowest and highest included;
* calculations that cannot be worked out for some loop value (a division by 0, the root of
  a negative number);
* every `wait until` and `while` has a limit, and every loop at most 1000 values.

Warnings:

| Warning | What it means |
|---|---|
| *The node "…" is offline: … can't be set until it is back.* | The sequence can run, but fails when it reaches a line that sets that output while the node is still away. |
| *"q" is also a channel (…). Inside this loop, q means the loop value.* | Rename the loop variable if you meant the channel. |
| *wait until steady waits for the airspeed controller, but here the sequence holds fan power* | After `set fan to …` there is no airspeed to be steady: use `set airspeed to …` first, or wait a time. |
| *At the end, outputs are set at once: the ramp is left out.* | A ramp in `at end` is set as a step. |
| *The check can't try every combination of the loop values …* | Very many loops in one value: the rest is checked while it runs. |
| *The sequence is too large to plan in full* | Its length and timeline are estimates; it can still run. |

**The plan.** The check also runs the sequence on a model of the tunnel: the estimated
length (*About 4 min*), the number of captures per table, and the **Timeline**. A `wait until
steady` counts as about 8 s once the airspeed is there, a `wait until` and a `while` as
their limits, and a condition on a measured value as false.

## Problems while it runs {#run-errors}

Some things can only be known while the sequence runs. Each ends it as **failed**, with the
message and the line:

* a channel in a condition has no fresh value;
* a node does not answer within 2 s, or an output's node went offline;
* the airspeed controller stopped the fan by itself (no airflow, too fast, signal lost);
* the maximum airspeed was lowered below the sequence's target;
* a ramp of an output whose position is not known (set it with a step first);
* a `wait until` limit passed;
* the run took longer than 24 h, or a table reached 10 000 rows;
* a motor's node went offline, restarted, or its failsafe stopped the motor.
