"""Unit tests for the agent: python3 -m unittest discover -s agent/tests

They need no root, no systemd and no NetworkManager: commands that would change the
machine are replaced by fakes, and jobs run as plain processes.
"""

import importlib.util
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("windtunnel_agent", os.path.join(HERE, "..", "windtunnel_agent.py"))
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


class AgentTest(unittest.TestCase):
    """Each test gets its own state directory, data directory and checkout."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wt-agent-test-")
        self.state = os.path.join(self.tmp, "state")
        self.data = os.path.join(self.tmp, "data")
        self.firmware = os.path.join(self.tmp, "firmware")
        self.checkout = os.path.join(self.tmp, "checkout")
        for path in (self.state, self.data, self.firmware, self.checkout):
            os.makedirs(path)
        # Job processes read their settings from the environment.
        self.env = mock.patch.dict(os.environ, {"WT_AGENT_STATE": self.state, "WT_CHECKOUT": self.checkout})
        self.env.start()
        self.patches = [
            mock.patch.object(agent, "STATE", self.state),
            mock.patch.object(agent, "DATA_DIR", self.data),
            mock.patch.object(agent, "FIRMWARE_DIR", self.firmware),
            # Files in the data folder must belong to the backend: here, to whoever runs the tests.
            mock.patch.object(agent, "app_uid", os.getuid),
            mock.patch.object(agent, "CHECKOUT", self.checkout),
            mock.patch.object(agent, "ADMIN_USER", "root"),
            mock.patch.object(agent, "systemd_available", lambda: False),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in self.patches:
            patch.stop()
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def request(self, action, args=None):
        return json.loads(agent.respond(json.dumps({"action": action, "args": args or {}}).encode()))

    def write(self, path, data=b"\0" * 16):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as file:
            file.write(data)
        return path

    def wait_for_job(self, job_id, seconds=20):
        deadline = time.time() + seconds
        while time.time() < deadline:
            status = self.request("job.status", {"job": job_id})["result"]
            if status["state"] != "running":
                return status
            time.sleep(0.1)
        self.fail(f"job {job_id} did not finish")


class ProtocolTest(AgentTest):
    def test_ping(self):
        reply = self.request("ping")
        self.assertTrue(reply["ok"])
        self.assertEqual(reply["result"]["version"], agent.VERSION)

    def test_bad_requests(self):
        cases = [
            (b"not json\n", "not valid JSON"),
            (b"[1, 2]\n", "JSON object"),
            (b'{"action": "nope"}\n', "unknown action"),
            (b'{"action": "ping", "extra": 1}\n', "unknown field"),
            (b'{"action": "ping", "args": []}\n', "args must be"),
            (b'{"action": "ping", "args": {"x": 1}}\n', "unknown argument"),
            (b'{"action": "uplink.forget", "args": {}}\n', "missing argument"),
            (b'\xff\xfe\n', "not valid JSON"),
        ]
        for raw, message in cases:
            with self.subTest(raw=raw):
                reply = json.loads(agent.respond(raw))
                self.assertFalse(reply["ok"])
                self.assertIn(message, reply["error"])
                self.assertIn(reply["code"], ("invalid", "not_found"))

    def test_every_action_in_the_conventions_exists(self):
        expected = {
            "ping", "update.check", "update.install", "apply", "rollback",
            "uplink.list", "uplink.join", "uplink.forget", "uplink.status",
            "ap.get", "ap.set", "ap.confirm", "usb.list", "usb.mount", "usb.eject",
            "serial.list", "serial.detect", "serial.flash", "time.status", "time.set", "system.reboot", "system.shutdown",
            "job.status", "job.log", "job.stop", "serial.monitor", "system.button", "system.button.cancel",
        }
        self.assertLessEqual(expected, set(agent.ACTIONS))

    def test_socket_round_trip(self):
        path = os.path.join(self.tmp, "agent.sock")
        with mock.patch.object(agent, "SOCKET", path), mock.patch.object(agent, "SOCKET_GROUP", "no-such-group-xyz"):
            server = agent.Server(path, agent.Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                # Without the group the socket stays owner-only.
                self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
                self.assertTrue(agent.call("ping", path=path)["ok"])
                reply = agent.call("job.status", {"job": "../../etc/passwd"}, path=path)
                self.assertEqual(reply, {"ok": False, "error": "unknown job", "code": "not_found"})
                # A request without a newline at the end and a huge one are answered too.
                with socket.socket(socket.AF_UNIX) as connection:
                    connection.connect(path)
                    connection.sendall(b"x" * (agent.REQUEST_MAX + 10) + b"\n")
                    self.assertIn(b"too large", connection.recv(1000))
            finally:
                server.shutdown()
                server.server_close()


class ValidationTest(AgentTest):
    def test_ssid(self):
        self.assertEqual(agent.ssid_arg({"ssid": "Phone hotspot"}), "Phone hotspot")
        for bad in ("", "x" * 33, "a\nb", 5, None, "ä" * 17):
            with self.subTest(bad=bad), self.assertRaises(agent.Refused):
                agent.ssid_arg({"ssid": bad})

    def test_psk(self):
        self.assertEqual(agent.psk_arg({"psk": "secret12"}), "secret12")
        self.assertEqual(agent.psk_arg({"psk": "a" * 64}), "a" * 64)
        self.assertEqual(agent.psk_arg({}, required=False), "")
        for bad in ("short", "x" * 64, " leading", "tab\there1", "ümlaut123", 12345678):
            with self.subTest(bad=bad), self.assertRaises(agent.Refused):
                agent.psk_arg({"psk": bad})

    def test_numbers(self):
        self.assertEqual(agent.int_arg({"o": "0x1000"}, "o", 0, 2**24), 0x1000)
        self.assertEqual(agent.int_arg({"o": 65536}, "o", 0, 2**24), 65536)
        for bad in (True, -1, "0x", "1e3", 2**25, 1.5, "0x1000; rm -rf /"):
            with self.subTest(bad=bad), self.assertRaises(agent.Refused):
                agent.int_arg({"o": bad}, "o", 0, 2**24)

    def test_images_only_from_the_firmware_and_the_backends_files(self):
        firmware = self.write(os.path.join(self.firmware, "1.0", "firmware.bin"))
        provisioning = self.write(os.path.join(self.data, "provisioning", "provisioning.bin"))
        for good in (firmware, provisioning):
            os.close(agent.open_image(good))
        outside = self.write(os.path.join(self.tmp, "outside.bin"))
        link = os.path.join(self.data, "link.bin")
        os.symlink(outside, link)
        # A link to a folder on the way is not followed either.
        os.symlink(self.tmp, os.path.join(self.data, "folder-link"))
        hard = os.path.join(self.data, "hard.bin")
        os.link(provisioning, hard)
        fifo = os.path.join(self.data, "fifo.bin")
        os.mkfifo(fifo)
        big = self.write(os.path.join(self.data, "big.bin"), b"")
        os.truncate(big, agent.FLASH_MAX + 1)
        for bad in (outside, link, os.path.join(self.data, "folder-link", "outside.bin"),
                    os.path.join(self.data, "..", "outside.bin"), os.path.join(self.data, ".", "big.bin"),
                    "relative.bin", os.path.join(self.data, "missing.bin"), self.data + "x/a.bin",
                    self.data + "//provisioning/provisioning.bin", hard, fifo, big, os.path.join(self.data, "provisioning")):
            with self.subTest(bad=bad), self.assertRaises(agent.Refused):
                agent.open_image(bad)

    def test_data_files_must_belong_to_the_backend(self):
        provisioning = self.write(os.path.join(self.data, "provisioning.bin"))
        with mock.patch.object(agent, "app_uid", lambda: os.getuid() + 1), self.assertRaises(agent.Refused):
            agent.open_image(provisioning)
        # The firmware folder is root's own: its files are root's.
        with mock.patch.object(agent, "app_uid", lambda: os.getuid() + 1):
            os.close(agent.open_image(self.write(os.path.join(self.firmware, "1.0", "app.bin"))))

    def test_time(self):
        with mock.patch.object(agent, "clock_synced", lambda: False):
            for bad in ("2026-12-02T10:00:00", "yesterday", "1999-01-01T00:00:00Z", 5):
                with self.subTest(bad=bad):
                    self.assertFalse(self.request("time.set", {"iso": bad})["ok"])
        with mock.patch.object(agent, "clock_synced", lambda: True):
            reply = self.request("time.set", {"iso": "2026-12-02T10:00:00+01:00"})
            self.assertEqual(reply["code"], "busy")
            self.assertEqual(self.request("time.status")["result"], {"synced": True})

    def test_clock_synced_ignores_chronys_local_reference(self):
        """`local stratum 10` makes chrony report "Normal" without any real source."""
        cases = {
            "7F7F0101,,10,1764670000.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,Normal": False,
            "00000000,,0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,Not synchronised": False,
            "C0A80001,192.168.0.1,3,1764670000.0,-0.000012,0.0,0.0,1.2,0.0,0.01,0.02,0.001,64.0,Normal": True,
        }
        for line, synced in cases.items():
            with self.subTest(line=line), mock.patch.object(agent, "run", lambda argv, line=line, **kw: (0, line + "\n")):
                self.assertIs(agent.clock_synced(), synced)

    def test_nmcli_fields(self):
        self.assertEqual(agent.nm_fields(r"My\:Net:abc:802-11-wireless:yes"),
                         ["My:Net", "abc", "802-11-wireless", "yes"])

    def test_config_values(self):
        os.makedirs(os.path.join(self.checkout, "config"))
        with open(os.path.join(self.checkout, "config", "local.yml"), "w") as file:
            file.write('wt_profile: demo\nwt_branch: "dev/next"  # testing\n')
        self.assertEqual(agent.config_value("wt_profile"), "demo")
        self.assertEqual(agent.tracked_branch(), "dev/next")
        with open(os.path.join(self.checkout, "config", "local.yml"), "w") as file:
            file.write("wt_branch: ../../evil\n")
        self.assertEqual(agent.tracked_branch(), "main")


class JobTest(AgentTest):
    def test_job_runs_and_logs(self):
        job_id = agent.job_start("test", "Test", [sys.executable, "-c", "print('hello from the job')"])
        status = self.wait_for_job(job_id)
        self.assertEqual(status["state"], "done")
        self.assertEqual(status["exit"], 0)
        self.assertIn("hello from the job", status["log_tail"])
        log = self.request("job.log", {"job": job_id, "offset": 0})["result"]
        self.assertIn("Finished.", log["text"])
        later = self.request("job.log", {"job": job_id, "offset": log["offset"]})["result"]
        self.assertEqual(later["text"], "")
        self.assertIn(job_id, [j["job"] for j in self.request("job.list")["result"]["jobs"]])

    def test_a_full_log_chunk_ends_at_a_line_break(self):
        # The backend reads the log in chunks: none ends in the middle of a line or of a character.
        os.makedirs(agent.jobs_dir(), exist_ok=True)
        job_id = "20260101-000000-test-abcd"
        lines = [f"ä line {i:03d}" for i in range(40)]
        with open(agent.job_path(job_id, ".log"), "w", encoding="utf-8") as file:
            file.write("\n".join(lines) + "\n")
        got, offset = "", 0
        with mock.patch.object(agent, "LOG_CHUNK", 50):
            while True:
                text, offset_new = agent.job_log_text(job_id, offset)
                if not text:
                    break
                self.assertTrue(text.endswith("\n"), text)
                got, offset = got + text, offset_new
        self.assertEqual(got.splitlines(), lines)

    def test_failed_job(self):
        job_id = agent.job_start("test", "Test", [sys.executable, "-c", "raise SystemExit(3)"])
        status = self.wait_for_job(job_id)
        self.assertEqual((status["state"], status["exit"]), ("failed", 3))

    def test_one_job_at_a_time(self):
        # A flash, for example: no update, repair, restart or second flash meanwhile.
        job_id = agent.job_start("serial-flash", "Sleep", [sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            deadline = time.time() + 10
            while not agent.job_alive(agent.job_read(job_id)) and time.time() < deadline:
                time.sleep(0.05)
            with self.assertRaises(agent.Refused) as refused:
                agent.job_start("test", "Another", [sys.executable, "-c", "pass"])
            self.assertEqual(refused.exception.code, "busy")
            for action in ("system.reboot", "system.shutdown"):
                self.assertEqual(self.request(action)["code"], "busy")
        finally:
            pid = agent.job_read(job_id).get("pid")
            if pid:
                os.kill(pid, 15)
            self.wait_for_job(job_id)

    def test_terminal_lock_blocks_system_jobs(self):
        lock = os.path.join(self.checkout, ".wt.lock")
        holder = subprocess.Popen(["flock", lock, "sleep", "30"], start_new_session=True)
        try:
            deadline = time.time() + 5
            while not agent.cli_busy() and time.time() < deadline:
                time.sleep(0.05)
            self.assertTrue(agent.cli_busy())
            with self.assertRaises(agent.Refused):
                agent.job_start("test", "Blocked", [sys.executable, "-c", "pass"])
        finally:
            # flock and its sleep (which holds the lock too).
            os.killpg(holder.pid, 9)
            holder.wait()
        # The sleep child holds the lock as well and may exit a moment after flock: wait for it.
        deadline = time.time() + 5
        while agent.cli_busy() and time.time() < deadline:
            time.sleep(0.05)
        self.assertFalse(agent.cli_busy())

    def test_cli_jobs_need_the_cli(self):
        self.assertEqual(self.request("update.install")["code"], "unavailable")
        cli = os.path.join(self.checkout, "windtunnel")
        with open(cli, "w") as file:
            file.write('#!/bin/sh\necho "cli $1 agent=$WT_AGENT"\n')
        os.chmod(cli, 0o755)
        reply = self.request("apply")
        self.assertTrue(reply["ok"], reply)
        status = self.wait_for_job(reply["result"]["job"])
        self.assertIn("cli apply agent=1", status["log_tail"])
        self.assertEqual(self.request("rollback")["code"], "not_found")

    def fake_esptool(self, script, name="esptool"):
        path = os.path.join(self.tmp, name)
        with open(path, "w") as file:
            file.write("#!/bin/sh\n" + script)
        os.chmod(path, 0o755)
        return path

    def test_serial_flash(self):
        port = "/dev/ttyUSB7"
        fake_esptool = self.fake_esptool('echo "esptool $*"\n')
        image = os.path.join(self.data, "fw.bin")
        with open(image, "wb") as file:
            file.write(b"\xe9" * 32)
        ports = [{"port": port, "by_id": None, "description": "ttyUSB7"}]
        with mock.patch.object(agent, "serial_ports", lambda: ports), mock.patch.object(agent, "ESPTOOL", fake_esptool):
            bad = [
                {"port": "/dev/ttyUSB9", "chip": "esp32", "images": [{"offset": 0x1000, "path": image}]},
                {"port": port, "chip": "esp32", "images": [{"offset": 0x1001, "path": image}]},
                {"port": port, "chip": "esp32", "images": [{"offset": 0x1000, "path": "/etc/passwd"}]},
                {"port": port, "chip": "esp32", "images": [{"offset": 0x1000, "path": image, "x": 1}]},
                {"port": port, "chip": "esp32", "images": []},
                {"port": port, "chip": "esp32", "images": [{"offset": 0x1000, "path": image}], "baud": 12345},
                {"port": port, "images": [{"offset": 0x1000, "path": image}]},
                {"port": port, "chip": "esp32; reboot", "images": [{"offset": 0x1000, "path": image}]},
                {"port": port, "chip": "auto", "images": [{"offset": 0x1000, "path": image}]},
            ]
            for args in bad:
                with self.subTest(args=args):
                    self.assertFalse(self.request("serial.flash", args)["ok"])
            reply = self.request("serial.flash", {"port": port, "chip": "esp32s3", "images": [{"offset": "0x10000", "path": image}]})
            self.assertTrue(reply["ok"], reply)
            status = self.wait_for_job(reply["result"]["job"])
        self.assertIn(f"--chip esp32s3 --port {port}", status["log_tail"])
        # esptool gets a copy in the agent's own folder, removed when the job has ended.
        copy = status["log_tail"].split("write-flash 0x10000 ")[1].split()[0]
        self.assertIn(f"--port {port} --baud 460800 write-flash 0x10000 ", status["log_tail"])
        self.assertTrue(copy.startswith(agent.flash_dir() + os.sep), copy)
        self.assertFalse(os.path.exists(os.path.dirname(copy)))
        self.assertEqual(os.listdir(agent.flash_dir()), [])

    def test_serial_monitor_reads_the_console_until_stopped(self):
        """The node's console as a job log, ended early with job.stop. The port is a FIFO and
        pyserial a small stand-in (the real one is in esptool's environment, not here)."""
        fake = os.path.join(self.tmp, "fake-serial")
        os.makedirs(fake)
        with open(os.path.join(fake, "serial.py"), "w") as file:
            file.write(
                "import os, select\n"
                "class SerialException(Exception): pass\n"
                "class Serial:\n"
                "    def open(self): self.fd = os.open(self.port, os.O_RDONLY | os.O_NONBLOCK)\n"
                "    def read(self, n):\n"
                "        ready, _, _ = select.select([self.fd], [], [], self.timeout)\n"
                "        return os.read(self.fd, n) if ready else b''\n"
                "    def __enter__(self): return self\n"
                "    def __exit__(self, *a): os.close(self.fd)\n")
        venv = os.path.join(self.tmp, "venv")
        os.makedirs(venv)
        with open(os.path.join(venv, "python"), "w") as file:
            file.write(f'#!/bin/sh\nPYTHONPATH={fake} exec {sys.executable} "$@"\n')
        os.chmod(os.path.join(venv, "python"), 0o755)
        port = os.path.join(self.tmp, "ttyACM0")
        os.mkfifo(port)
        ports = [{"port": port, "by_id": None, "description": "ttyACM0", "usb_id": "303a:1001"}]
        with mock.patch.object(agent, "serial_ports", lambda: ports), \
             mock.patch.object(agent, "known_port", lambda args: port), \
             mock.patch.object(agent, "ESPTOOL", os.path.join(venv, "esptool")):
            self.assertFalse(self.request("serial.monitor", {"port": port, "seconds": 5000})["ok"])
            self.assertFalse(self.request("serial.monitor", {"port": port, "restart": "yes"})["ok"])
            reply = self.request("serial.monitor", {"port": port, "seconds": 60})
            self.assertTrue(reply["ok"], reply)
            job_id = reply["result"]["job"]
            writer = os.open(port, os.O_WRONLY)  # waits until the reader has the port open
            try:
                os.write(writer, b"I (812) net: connecting to WiFi 'Home'\r\nW (3920) net: WiFi disc")
                os.write(writer, b"onnected (reason 201), retrying in 1000 ms\r\n")
                deadline = time.time() + 10
                while "reason 201" not in self.request("job.status", {"job": job_id})["result"]["log_tail"]:
                    self.assertLess(time.time(), deadline, "the console line did not reach the log")
                    time.sleep(0.1)
                self.assertTrue(self.request("job.stop", {"job": job_id})["ok"])
                status = self.wait_for_job(job_id)
            finally:
                os.close(writer)
        self.assertEqual(status["state"], "done", status)  # stopped, not failed
        self.assertIn("Reading the node's console.", status["log_tail"])
        self.assertIn("I (812) net: connecting to WiFi 'Home'\n", status["log_tail"])
        self.assertIn("W (3920) net: WiFi disconnected (reason 201), retrying in 1000 ms\n", status["log_tail"])

    def test_a_stop_right_after_the_start_is_not_lost(self):
        """job.stop before run-job has written its pid (fresh review): it waits for it, and
        run-job passes the stop on even if it came before the command started."""
        job_id = agent.job_start("serial-monitor", "Console", [sys.executable, "-c", "import time; time.sleep(60)"])
        started = time.time()
        self.assertTrue(self.request("job.stop", {"job": job_id})["ok"])
        status = self.wait_for_job(job_id, seconds=15)
        self.assertNotEqual(status["state"], "running")
        self.assertLess(time.time() - started, 15)

    def test_serial_monitor_waits_for_a_port_that_is_coming_back(self):
        """Right after a flash a board on its own USB may be away for a moment (Codex P2): the
        request waits for it instead of refusing, and reads it by its stable by-id name."""
        port = "/dev/ttyACM0"
        by_id = "/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_30:30:F9:19:F3:DC-if00"
        seen = {"calls": 0}

        def ports():
            seen["calls"] += 1
            return [] if seen["calls"] < 3 else [{"port": port, "by_id": by_id, "description": "x", "usb_id": "303a:1001"}]

        started = []
        with mock.patch.object(agent, "serial_ports", ports), mock.patch.object(agent, "ESPTOOL", sys.executable), \
             mock.patch.object(agent, "job_start", lambda kind, title, argv: started.append(argv) or "20260101-000000-serial-monitor-abcd"):
            reply = self.request("serial.monitor", {"port": port})
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(started[0][-3:], [by_id, "120", "0"])
        with mock.patch.object(agent, "serial_ports", lambda: []), mock.patch.object(agent, "ESPTOOL", sys.executable), \
             mock.patch.object(agent.time, "monotonic", side_effect=[0.0, 0.0, 100.0, 100.0]):
            self.assertEqual(self.request("serial.monitor", {"port": port})["code"], "not_found")

    def test_only_reading_a_console_can_be_stopped(self):
        job_id = agent.job_start("serial-flash", "Flash", [sys.executable, "-c", "pass"])
        self.wait_for_job(job_id)
        reply = self.request("job.stop", {"job": job_id})
        self.assertEqual(reply["code"], "refused", reply)

    def test_serial_detect(self):
        """The chip as the firmware names it (esptool's name, lower case, no dash)."""
        port = "/dev/ttyACM0"
        ports = [{"port": port, "by_id": None, "description": "ttyACM0"}]
        answers = self.fake_esptool('echo "esptool v5.7.0"\necho "Connected to ESP32-S3 on $4:"\necho "MAC: 00:11"\n')
        silent = self.fake_esptool('echo "A fatal error occurred: Failed to connect to Espressif device"\nexit 2\n', "esptool-silent")
        with mock.patch.object(agent, "serial_ports", lambda: ports):
            with mock.patch.object(agent, "ESPTOOL", answers):
                reply = self.request("serial.detect", {"port": port})
                self.assertEqual(reply["result"], {"chip": "esp32s3", "name": "ESP32-S3"}, reply)
                self.assertEqual(self.request("serial.detect", {"port": "/dev/ttyUSB9"})["code"], "not_found")
            with mock.patch.object(agent, "ESPTOOL", silent):
                reply = self.request("serial.detect", {"port": port})
                self.assertFalse(reply["ok"])
                self.assertIn("Failed to connect", reply["error"])

    def test_serial_flash_reads_the_image_once(self):
        """The backend swaps a checked image for a link to a root-only file after asking:
        what is flashed (and could be read back from the node) is still the checked file."""
        port = "/dev/ttyUSB7"
        go = os.path.join(self.tmp, "go")
        # Waits until the swap is done, then "flashes" (prints) what it was given.
        # (The settings area is cleared first: that call has nothing to print.)
        fake_esptool = self.fake_esptool(f'while [ ! -e {go} ]; do sleep 0.05; done\n'
                                         'case "$*" in *erase-region*) exit 0;; esac\nshift 8\ncat "$1"\n')
        secret = self.write(os.path.join(self.tmp, "shadow"), b"root-only secret")
        firmware = self.write(os.path.join(self.firmware, "1.0", "app.bin"), b"real firmware")
        provisioning = self.write(os.path.join(self.data, "provisioning.bin"), b"real provisioning")
        ports = [{"port": port, "by_id": None, "description": "ttyUSB7"}]
        with mock.patch.object(agent, "serial_ports", lambda: ports), mock.patch.object(agent, "ESPTOOL", fake_esptool):
            reply = self.request("serial.flash", {"port": port, "chip": "esp32", "images": [{"offset": 0x3A0000, "path": provisioning}]})
            self.assertTrue(reply["ok"], reply)
            os.remove(provisioning)
            os.symlink(secret, provisioning)
            open(go, "w").close()
            status = self.wait_for_job(reply["result"]["job"])
            self.assertIn("real provisioning", status["log_tail"])
            self.assertNotIn("secret", status["log_tail"])
            # A link at the time of asking is refused right away, nothing is copied.
            reply = self.request("serial.flash", {"port": port, "chip": "esp32", "images": [{"offset": 0x10000, "path": firmware},
                                                                         {"offset": 0x3A0000, "path": provisioning}]})
            self.assertFalse(reply["ok"])
            self.assertIn("links are not followed", reply["error"])
        self.assertEqual(os.listdir(agent.flash_dir()), [])


class UpdateCheckTest(AgentTest):
    def git(self, *args, cwd=None):
        subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                       env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"})

    def test_behind(self):
        origin = os.path.join(self.tmp, "origin.git")
        work = os.path.join(self.tmp, "work")
        self.git("init", "--quiet", "--bare", "--initial-branch=main", origin)
        self.git("clone", "--quiet", origin, work)
        self.git("commit", "--quiet", "--allow-empty", "-m", "first", cwd=work)
        self.git("push", "--quiet", "origin", "HEAD:main", cwd=work)
        shutil.rmtree(self.checkout)
        self.git("clone", "--quiet", origin, self.checkout)
        self.git("commit", "--quiet", "--allow-empty", "-m", "second: new things", cwd=work)
        self.git("push", "--quiet", "origin", "HEAD:main", cwd=work)
        result = self.request("update.check")["result"]
        self.assertEqual(result["behind"], 1)
        self.assertEqual(result["branch"], "main")
        self.assertFalse(result["detached"])
        self.assertIsNone(result["fetch_error"])
        self.assertEqual(result["commits"][0]["subject"], "second: new things")


class AccessPointTest(AgentTest):
    def setUp(self):
        super().setUp()
        self.ap_json = os.path.join(self.tmp, "ap.json")
        self.ap_psk = os.path.join(self.tmp, "ap_psk")
        with open(self.ap_json, "w") as file:
            json.dump({"ssid": "windtunnel", "channel": 6}, file)
        with open(self.ap_psk, "w") as file:
            file.write("oldpassphrase\n")
        self.nmcli_calls = []

        def fake_nmcli(*args, timeout=30):
            self.nmcli_calls.append(args)
            if args[:3] == ("-t", "-f", "NAME"):
                return 0, "wt-ap\n"
            return 0, ""

        for patch in (mock.patch.object(agent, "AP_SETTINGS", self.ap_json),
                      mock.patch.object(agent, "AP_PSK", self.ap_psk),
                      mock.patch.object(agent, "nmcli", fake_nmcli),
                      mock.patch.object(agent, "require_nm", lambda: None)):
            patch.start()
            self.patches.append(patch)

    def test_set_and_confirm(self):
        reply = self.request("ap.set", {"ssid": "tunnel-2", "psk": "newpassphrase", "channel": 11})
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(agent.ap_read(), {"ssid": "tunnel-2", "channel": 11, "psk": "newpassphrase"})
        self.assertIn(("connection", "up", "wt-ap"), self.nmcli_calls)
        self.assertEqual(self.request("ap.set", {"channel": 1})["code"], "busy")
        self.assertIsNotNone(self.request("ap.get")["result"]["pending"])
        self.assertTrue(self.request("ap.confirm")["ok"])
        self.assertEqual(self.request("ap.confirm")["code"], "not_found")
        self.assertEqual(agent.ap_read()["ssid"], "tunnel-2")

    def test_reverted_without_confirmation(self):
        with mock.patch.object(agent, "AP_REVERT_SECONDS", 1):
            self.assertTrue(self.request("ap.set", {"ssid": "typo"})["ok"])
            deadline = time.time() + 10
            # The revert restores the settings first and then removes the pending marker (so a
            # crash in between still reverts): wait for both.
            while (agent.ap_read()["ssid"] != "windtunnel" or os.path.exists(agent.ap_pending_path())) \
                    and time.time() < deadline:
                time.sleep(0.1)
        self.assertEqual(agent.ap_read(), {"ssid": "windtunnel", "channel": 6, "psk": "oldpassphrase"})
        self.assertIsNone(self.request("ap.get")["result"]["pending"])

    def test_invalid_settings(self):
        for args in ({}, {"channel": 36}, {"psk": "short"}, {"ssid": ""}, {"band": "a"}):
            with self.subTest(args=args):
                self.assertFalse(self.request("ap.set", args)["ok"])

    def test_late_revert_leaves_a_newer_change_alone(self):
        """A revert timer that was already waiting when ap.confirm cancelled it must not revert
        the next change, which has its own timer."""
        self.assertTrue(self.request("ap.set", {"ssid": "first"})["ok"])
        first_timer = agent.ap_pending["timer"]
        self.assertTrue(self.request("ap.confirm")["ok"])
        self.assertTrue(self.request("ap.set", {"ssid": "second"})["ok"])
        second_timer = agent.ap_pending["timer"]
        try:
            first_timer.function()  # it fires late
            self.assertEqual(agent.ap_read()["ssid"], "second")
            self.assertIsNotNone(self.request("ap.get")["result"]["pending"])
            self.assertIs(agent.ap_pending["timer"], second_timer)
            second_timer.function()  # the second change's own timer does revert it
            self.assertEqual(agent.ap_read()["ssid"], "first")
            self.assertIsNone(self.request("ap.get")["result"]["pending"])
        finally:
            second_timer.cancel()

    def test_change_pending_from_an_older_agent_is_reverted_after_a_restart(self):
        """An update restarts the agent within the 3 minutes: a pending file written by an agent
        before revert tokens (no "token") must still be reverted."""
        self.assertTrue(self.request("ap.set", {"ssid": "typo"})["ok"])
        agent.ap_pending["timer"].cancel()  # the old agent is gone
        agent.ap_pending["timer"] = None
        with open(agent.ap_pending_path()) as file:
            pending = json.load(file)
        pending.pop("token")
        pending["deadline"] = time.time() + 0.5
        with open(agent.ap_pending_path(), "w") as file:
            json.dump(pending, file)
        agent.ap_resume()
        deadline = time.time() + 10
        while (agent.ap_read()["ssid"] != "windtunnel" or os.path.exists(agent.ap_pending_path())) \
                and time.time() < deadline:
            time.sleep(0.1)
        self.assertEqual(agent.ap_read()["ssid"], "windtunnel")
        self.assertIsNone(self.request("ap.get")["result"]["pending"])


class UsbTest(AgentTest):
    def test_mount_in_its_own_scope(self):
        """ntfs-3g is a process: mounted from the agent's service it would end with the agent."""
        usb_root = os.path.join(self.tmp, "usb")
        entry = {"device": "/dev/sda1", "disk": "/dev/sda", "label": "STICK", "fstype": "ntfs", "size": 1,
                 "model": "", "mountpoint": None, "mounted_elsewhere": False, "supported": True}
        calls = []
        account = mock.Mock(pw_uid=1001, pw_gid=1001)
        with mock.patch.object(agent, "USB_ROOT", usb_root), \
                mock.patch.object(agent, "usb_entries", lambda: [entry]), \
                mock.patch.object(agent.pwd, "getpwnam", lambda name: account), \
                mock.patch.object(agent, "systemd_available", lambda: True), \
                mock.patch.object(agent, "run", lambda argv, **kw: calls.append(argv) or (0, "")):
            reply = self.request("usb.mount", {"device": "/dev/sda1"})
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(calls[0][:2], ["systemd-run", "--scope"])
        self.assertIn("ntfs-3g", calls[0])
        self.assertEqual(calls[0][-2:], ["/dev/sda1", os.path.join(usb_root, "STICK")])


class PowerButtonTest(AgentTest):
    def test_a_press_asks_a_second_one_shuts_down(self):
        d = agent.button_decision
        self.assertEqual(d(100.0, None, 99.0, 1), "ask")  # the backend called a second ago
        self.assertEqual(d(110.0, 100.0, 109.0, 1), "twice")  # pressed again within 30 s
        self.assertEqual(d(131.0, 100.0, 130.0, 1), "ask")  # the question had closed
        self.assertEqual(d(200.0, None, 180.0, 1), "alone")  # no backend for 20 s: nobody can answer
        self.assertEqual(d(100.0, None, 99.0, 0), "alone")  # no screen to show the question on

    def test_actions(self):
        powered = []
        with mock.patch.object(agent, "power", side_effect=lambda verb: powered.append(verb)):
            agent.last_contact[0] = time.monotonic()
            agent.handle({"action": "system.button", "args": {"screens": 1}})
            agent.button_press()
            state = agent.handle({"action": "system.button"})
            self.assertTrue(state["open"])
            self.assertGreater(state["left_s"], 29)
            self.assertEqual(agent.handle({"action": "system.button.cancel"}), {"open": False})
            self.assertFalse(agent.handle({"action": "system.button"})["open"])
            agent.button_press()  # asks again after a cancel
            agent.button_press()  # the second press shuts down
            self.assertEqual(powered, ["poweroff"])
            self.assertFalse(agent.handle({"action": "system.button"})["open"])
            agent.last_contact[0] = time.monotonic() - 60
            agent.button_press()  # no backend: at once
            self.assertEqual(powered, ["poweroff", "poweroff"])

    def test_a_refused_shutdown_is_reported(self):
        with mock.patch.object(agent, "power", side_effect=agent.Refused("an update is running", "busy")):
            agent.last_contact[0] = time.monotonic() - 60
            agent.button_press()  # no exception: the button thread keeps running
            self.assertEqual(agent.handle({"action": "system.button"})["refused"], "an update is running")
            agent.button["refused_at"] = time.monotonic() - 60
            self.assertIsNone(agent.handle({"action": "system.button"})["refused"])  # shown for a while


    def test_an_uplink_network_is_saved_without_the_stick(self):
        """Without the USB Wi-Fi stick the network is saved, kept off the access point's adapter,
        and not joined: NetworkManager joins it once the stick is plugged in."""
        calls = []

        def nmcli(*args, timeout=30):
            calls.append(args)
            return 0, ""

        with mock.patch.object(agent, "require_nm"), mock.patch.object(agent, "nmcli", nmcli), \
                mock.patch.object(agent, "uplink_adapters", lambda: []), \
                mock.patch.object(agent, "ap_device", lambda: "wlan0"), \
                mock.patch.object(agent, "wifi_devices", lambda: [("wlan0", "AA:BB:CC:DD:EE:FF")]), \
                mock.patch.object(agent, "wifi_profiles", lambda: []):
            res = agent.uplink_join({"ssid": "Phone hotspot", "psk": "secret123"})
        self.assertEqual((res["saved"], res["connected"]), (True, False))
        self.assertIn("stick", res["message"])
        add = next(c for c in calls if c[:2] == ("connection", "add"))
        self.assertIn("AA:BB:CC:DD:EE:FF", add)
        self.assertFalse(any("up" in c for c in calls))


if __name__ == "__main__":
    unittest.main()
