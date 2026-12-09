import math

import pytest

from windtunnel.formula import Formula, FormulaError
from windtunnel.physics import (
    LEGACY_AIRSPEED_POINTS,
    AirspeedCalibration,
    air_density,
    airspeed,
    fit_polynomial,
)
from windtunnel.sim.plant import Plant
from windtunnel.units import factor, infer, same_quantity, show_units, units_like


def test_legacy_fit_matches_documented_coefficients():
    c = fit_polynomial(LEGACY_AIRSPEED_POINTS + [(0.0, 0.0)], degree=2)
    assert c[0] == 0.0
    assert c[1] == pytest.approx(19.516, abs=0.01)
    assert c[2] == pytest.approx(-0.14052, abs=0.001)


def test_airspeed_from_calibration_points_within_documented_accuracy():
    cal = AirspeedCalibration()
    rho = 1.2
    for s, ref in LEGACY_AIRSPEED_POINTS:
        v_ref = math.sqrt(2 * ref / rho)
        if v_ref >= 3:
            assert abs(airspeed(cal.dp(s), rho) - v_ref) < 0.37


def test_density_and_sign():
    assert air_density(1013.25, 15) == pytest.approx(1.225, abs=0.001)
    assert airspeed(-10, 1.2) < 0


def test_moist_air_is_lighter():
    """With a humidity sensor (D59): 20 °C, 1013.25 hPa, 50 % is about 1.1988 kg/m³ (dry: 1.2041)."""
    assert air_density(1013.25, 20, 50) == pytest.approx(1.1988, abs=0.0005)
    assert air_density(1013.25, 20, 0) == pytest.approx(air_density(1013.25, 20))
    assert air_density(1013.25, 20, 140) == air_density(1013.25, 20, 100)  # a reading above 100 % counts as 100 %


def test_formula_basics():
    f = Formula("lift / (q * area)")
    assert f.names == ["area", "lift", "q"]
    assert f.evaluate({"lift": 2.0, "q": 100.0, "area": 0.02}) == pytest.approx(1.0)
    assert f.evaluate({"lift": 2.0, "q": None, "area": 0.02}) is None
    assert Formula("2^3^2").evaluate({}) == 512
    assert Formula("-sqrt(4) + max(1, 3, 2) * pi").evaluate({}) == pytest.approx(-2 + 3 * math.pi)
    assert Formula("1/x").evaluate({"x": 0.0}) is None
    # A zero right operand only matters for "/" (Codex P2: the other operators used to fail too).
    assert Formula("lift + 0").evaluate({"lift": 2.0}) == 2.0
    assert Formula("lift * drag").evaluate({"lift": 2.0, "drag": 0.0}) == 0.0
    assert Formula("lift - drag").evaluate({"lift": 2.0, "drag": 0.0}) == 2.0
    # A complex result (negative base, fractional power) is no value, not an exception (Codex P2).
    assert Formula("(-1)^0.5").evaluate({}) is None
    # ^ binds tighter than a sign, as in maths; negative exponents still work (Codex P2).
    assert Formula("-q^2").evaluate({"q": 3.0}) == -9
    assert Formula("(-q)^2").evaluate({"q": 3.0}) == 9
    assert Formula("2^-1").evaluate({}) == 0.5
    assert Formula("-2^-2*4").evaluate({}) == -1
    assert Formula("2*-3").evaluate({}) == -6
    assert Formula("x^0.5").evaluate({"x": -4.0}) is None
    assert Formula("1e-3 * 2").evaluate({}) == pytest.approx(0.002)


@pytest.mark.parametrize("bad", ["__import__('os')", "a;b", "", "1 +", "foo(1)", "x[0]", "(1", "1 2", "sqrt()", "atan2(q)", "sin(1, 2)", "max(q)"])
def test_formula_rejects(bad):
    with pytest.raises(FormulaError):
        Formula(bad)


def test_deeply_nested_formula_is_refused_not_crashing():
    import pytest

    from windtunnel.formula import Formula, FormulaError

    with pytest.raises(FormulaError, match="nested too deeply"):
        Formula("(" * 249 + "1" + ")" * 249)
    assert Formula("((lift / (q * area)))").names == ["area", "lift", "q"]
    # a long flat sum is not nested, however many terms it has
    assert Formula("+".join(["q"] * 160)).evaluate({"q": 1.0}) == 160


def test_rpm_is_a_rotation_rate_like_hz():
    # A pulse_counter channel in rpm is the same quantity as Hz and 1/s, 60 rpm to the hertz.
    assert same_quantity("rpm", "Hz") and same_quantity("rpm", "1/s")
    assert factor("rpm", "Hz") == pytest.approx(1 / 60)
    assert factor("Hz", "rpm") == pytest.approx(60)
    assert {"Hz", "1/s"} <= set(show_units("rpm")) and show_units("rpm")[0] == "rpm"
    assert "rpm" in show_units("Hz") and "rpm" in units_like("1/s")
    # Values compute as stored: fan / 60 is still counted in rpm, a rotation rate (1/s)
    found = infer(Formula("fan / 60"), {"fan": "rpm"})
    assert found.quantity == "1/s" and found.unit == "rpm"
    # ... so it can be labelled in 1/s or Hz, and a speed of rotation times a length is a speed.
    assert "1/s" in units_like(found.unit) and "Hz" in units_like(found.unit)
    assert infer(Formula("fan * 0.1"), {"fan": "rpm"}).quantity == "1/s"
    assert infer(Formula("fan / 60 * r"), {"fan": "rpm", "r": "m"}).quantity == "m/s"


def test_simulated_pulse_counter_follows_the_fan():
    from windtunnel.sim.nodes import SimNode

    node = SimNode("aoa", "ws://unused", "t", Plant(), "000001")
    node.config = {"components": [{"id": "fan", "driver": "pulse_counter", "pins": {"pin": 27}}]}
    assert node.rates(node.config["components"][0]) == {"rpm": 10.0}
    assert dict(node.read_all()) == {"fan.rpm": 0.0}  # standing still
    node.plant.drive = 100
    assert dict(node.read_all())["fan.rpm"] == pytest.approx(1500, rel=0.02)
    node.plant.drive = 40
    assert dict(node.read_all())["fan.rpm"] == pytest.approx(600, rel=0.02)
