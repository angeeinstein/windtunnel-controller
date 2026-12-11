# Sequences (D63)

A sequence is a small program that drives the tunnel: the airspeed or fan power, the angle of
attack and any node output, with waits, loops and conditions, and `capture` lines that write
measurement points into results tables. It is written in a MATLAB-like language and edited
either as blocks (touch) or as code; both are the same program. The clickable mockup the owner
accepted is the reference for the screens:
[Sequences mockup](https://claude.ai/artifact/WLu2BKkPkh8WbNCDbjjWYx).

This replaces the old sequences (a list of airspeed holds and ramps). There is one form only.

## The language

One statement per line. `%` starts a comment (to the end of the line). Blocks end with `end`.
Names are case-sensitive. Numbers are plain (`40`, `-4`, `2.5`, `1e-3`): percentages are written
without `%`, which starts a comment, as in MATLAB. Limits that keep the server quick whatever is
typed: a line has at most 300 characters (its comment not counted), blocks go at most 20 deep, a
value or condition has at most 200 numbers, names and signs, and numbers above 10^15 are refused.
Times (waits, ramps, limits) are at least 0.1 s: the runner works in steps of 0.1 s. A capture takes
1 s to 10 min; a wait is at most 2 h, a ramp and the limit of a `wait until` or `while` at most 1 h.

```matlab
% Polar at three speeds
for v = [10 15 20]
    set airspeed to v over 10 s     % ramp from the current value
    wait until steady
    for a = -4:2:12
        set aoa to a                 % a step
        wait 3 s
        capture 10 s as "polar"
    end
    if tair > 35
        stop "Air too warm"
    end
end
at end
    set light to off
end
```

| Statement | Meaning |
|---|---|
| `set <out> to <expr>` | A step: the output goes to the value at once (a node output at its own rate limit). |
| `set <out> to <expr> over <n> s\|min` | A ramp from the current value, taking that long. |
| `set <out> to <expr> at <n> <unit> per s` | A ramp at that rate (`m/s`, `deg`/`°`; a percentage without a unit, `at 5 per s`, as `%` starts a comment). |
| `wait <n> s\|min` | Waits. |
| `wait until steady` | Until the airspeed controller reports steady; at most 2 min unless `(max …)` says otherwise. Only while the airspeed is controlled. |
| `wait until <cond> (max <n> s\|min)` | Until the condition is true. The limit is required. When a limit of a `wait until` passes first, the sequence ends as failed, saying so. |
| `capture <n> s\|min as "<table>"` | Averages every measured channel over that time and adds one row to the results table (below). |
| `mark "<text>"` | A marker in the recording (an event `sequence.mark`), shown on the time plots as a thin line with its text in the readout (`GET /api/marks`, and the `sequence.mark` event with its time `t` for live plots). |
| `stop "<text>"` / `stop` | Ends the sequence with that message, or a plain one of its own (it ends as stopped, not finished). |
| `for <var> = [a b c]` / `for <var> = a:step:b` / `for <var> = a:b` | A loop; at most 1000 values. |
| `repeat <n> times` | A loop, n ≤ 1000. |
| `while <cond> (max <n> times\|s\|min)` | A loop; the limit is required. |
| `if <cond>` … `elseif <cond>` … `else` … `end` | Conditions. |
| `at end` … `end` | Only at the outer level, at most once, only `set` lines inside: run when the sequence ends, is stopped by `stop "…"`, by STOP or by an error (STOP: not for the airspeed or fan, which STOP has turned off). |

**Outputs** (`<out>`):
* `airspeed` (m/s): the airspeed controller's target; starts airspeed control if the fan is stopped
  or in fan-power mode. Limited to the maximum airspeed.
* `fan` (%): fan power by hand (fan-power mode). Switching between `airspeed` and `fan` inside a
  sequence is allowed (bumpless, as on the Tunnel screen).
* `aoa` (°): the output that has the AoA role (D57), if one is assigned.
* A **motor** (D64: a servo output used through an ESC) is a percentage like a level: 0 % up to its
  maximum throttle, ramps allowed (`set prop to 40 over 5 s`). The check refuses values above the
  maximum throttle, and any value above 0 % while its node's failsafe does not bring it to 0 %
  within 1 s (*Nodes → Configure → If no command arrives*).
* Every node output (`Outputs.entries()`): by its **component name** (`light`, `pump`) when only
  one output has that name, else `<component>.<channel>`; a component with several outputs uses
  `<component>.<channel>` (`light.hue`). When two nodes have a component of the same name, the
  node's alias comes first (`smoke.light`). The check names the choices when a name is ambiguous.
* Switches take `on`/`off` (or 1/0). A light (`rgb_led`) takes a brightness, `off`, `on` (100), or a colour
  word and brightness: `set light to cyan 80` (colour words: red, orange, yellow, green, cyan,
  blue, purple, magenta, white; they set hue and saturation).

**Expressions** use the formula engine (`formula.py`): numbers, `+ - * / ^`, the functions there,
`pi`, every channel by the name formulas use (its key unless renamed, as on the Channels screen:
`airspeed`, `tair`, `lift`, `cl` …), and the loop variables. Conditions add `== ~= < > <= >=`, `&&`, `||`, `~` and parentheses; `&&` and `||` stop at their
left side when it decides (as in MATLAB: `q > 0 && lift / q > 1` is false at q = 0). A loop
variable named like a channel hides it inside its loop (the check warns). A channel without a fresh value
makes a condition fail with a run error (the sequence stops: it never acts on stale data).

**Not part of the language** (each gets a plain error naming what to use instead): assignments
(`x = 3`), `break`, `continue`, `switch`, functions, `pause(3)` (use `wait 3 s`), `disp`
(use `mark`).

## The program as data

The server parses the code (`backend/windtunnel/sequence_lang.py`) into a program tree, checks
it, formats it back to code and runs it. The screens never parse code themselves: they send it
to the server and get the tree and the problems back (`POST /api/sequences/check`), and the block
editor edits the tree and asks the server for the code (same endpoint, with `program`). So there is
one parser, one formatter and one checker.

```jsonc
{ "body": [ <stmt>… ], "at_end": [ <set stmt>… ], "after": [ <note>… ] }   // after: comments after the at end block (only when there are some)
// every stmt: { "id": "s12", "line": 3, "note": "trailing comment or null", ... }
{ "t": "set", "out": "airspeed", "value": "v", "mode": "step" | "over" | "rate",
  "dur": 10, "dur_unit": "s" | "min", "rate": 1, "rate_unit": "m/s" }   // value: expression text, or "on"/"off"/"cyan 80"
{ "t": "wait", "kind": "time" | "steady" | "until", "n": 3, "unit": "s" | "min", "cond": "tair < 30", "max": 2, "max_unit": "s" | "min" }
{ "t": "capture", "n": 10, "unit": "s", "table": "polar" }
{ "t": "mark" | "stop", "text": "…" }
{ "t": "for", "var": "a", "range": { "kind": "list", "values": [10, 15, 20] } | { "kind": "range", "from": -4, "step": 2, "to": 12 }, "body": [...] }
{ "t": "repeat", "n": 3, "body": [...] }
{ "t": "while", "cond": "…", "max": 10, "max_unit": "times" | "s" | "min", "body": [...] }
{ "t": "if", "branches": [ { "cond": "…", "body": [...] } ], "else": [...] | null }
{ "t": "note", "text": "a comment on its own line" }
```

Formatting is canonical (4-space indent, one space around operators, comments kept), and
`parse(format(p)) == p` for every program the parser returns (a tested property). `id`s are kept
by the block editor so a selection survives a round trip; the server makes new ones where missing.
A trailing `;` is dropped and single quotes are read as double quotes (MATLAB habits). A comment on
an `else`, `elseif` or `at end` line becomes the first line of that block, one on an `end` line
the line after the block.

## The check

`check(program, context)` returns problems `{line, id, severity: "error" | "warning", message,
token, syntax}` in plain words (`syntax: true`: the line could not be read and is missing from the
tree, so the block editor must not replace the code), and a plan. Errors block saving as runnable and running; a sequence with
errors can still be saved (as a draft) so work is not lost. Checked:
* syntax (each with an example of the right form, and "did you mean …" for unknown words);
* unknown or ambiguous output and channel names (with the nearest names);
* units: `over` takes s/min, `at … per s` the output's unit; a switch takes on/off; a rate so slow that
  a ramp across the output's range would take over 1 h (the runner fails such a ramp too);
* values against each output's limits, also through loop values (`for v = [10 40]` with a
  25 m/s maximum names the value), and the airspeed against the maximum airspeed; a switch takes
  0 or 1 for every loop value. Above 5000 combinations of loop values, each variable is tried at
  evenly spread values, its lowest and highest included; when even that is too many (more than
  12 loop variables in one value), the first 5000 are tried and a warning says the rest is checked
  while it runs;
* values and conditions made of numbers and loop values only that can't be worked out (a division
  by 0, the root of a negative number), naming the loop value;
* every `wait until` and `while` has a limit; loops at most 1000 values;
* `wait until steady` while the sequence holds fan power, not an airspeed (warning);
* warnings: an output's node is offline; a loop variable named like a channel; nothing captured
  into a table that results are expected from (none).

The **plan** is a dry run on the program with the tunnel's model (the airspeed follows the ramp
rate, `wait until steady` counts as an estimate of 8 s, a `wait until` as its limit, `while` as its
limit): the estimated duration (with `estimated: true` when it contains estimates), the number of
captures per table, the outputs used, and per output a list of spans `{t0, t1, from, to, kind:
"step" | "ramp" | "hold" | "estimate", id}` for the timeline (`spans` by output name, `lanes`
{unit, kind, min, max} per output, `marks` [{t, text, id}]). It is capped at 4 h of plan and 5000
spans (`truncated: true`). A condition on measured values counts as false; a loop round that takes
no time takes one tick (0.1 s), in the plan as when running.

## Running

One sequence runs at a time, in the backend (`SequenceRunner`, an async interpreter ticking at
10 Hz). Starting needs a check without errors against the current setup (the maximum airspeed and
the outputs as they are now), the fan stopped or under the operator (it takes over like today), and
no other program or the tuning running (checked again after the check, which runs in a thread;
while a sequence is starting, the tuning, updates and node updates are refused as while it runs). It starts a run (`Sequence · <name>`) as today; `mark` lines
and each `capture` become events in the run.

* `set airspeed/fan` sets the controller's target/manual value (a ramp: the server moves the
  target at 10 Hz, limited by the controller's own ramp rate). Node outputs are set through
  `Outputs.set`; a ramp is sent at 5 Hz and stored as the output's value only at its end (no
  database write per step; the AoA it moves too). A ramp starts where the output is: when that is
  not known (never set, and the node reports no value), the sequence fails instead of jumping.
* A run error (a stale channel in a condition, an output gone offline, a node that does not answer
  within 2 s, the controller stopping on its own: no airflow, overspeed; the maximum airspeed
  lowered below the sequence's target; a run longer than 24 h; a results table with 10 000 rows
  in one run) ends the sequence as `failed` with the message and the line. A line of `at end` that
  fails makes a finished sequence `failed` too.
* **STOP** (anywhere) or the sequence's Stop ends the sequence as `stopped`: Stop turns the fan
  off at once, before anything else (also when a node hangs), unless the operator has taken it over; then `at end` runs (without
  airspeed/fan). A sequence that does not end within 5 s of Stop is cancelled and closed.
* A **takeover by hand** (another mode chosen, or the airspeed/fan target changed on the Tunnel
  screen) also ends it as `stopped`, but the fan stays as the operator just set it: they hold it
  now, and turning it off under them would surprise them. `at end` still runs, without its
  airspeed/fan lines. A takeover noticed only at the end (after a node that did not answer, or
  before the sequence's Stop) leaves the fan to the operator just the same. Motors still go to
  0 %: the operator took over the fan, not them.
* At every other end (finished, failed, a `stop "…"` line, STOP or Stop) the fan turns off; then
  `at end`. Other outputs keep their last value unless `at end` sets them.
* At every end, a takeover too, every **motor** (D64) goes to 0 %, before `at end` (which can't set
  motors). When the node of a motor the sequence has set goes offline (its failsafe stops the
  motor), connects again (a dropped link, a reboot: the motor was set to 0 %), or reports that its
  failsafe stopped the motor (commands came late), the sequence fails at once, so no results are
  recorded with a throttle the motor no longer has (“The node “…” went offline: its failsafe stops
  its motor.” / “… connected again: its motor was stopped.” / “… stopped its motor: no command
  arrived in time (its failsafe).”).
* A motor the sequence has set is the sequence's: its **Stop** on a screen (0 %) stops the sequence
  (“Stopped: the motor … was stopped by hand.”); a throttle above 0 % set by hand is refused
  (409 `running`) while the sequence runs.
* **Pause** freezes the program: no line starts, no condition is tested, waits stop counting, ramps
  hold where they are; the tunnel keeps its state, and STOP, Stop and a takeover still end it. A
  pause during a capture discards it: it starts again when the sequence goes on, so its times and
  its values agree. **Skip wait** ends the current `wait` early (not while paused). Both are
  recorded as events.
* After a backend restart a sequence that was running is closed as `stopped` (as today).

Status (in `GET /api/sequences` and the live state, 1 Hz and on change): `{id, name, state:
"running" | "paused", line, stmt_id, loops: [{var, value, index, count}], elapsed_s, left_s,
estimated, doing: "Ramping airspeed to 15.0 m/s", started, run_id}`. Events: `sequence.started`,
`sequence.ended {id, name, outcome: "finished" | "stopped" | "failed", message, line, run_id}`,
`results.changed {run_id, sequence_id, table, row}`, `sequence.mark`, `sequences.changed` (saved or
deleted).

## Results tables

`capture n s as "t"` adds a row to table `t` of this sequence run:
* `t`: the capture's middle time; `vars`: the loop variables; `set`: the current value of every
  output the sequence has set (`airspeed`, `aoa`, …);
* for every **measured and derived channel with a fresh value** during the capture: its mean,
  standard deviation and sample count (`{"lift": [mean, std, n]}`), with the unit kept per column.
  Samples count by when they were measured, inside the capture's time; the capture waits up to 1 s
  for samples measured before its end that arrive late (a node's batch).

Stored in the database (new table `results(id, run_id, sequence_id, sequence, tbl, t, row JSON)`,
the sequence's name kept; row `{t, t0, t1, vars, set, values, units: {vars, set, values}}`; one row per
capture, append-only, never changed or deleted by the program: they are measurements).
`GET /api/sequences/results?run=<id>` lists a run's tables with their columns and rows (each column
`{key, name, group: "vars" | "set" | "values", unit}`; keys never collide: a loop variable called
like a channel is `<name>_loop`, a value set `set_<name>`);
`GET /api/sequences/results/export?run=<id>&table=<t>` gives CSV (one column per value, each followed by
its `_std` (standard deviation, same unit) and `_n` (number of samples, no unit) columns; `t` in s from the run's start; text cells never start like a formula; a second header line with the units: MATLAB reads it
with `readtable(file, "VariableUnitsLine", 2)`). The results
screen plots any two columns, one line per value of the outer loop variable, with presets
C_L vs α, C_D vs α, C_L vs C_D (drag polar) and lift vs α when those columns exist.

## API

| Endpoint | |
|---|---|
| `GET /api/sequences` | `{sequences: [{id, name, code, updated, runnable, duration_s, estimated, outputs, last_run, offline}], status}`; `last_run` `{run_id, started, ended, outcome, message, line}`, `offline` the offline nodes it uses. |
| 🔒 `POST /api/sequences {name, code}` / 🔒 `PUT /api/sequences/{id} {name, code}` | Saves (also with errors, as a draft: `runnable: false`). Name 1–80 characters, unique. Code at most 20 000 characters. A running sequence (or one starting) can't be changed: 409 `running`, “Stop the sequence to change it.” (the runner keeps the program it started with). |
| 🔒 `DELETE /api/sequences/{id}` | Deletes the sequence; its results stay (with the sequence's name). |
| `GET /api/sequences/names` | The names code uses, exactly as the check resolves them (for the block editor's pickers): `{outputs: [{name, key, label, kind, unit, min, max, node, node_name, online, builtin}], channels: [{name, key, unit}], reserved}`. `name` is how code must write the output; `builtin`: the tunnel's airspeed and fan; `reserved`: names the tunnel keeps (`airspeed`, `fan`, and `aoa` while an output is chosen for the angle of attack). |
| `POST /api/sequences/check {code} \| {program}` | → `{code, formatted, program, problems, plan}` (no PIN; nothing saved). `code`: the code sent, or the program written as code; lines and problems refer to it. `formatted`: its canonical form, `null` while a line can't be read. Checks run one at a time on their own thread; one that waits over 10 s for the others gets 503 `check_busy` (“try again in a moment”). One check and its plan do a bounded amount of work: a sequence too large for it is checked and planned in part, with a warning (never an error: it can still run). |
| `POST /api/sequences/{id}/start` | 409 `cannot_start` with the first error, or what is busy; also when STOP or Stop came while it was being checked (it then never starts). |
| `POST /api/sequences/pause {paused}` · `POST /api/sequences/skip-wait` · `POST /api/sequences/stop` | |
| `GET /api/sequences/results?run=` · `GET /api/sequences/results/runs?sequence=` · `GET …/export` | Results (above); the list of runs that have results, of one sequence or (without `sequence`) all: `{runs: [{run_id, run, sequence_id, sequence, t0, t1, tables: [{name, rows}]}]}`. |

Starting, pausing and stopping need no PIN (as today: operating the tunnel); editing does.

## Old sequences

The database migration removes the old list-of-steps sequences (the owner decided nothing from
the test installs needs keeping) and adds the samples (a polar at three speeds, a speed sweep and
smoke visualisation) to every database.

## Screens

As in the mockup (Sequences tab): the list (name, estimated length, last run, outputs used, a
warning when a node is offline; New, Duplicate, Run, Results); the editor with Blocks | Code,
undo/redo, and the side panel Check | Timeline | At the end; the running view (current line or
block, loop counters, progress, time left, live values, timeline with a playhead, Pause, Skip wait,
STOP); the results view (table filling live, plot with presets and free axes, Export CSV). On the
kiosk (800 × 480) the editor's title and toolbar share one row.
