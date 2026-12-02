# Airspeed sensor calibration (SDP811 on the pitot tube)

## Why a calibration is needed

The Sensirion SDP8xx sensors are **thermal flow-through** sensors: a tiny
amount of air flows through the sensor between its two ports. In a pitot-tube
setup with connecting tubes, that flow causes a pressure drop along the tubes,
so the sensor only "sees" part of the real pitot pressure. In this tunnel the
SDP811 reads roughly **1/18 of the real dynamic pressure**.

The ratio depends on the **tubing** (length, inner diameter, fittings).
**If the tubes or the pitot tube are changed, the calibration must be
redone.**

The calibration was made against a handheld **PCE-PDA** differential-pressure
meter by stepping the fan power from 5 % to 100 % and noting both readings.

* Raw data: [`data/sdp811-calibration.csv`](data/sdp811-calibration.csv)
* Original spreadsheet: [`data/Windkanal_Sensirion_Kalibration.xlsx`](data/Windkanal_Sensirion_Kalibration.xlsx)

> **Measurement setup:**
> * The reference was a **separate handheld PCE-PDA** with its **own Prandtl tube**, placed next to the tunnel's Prandtl tube. The two did not share a tube, so differences in position and flow add some scatter to the calibration.
> * The PCE-PDA values are in **Pa**, consistent with 240 Pa ≈ 20 m/s.
> * The "Sensirion" column is the SDP811 output as shown by the old software, presumably Pa.
> * "Fan power %" is the old UI setting, passed through the uncalibrated PWM→0‑10 V module. It is only a rough indication of the drive setpoint.

## Data

| Fan power % | PCE-PDA (reference) | SDP811 | ratio | airspeed from reference (ρ = 1.2) |
|---:|---:|---:|---:|---:|
| 5 | 0 | 0 | – | 0.0 m/s |
| 10 | 0.2 | 0.03 | 6.7 | 0.6 |
| 15 | 2 | 0.12 | 16.7 | 1.8 |
| 20 | 5.9 | 0.33 | 17.9 | 3.1 |
| 25 | 12 | 0.59 | 20.3 | 4.5 |
| 30 | 20 | 0.98 | 20.4 | 5.8 |
| 35 | 33 | 1.55 | 21.3 | 7.4 |
| 40 | 46 | 2.43 | 18.9 | 8.8 |
| 45 | 60 | 3.19 | 18.8 | 10.0 |
| 50 | 80 | 4.29 | 18.6 | 11.5 |
| 55 | 100 | 5.2 | 19.2 | 12.9 |
| 60 | 120 | 6.52 | 18.4 | 14.1 |
| 65 | 142 | 7.8 | 18.2 | 15.4 |
| 70 | 170 | 9.35 | 18.2 | 16.8 |
| 75 | 195 | 10.75 | 18.1 | 18.0 |
| 80 | 223 | 12.5 | 17.8 | 19.3 |
| 85–100 | 240 | 13.7 | 17.5 | 20.0 |

## Fits

The fits use the 17 distinct points (5–85 %), with Δp_ref in Pa as a function
of the SDP811 reading `s`. The airspeed errors are computed with ρ = 1.2 kg/m³.

| Model | max Δp error | max airspeed error (all) | max airspeed error (v ≥ 3 m/s) |
|---|---:|---:|---:|
| Old spreadsheet: `17.5 · s` | 9.0 Pa | 0.69 m/s | 0.69 m/s |
| Least squares through origin: `18.02 · s` | 6.9 Pa | 0.59 m/s | 0.59 m/s |
| **Quadratic through origin: `19.516 · s − 0.14052 · s²`** | **3.1 Pa** | **0.41 m/s** | **0.36 m/s** |
| Free quadratic / cubic | 3.0 Pa | 0.65 m/s | 0.34 m/s |
| Power law | 43 Pa | 1.7 m/s | 1.7 m/s |

**Recommendation:** use the quadratic through the origin as the default
calibration:

```
Δp_true [Pa] = 19.516 · s − 0.14052 · s²        (s = SDP811 reading, valid for s ≤ 13.7)
v [m/s]      = sqrt( 2 · Δp_true / ρ ),   ρ = p_abs / (287.05 · T)
```

Implementation notes for the rewrite:

* The calibration is **configurable data, not code**. Store the coefficients and the measurement points, together with the date and the tubing setup.
* Offer a **calibration wizard in the UI**:
  1. Step the fan through a set of points.
  2. At each point, enter the reference reading.
  3. The backend fits the polynomial, shows the residuals, and saves the result with a timestamp.
* Below about 2–3 m/s a pitot tube is inherently poor: 2 Pa ≈ 1.8 m/s, and the data there are sparse. The UI should show low airspeeds as "low-confidence", and the controller should not be tuned on them.
* The old firmware already supported a cubic correction polynomial on the node (`cal_a…cal_d`, never used by the app). In the rewrite the node sends the raw sensor value and the **Pi applies the calibration**. That keeps one source of truth and makes the calibration easy to redo without reflashing.
* Air density: if no absolute-pressure sensor is fitted, use a configured ambient pressure (≈ 1013 hPa less the altitude correction for Graz, about 350 m), together with the SDP's temperature reading.

## Side findings from this data

1. **The tunnel saturates at about 85 % fan power**, at about 240 Pa or **20 m/s**. 85, 90, 95 and 100 % give identical readings. There are three likely causes:
   * the drive's current limit (lamp 23 "Stromgrenze erreicht"; see [drive-controller.md](drive-controller.md));
   * the maximum armature voltage;
   * the PWM→0‑10 V module reaching 10 V before 100 % duty (its output is set with a potentiometer).

   One multimeter measurement at the BNC input at 85 % and 100 % would tell which. The consequences:
   * the old UI's 0–30 m/s range is unreachable; **about 20 m/s is the practical maximum**;
   * PID anti-windup must cope with long saturation.
2. **This gives only a rough static plant map** (fan power → airspeed):
   * There is a dead band below about 8 %.
   * Above about 20 % it looks roughly linear, at about 0.27 m/s per %.

   The power axis went through the uncalibrated PWM module, and the cabinet's control mode is unknown, so **the controller must not depend on this map**. It is useful as a plausibility check ("fan at 60 % but airspeed reads 2 m/s" means a sensor fault) and as a possible initial feedforward guess, to be re-identified on site.
3. A membrane-type differential pressure sensor has no flow-through error and would not need this correction. Examples are the MS4525DO used on drone pitot tubes, or the XGZP6847A on the old "alternative parts" list; mind their resolution at low Pa. This could be a later upgrade. The node protocol should not assume a particular sensor.
