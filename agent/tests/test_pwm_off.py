"""ansible/roles/app/files/pwm-off: resolves pwm_chip = "auto" to the RP1 PWM (Codex P1 on PR #1)."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "ansible" / "roles" / "app" / "files" / "pwm-off"


class PwmOffTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.cls = self.tmp / "class"
        self.cls.mkdir()
        self.rp1 = self._chip("devices/platform/axi/1000120000.pcie/1f00098000.pwm/pwm/pwmchip2", "pwmchip2")
        self.other = self._chip("devices/other/pwmchip0", "pwmchip0")

    def _chip(self, real, name):
        ch = self.tmp / real / "pwm0"
        ch.mkdir(parents=True)
        (ch / "duty_cycle").write_text("500000")
        (ch / "enable").write_text("1")
        os.symlink(self.tmp / real, self.cls / name)
        return ch

    def run_script(self, toml_text):
        cfg = self.tmp / "config.toml"
        if toml_text is not None:
            cfg.write_text(toml_text)
        env = {**os.environ, "WT_PWM_SYSFS": str(self.cls)}
        return subprocess.run([sys.executable, str(SCRIPT), str(cfg)], env=env, capture_output=True, text=True, check=False)

    def test_auto_switches_off_the_rp1_chip_only(self):
        r = self.run_script('[fan]\npwm_chip = "auto"\npwm_channel = 0\n')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.rp1 / "duty_cycle").read_text(), "0")
        self.assertEqual((self.rp1 / "enable").read_text(), "0")
        self.assertEqual((self.other / "duty_cycle").read_text(), "500000")

    def test_missing_config_falls_back_to_rp1(self):
        r = self.run_script(None)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.rp1 / "duty_cycle").read_text(), "0")

    def test_explicit_chip_number(self):
        r = self.run_script("[fan]\npwm_chip = 0\n")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.other / "duty_cycle").read_text(), "0")


if __name__ == "__main__":
    unittest.main()
