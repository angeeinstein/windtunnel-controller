#!/usr/bin/env python3
"""Wind tunnel agent: the backend's hands for the few things that need root.

Runs as root under systemd (windtunnel-agent.service) and answers on a Unix socket that
only the backend's group (wt-backend) can open (docs/spec/conventions.md, agent protocol):

  request:  one JSON line   {"action": "<name>", "args": {...}}
  response: one JSON line   {"ok": true, "result": ...}
                         or {"ok": false, "error": "<text>", "code": "<kind>"}

It offers a fixed list of actions (ACTIONS below) and nothing else. Every argument is
checked strictly, and commands are run as argument lists, never through a shell.

Long actions (update, apply, rollback, flashing a node) are jobs, one at a time: each
runs in its own transient systemd unit (windtunnel-job-<id>), so it keeps running when the
agent or the backend restart (an update restarts both). Their records and logs are kept in
/var/lib/windtunnel-agent/jobs/.

Python standard library only (the console reader, below, runs in esptool's environment for
pyserial).

  windtunnel_agent.py serve                    the service
  windtunnel_agent.py run-job <id>             one job (started by the agent via systemd-run)
  windtunnel_agent.py monitor <port> <s> <0|1> a node's console for serial.monitor (its job)
  windtunnel_agent.py call <action> [<json>]   send one request to the running agent
"""

import contextlib
import datetime
import fcntl
import glob
import grp
import json
import os
import pwd
import re
import secrets
import shlex
import shutil
import signal
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

VERSION = "1.0.0"

# Where things are; the agent role writes these to /etc/windtunnel/agent.env.
CHECKOUT = os.environ.get("WT_CHECKOUT", "")
ADMIN_USER = os.environ.get("WT_ADMIN_USER", "")
PROFILE = os.environ.get("WT_PROFILE", "tunnel")
ESPTOOL = os.environ.get("WT_ESPTOOL", "/opt/windtunnel/agent/venv/bin/esptool")
SOCKET = os.environ.get("WT_AGENT_SOCKET", "/run/windtunnel-agent/agent.sock")
SOCKET_GROUP = os.environ.get("WT_AGENT_GROUP", "wt-backend")
STATE = os.environ.get("WT_AGENT_STATE", "/var/lib/windtunnel-agent")
DATA_DIR = os.environ.get("WT_DATA_DIR", "/var/lib/windtunnel")
FIRMWARE_DIR = os.environ.get("WT_FIRMWARE_DIR", "/var/lib/windtunnel-firmware")
APP_USER = os.environ.get("WT_APP_USER", "wt-backend")
USB_ROOT = os.environ.get("WT_USB_ROOT", "/run/windtunnel/usb")
AP_SETTINGS = os.environ.get("WT_AP_SETTINGS", "/etc/windtunnel/ap.json")
AP_PSK = os.environ.get("WT_AP_PSK", "/etc/windtunnel/secrets/ap_psk")
AP = "wt-ap"  # the access point's NetworkManager connection (network role)

# The agent's settings a job process needs (where its record is, and the checkout).
JOB_SETTINGS = ("WT_CHECKOUT", "WT_ADMIN_USER", "WT_AGENT_STATE")
JOBS_KEPT = 30
AP_REVERT_SECONDS = 180
REQUEST_MAX = 64 * 1024
FLASH_MAX = 16 * 1024 * 1024  # the largest ESP32 flash
LOG_CHUNK = 256 * 1024
JOB_ID = re.compile(r"^[0-9]{8}-[0-9]{6}-[a-z][a-z-]{0,30}-[0-9a-f]{4}$")
BRANCH = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")

jobs_lock = threading.Lock()
ap_lock = threading.Lock()


class Refused(Exception):
    """A request that is understood but not done. code: invalid (bad arguments), busy
    (something else is running), not_found, unavailable (not on this machine), failed."""

    def __init__(self, message, code="invalid"):
        super().__init__(message)
        self.code = code


# ---- Helpers ------------------------------------------------------------------------------


def log(text):
    print(text, file=sys.stderr, flush=True)


def read(path, default=None):
    try:
        with open(path) as file:
            return file.read().strip()
    except OSError:
        return default


def run(argv, timeout=60, env=None):
    """Runs a command (an argument list, no shell) and returns (exit code, output)."""
    try:
        result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL,
                                env={**os.environ, "LC_ALL": "C", **(env or {})})
        return result.returncode, (result.stdout + result.stderr).strip()
    except FileNotFoundError:
        return 127, f"{argv[0]} is not installed"
    except subprocess.TimeoutExpired:
        return 124, f"{argv[0]} did not finish within {timeout} s"


def write_file(path, text, mode=0o644, group=None):
    """Writes a file whole (a temporary file renamed over it)."""
    temporary = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode), "w") as file:
        file.write(text)
    os.chmod(temporary, mode)
    if group:
        with contextlib.suppress(KeyError, OSError):
            os.chown(temporary, 0, grp.getgrnam(group).gr_gid)
    os.replace(temporary, path)


def cli():
    return os.path.join(CHECKOUT, "windtunnel")


def admin_user():
    """The account that owns the checkout (git runs as this account)."""
    if ADMIN_USER:
        return ADMIN_USER
    try:
        return pwd.getpwuid(os.stat(CHECKOUT).st_uid).pw_name
    except (OSError, KeyError):
        return "root"


def config_value(key):
    """A top-level "key: value" setting of config/local.yml (no YAML library needed)."""
    text = read(os.path.join(CHECKOUT, "config", "local.yml"), "") or ""
    match = re.search(rf"^{re.escape(key)}:[ \t]*(.*?)[ \t]*(?:#.*)?$", text, re.M)
    return match.group(1).strip().strip("\"'") if match else ""


def tracked_branch():
    branch = config_value("wt_branch") or "main"
    return branch if BRANCH.match(branch) and ".." not in branch else "main"


# ---- Argument checks ----------------------------------------------------------------------


def text_arg(args, key, pattern=None, max_length=200):
    value = args.get(key)
    if not isinstance(value, str) or not value or len(value) > max_length:
        raise Refused(f"{key} must be a text of 1 to {max_length} characters")
    if pattern and not re.fullmatch(pattern, value):
        raise Refused(f"{key} is not valid")
    return value


def int_arg(args, key, low, high, default=None):
    value = args.get(key, default)
    if isinstance(value, str) and re.fullmatch(r"0x[0-9a-fA-F]{1,8}|[0-9]{1,10}", value):
        value = int(value, 0)
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise Refused(f"{key} must be a number from {low} to {high}")
    return value


def ssid_arg(args, key="ssid"):
    value = args.get(key)
    controls = isinstance(value, str) and any(ord(c) < 32 or ord(c) == 127 for c in value)
    if not isinstance(value, str) or not 1 <= len(value.encode()) <= 32 or controls:
        raise Refused("the network name must have 1 to 32 characters (no control characters)")
    return value


def psk_arg(args, key="psk", required=True):
    value = args.get(key)
    if value in (None, "") and not required:
        return ""
    if not isinstance(value, str):
        raise Refused("the passphrase must be a text")
    if re.fullmatch(r"[0-9a-fA-F]{64}", value):
        return value
    if not 8 <= len(value) <= 63 or any(not 32 <= ord(c) <= 126 for c in value):
        raise Refused("the passphrase must have 8 to 63 characters: letters, digits, spaces and the usual signs")
    if value != value.strip():
        raise Refused("the passphrase must not start or end with a space")
    return value


def open_image(path):
    """Opens a flash image the backend names and returns its file descriptor.

    Allowed are the node firmware (FIRMWARE_DIR, which only root can change) and files the
    backend made itself in its data folder (the provisioning image). The backend can change
    its data folder at any moment, so no link is followed on the way (each folder is opened
    from the one before with O_NOFOLLOW) and the file is checked on the open descriptor:
    what is checked is exactly what is read."""
    if not isinstance(path, str) or not path.startswith("/") or "\0" in path or len(path) > 4096:
        raise Refused("image paths must be absolute")
    if path.startswith(FIRMWARE_DIR.rstrip("/") + "/"):
        root, backend_owned = FIRMWARE_DIR, False
    elif path.startswith(DATA_DIR.rstrip("/") + "/"):
        root, backend_owned = DATA_DIR, True
    else:
        raise Refused(f"images must be inside {FIRMWARE_DIR} or {DATA_DIR}")
    parts = path[len(root.rstrip("/")) + 1:].split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise Refused("image paths must be plain (no ., .. or //)")
    try:
        folder = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except FileNotFoundError:
        raise Refused(f"{root} does not exist", "not_found") from None
    try:
        for part in parts[:-1]:
            inner = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=folder)
            os.close(folder)
            folder = inner
        # O_NONBLOCK: a named pipe would otherwise block here (it is refused below).
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
    except FileNotFoundError:
        raise Refused(f"{path} does not exist", "not_found") from None
    except OSError:
        # ELOOP or ENOTDIR: a link on the way.
        raise Refused(f"{path} is not a plain file (links are not followed)") from None
    finally:
        os.close(folder)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise Refused(f"{path} is not a plain file")
        if backend_owned and (info.st_uid != app_uid() or info.st_nlink != 1):
            raise Refused(f"{path} was not made by the backend")
        if info.st_size > FLASH_MAX:
            raise Refused(f"{path} is larger than a node's flash")
    except BaseException:
        os.close(fd)
        raise
    return fd


def app_uid():
    try:
        return pwd.getpwnam(APP_USER).pw_uid
    except KeyError:
        raise Refused(f"the account {APP_USER} does not exist", "unavailable") from None


def flash_dir():
    return os.path.join(STATE, "flash")


def stage_images(images):
    """Copies each (offset, path) into a new folder only root can read, so esptool flashes
    exactly what was checked, whatever the backend changes afterwards. Returns the folder
    and the esptool arguments ("<offset> <copy>" pairs). The job removes the folder."""
    os.makedirs(flash_dir(), mode=0o700, exist_ok=True)
    folder = tempfile.mkdtemp(prefix="flash-", dir=flash_dir())
    pairs, total = [], 0
    try:
        for number, (offset, path) in enumerate(images):
            source = open_image(path)
            copy = os.path.join(folder, f"{number}-{os.path.basename(path)}")
            with open(source, "rb") as reader, open(os.open(copy, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
                                                   "wb") as writer:
                while chunk := reader.read(1024 * 1024):
                    total += len(chunk)
                    if total > FLASH_MAX:
                        raise Refused("the images together are larger than a node's flash")
                    writer.write(chunk)
            pairs += [f"0x{offset:x}", copy]
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return folder, pairs


# ---- Jobs ---------------------------------------------------------------------------------
#
# A job is <id>.json (what, when, result) and <id>.log (its output). "run-job" (this file
# run as a separate process, in its own transient unit) executes it and records the
# result, so the agent itself only starts and watches jobs.


def jobs_dir():
    return os.path.join(STATE, "jobs")


def job_path(job_id, suffix):
    if not isinstance(job_id, str) or not JOB_ID.match(job_id):
        raise Refused("unknown job", "not_found")
    return os.path.join(jobs_dir(), f"{job_id}{suffix}")


def job_write(job):
    write_file(job_path(job["id"], ".json"), json.dumps(job), mode=0o600)


def job_alive(job):
    pid = job.get("pid")
    if not pid:
        return False
    cmdline = read(f"/proc/{pid}/cmdline", "") or ""
    return "run-job" in cmdline and job["id"] in cmdline


def job_read(job_id):
    try:
        with open(job_path(job_id, ".json")) as file:
            job = json.load(file)
    except (OSError, ValueError):
        raise Refused("unknown job", "not_found") from None
    if job.get("finished") is None and not job_alive(job) and time.time() - job.get("created", 0) > 30:
        # Gone without recording a result (e.g. power cut).
        job.update(finished=time.time(), exit=-1, error="stopped unexpectedly")
        job_write(job)
        job_cleanup(job)
    return job


def job_cleanup(job):
    """Removes the job's own files (the copied flash images), once it has ended."""
    folder = job.get("cleanup")
    if folder and os.path.dirname(folder) == flash_dir():
        shutil.rmtree(folder, ignore_errors=True)


def job_state(job):
    if job.get("finished") is None:
        return "running"
    return "done" if job.get("exit") == 0 else "failed"


def job_summary(job):
    return {"job": job["id"], "kind": job["kind"], "title": job["title"], "state": job_state(job),
            "exit": job.get("exit"), "created": job.get("created"), "finished": job.get("finished")}


def jobs_all():
    result = []
    for path in sorted(glob.glob(os.path.join(jobs_dir(), "*.json")), reverse=True):
        with contextlib.suppress(Refused):
            result.append(job_read(os.path.basename(path)[:-5]))
    return result


def running_jobs():
    return [job for job in jobs_all() if job_state(job) == "running"]


def cli_busy():
    """Whether ./windtunnel holds its lock now (an update or repair started in a terminal).
    Only looks: a lock taken here for an instant is let go at once."""
    try:
        fd = os.open(os.path.join(CHECKOUT, ".wt.lock"), os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except OSError:
        return False
    finally:
        os.close(fd)
    return False


def check_free():
    """One job at a time, and nothing while ./windtunnel runs in a terminal: an update may
    restart the services or reinstall esptool, a restart would cut a flash short."""
    busy = running_jobs()
    if busy:
        raise Refused(f"“{busy[0]['title']}” is still running", "busy")
    if cli_busy():
        raise Refused("an update or repair started in a terminal (./windtunnel) is still running", "busy")


def systemd_available():
    return os.path.isdir("/run/systemd/system") and shutil.which("systemd-run") is not None


def job_start(kind, title, argv, env=None, cleanup=None):
    """Starts a job unless another one is running (check_free). Returns its id. cleanup: a
    folder in flash_dir() that is removed when the job has ended."""
    with jobs_lock:
        check_free()
        os.makedirs(jobs_dir(), mode=0o700, exist_ok=True)
        job_id = f"{time.strftime('%Y%m%d-%H%M%S')}-{kind}-{secrets.token_hex(2)}"
        job = {"id": job_id, "kind": kind, "title": title, "argv": argv, "env": env or {}, "cleanup": cleanup,
               "created": time.time(), "started": None, "finished": None, "exit": None, "pid": None}
        job_write(job)
        open(job_path(job_id, ".log"), "w").close()
        runner = [sys.executable, os.path.abspath(__file__), "run-job", job_id]
        if systemd_available():
            if shutil.which("systemd-inhibit"):
                # The power button does not shut down while a job runs, also while the agent
                # itself is restarted by it (an update): logind leaves the key alone meanwhile.
                runner = ["systemd-inhibit", "--what=handle-power-key", "--mode=block", "--who=Wind tunnel",
                          f"--why={title} is running", *runner]
            # Its own unit: survives restarts of the agent and the backend. A transient unit
            # starts with a clean environment, so the agent's settings are passed on.
            settings = [f"--setenv={key}={os.environ[key]}" for key in JOB_SETTINGS if key in os.environ]
            code, output = run(["systemd-run", "--quiet", "--collect", f"--unit=windtunnel-job-{job_id}",
                                f"--description=Wind tunnel: {title}", *settings, *runner], timeout=30)
            if code != 0:
                job.update(finished=time.time(), exit=-1, error=output)
                job_write(job)
                job_cleanup(job)
                raise Refused(f"could not start the job: {output}", "failed")
        else:
            subprocess.Popen(runner, start_new_session=True, stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    prune_jobs()
    return job_id


def prune_jobs():
    for job in jobs_all()[JOBS_KEPT:]:
        if job_state(job) == "running":
            continue
        for suffix in (".json", ".log"):
            with contextlib.suppress(OSError):
                os.remove(job_path(job["id"], suffix))


def run_job(job_id):
    """Entry point of the job process (in its transient unit)."""
    job = job_read(job_id)
    # A stop (job.stop, or systemd stopping the unit) can come at any moment, also before the
    # command has started: it is passed on to the command's process group once there is one.
    running = {"process": None, "stop": False}

    def on_term(*_):
        running["stop"] = True
        if running["process"]:
            os.killpg(running["process"].pid, signal.SIGTERM)

    signal.signal(signal.SIGTERM, on_term)
    job.update(pid=os.getpid(), started=time.time())
    job_write(job)
    env = {**os.environ, "TERM": "dumb", "LANG": "C.UTF-8", "HOME": "/root",
           "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", **job.get("env", {})}
    cwd = CHECKOUT if CHECKOUT and os.path.isdir(CHECKOUT) else "/"
    try:
        with open(job_path(job_id, ".log"), "ab", buffering=0) as output:
            output.write(f"$ {' '.join(job['argv'])}\n".encode())
            try:
                process = subprocess.Popen(job["argv"], stdin=subprocess.DEVNULL, stdout=output,
                                           stderr=subprocess.STDOUT, env=env, cwd=cwd, start_new_session=True)
            except OSError as error:
                output.write(f"{error}\nFailed.\n".encode())
                code = 127
            else:
                running["process"] = process
                if running["stop"]:
                    os.killpg(process.pid, signal.SIGTERM)
                code = process.wait()
                output.write(("\nFinished.\n" if code == 0 else f"\nFailed (exit code {code}).\n").encode())
    finally:
        job_cleanup(job)
    job = job_read(job_id)
    job.update(finished=time.time(), exit=code)
    job_write(job)
    return code


def job_log_text(job_id, offset):
    path = job_path(job_id, ".log")
    try:
        with open(path, "rb") as file:
            file.seek(offset)
            data = file.read(LOG_CHUNK)
            position = file.tell()
            # A full chunk ends at its last line break, so no line (and no UTF-8 character) is
            # cut in two; the rest comes with the next read.
            if len(data) == LOG_CHUNK and b"\n" in data:
                cut = data.rindex(b"\n") + 1
                data, position = data[:cut], offset + cut
    except OSError:
        raise Refused("unknown job", "not_found") from None
    return data.decode("utf-8", "replace"), position


def job_tail(job_id, size=4000):
    try:
        length = os.path.getsize(job_path(job_id, ".log"))
    except OSError:
        return ""
    text, _ = job_log_text(job_id, max(0, length - size))
    return text


def cli_job(kind, title, command):
    if not os.access(cli(), os.X_OK):
        raise Refused(f"{cli()} not found", "unavailable")
    return {"job": job_start(kind, title, [cli(), command], env={"WT_AGENT": "1"})}


# ---- Actions ------------------------------------------------------------------------------

ACTIONS = {}


def action(name, required=(), optional=()):
    def register(function):
        ACTIONS[name] = (function, tuple(required), tuple(optional))
        return function
    return register


def handle(request):
    """One request (already parsed JSON) → the result, or Refused."""
    if not isinstance(request, dict):
        raise Refused("the request must be a JSON object")
    extra = set(request) - {"action", "args"}
    if extra:
        raise Refused(f"unknown field in the request: {sorted(extra)[0]}")
    name = request.get("action")
    if not isinstance(name, str) or name not in ACTIONS:
        raise Refused(f"unknown action: {str(name)[:40]}", "not_found")
    function, required, optional = ACTIONS[name]
    args = request.get("args", {})
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise Refused("args must be a JSON object")
    unknown = set(args) - set(required) - set(optional)
    if unknown:
        raise Refused(f"unknown argument for {name}: {sorted(unknown)[0]}")
    missing = [key for key in required if key not in args]
    if missing:
        raise Refused(f"missing argument for {name}: {missing[0]}")
    return function(args)


@action("ping")
def ping(_args):
    return {"version": VERSION, "profile": PROFILE}


# -- Jobs --

@action("job.status", required=("job",))
def job_status(args):
    job = job_read(args["job"])
    return {**job_summary(job), "log_tail": job_tail(job["id"])}


@action("job.log", required=("job",), optional=("offset",))
def job_log(args):
    job = job_read(args["job"])
    offset = int_arg(args, "offset", 0, 2**40, default=0)
    text, position = job_log_text(job["id"], offset)
    return {"text": text, "offset": position, "state": job_state(job)}


@action("job.list")
def job_list(_args):
    return {"jobs": [job_summary(job) for job in jobs_all()[:20]]}


# -- Updates --

def git(*args, timeout=30):
    # The checkout belongs to the administrator; git refuses to read it as root otherwise.
    return run(["git", "-c", f"safe.directory={CHECKOUT}", "-C", CHECKOUT, *args], timeout=timeout)


@action("update.check")
def update_check(_args):
    """Fetches the tracked branch and lists the commits this checkout is behind."""
    if not os.path.isdir(os.path.join(CHECKOUT, ".git")):
        raise Refused(f"{CHECKOUT} is not a Git checkout", "unavailable")
    branch = tracked_branch()
    user = admin_user()
    fetch = ["git", "-C", CHECKOUT, "fetch", "--quiet", "origin", branch]
    env = None
    if user != "root" and os.geteuid() == 0:
        # As the administrator, with their Git settings (the checkout is theirs).
        home = pwd.getpwnam(user).pw_dir if user else "/"
        fetch = ["runuser", "-u", user, "--", *fetch]
        env = {"HOME": home}
    code, output = run(fetch, timeout=90, env=env)
    fetch_error = None if code == 0 else (output or "could not reach the repository (offline?)")
    current = git("symbolic-ref", "--quiet", "--short", "HEAD")[1] or None
    commit = git("rev-parse", "HEAD")[1]
    code, log_text = git("log", "--format=%H%x1f%cI%x1f%s", f"HEAD..origin/{branch}")
    commits = []
    if code == 0:
        for line in log_text.splitlines():
            parts = line.split("\x1f", 2)
            if len(parts) == 3:
                commits.append({"commit": parts[0], "date": parts[1], "subject": parts[2]})
    previous = read(os.path.join(CHECKOUT, ".wt-previous-commit")) or None
    return {"behind": len(commits) if code == 0 else None, "commits": commits[:50], "branch": branch,
            "commit": commit, "detached": current is None, "previous": previous, "fetch_error": fetch_error}


@action("update.install")
def update_install(_args):
    return cli_job("update", "Update", "update")


@action("apply")
def apply_job(_args):
    return cli_job("apply", "Repair (apply)", "apply")


@action("rollback")
def rollback_job(_args):
    if not read(os.path.join(CHECKOUT, ".wt-previous-commit")):
        raise Refused("no earlier version is remembered yet", "not_found")
    return cli_job("rollback", "Roll back", "rollback")


# -- NetworkManager --

def nmcli(*args, timeout=30):
    return run(["nmcli", *args], timeout=timeout)


def nm_fields(line):
    """Splits a line of nmcli -t output (fields separated by ':', escaped as '\\:')."""
    return [part.replace("\\:", ":").replace("\\\\", "\\") for part in re.split(r"(?<!\\):", line)]


def require_nm():
    if not shutil.which("nmcli"):
        raise Refused("NetworkManager is not installed here", "unavailable")


def wifi_devices():
    """Wi-Fi adapters: [(name, MAC address)]."""
    devices = []
    for path in sorted(glob.glob("/sys/class/net/*")):
        if os.path.isdir(os.path.join(path, "wireless")) or os.path.isdir(os.path.join(path, "phy80211")):
            devices.append((os.path.basename(path), (read(os.path.join(path, "address"), "") or "").upper()))
    return devices


def ap_device():
    """The adapter the access point is bound to (by MAC address, see the network role)."""
    code, mac = nmcli("-g", "802-11-wireless.mac-address", "connection", "show", AP)
    mac = mac.strip().replace("\\:", ":").upper()
    if code == 0 and mac:
        for name, address in wifi_devices():
            if address == mac:
                return name
    return None


def uplink_adapters():
    ap = ap_device()
    return [name for name, _ in wifi_devices() if name != ap]


def wifi_profiles():
    """Saved Wi-Fi client networks (every Wi-Fi connection except the access point)."""
    code, output = nmcli("-t", "-f", "NAME,UUID,TYPE,ACTIVE", "connection", "show")
    profiles = []
    if code != 0:
        return profiles
    for line in output.splitlines():
        name, uuid, kind, active = (nm_fields(line) + ["", "", "", ""])[:4]
        if kind != "802-11-wireless" or name == AP:
            continue
        code, ssid = nmcli("-g", "802-11-wireless.ssid", "connection", "show", uuid)
        ssid = nm_fields(ssid.strip())[0] if code == 0 and ssid.strip() else name
        profiles.append({"name": name, "uuid": uuid, "ssid": ssid, "active": active == "yes"})
    return sorted(profiles, key=lambda p: (not p["active"], p["ssid"].lower()))


@action("uplink.status")
def uplink_status(_args):
    """Which way the Pi reaches the internet: none, connected, or internet."""
    code, output = run(["ip", "-j", "-4", "route", "show", "default"], timeout=5)
    try:
        routes = json.loads(output or "[]") if code == 0 else []
    except ValueError:
        routes = []
    route = next((r for r in routes if isinstance(r, dict) and r.get("dev")), None)
    if not route:
        return {"state": "none", "device": None, "type": None, "connection": None}
    device = route["dev"]
    kind, connection = None, None
    if shutil.which("nmcli"):
        code, output = nmcli("-t", "-f", "GENERAL.TYPE,GENERAL.CONNECTION", "device", "show", device)
        for line in output.splitlines() if code == 0 else []:
            key, _, value = line.partition(":")
            if key == "GENERAL.TYPE":
                kind = value
            elif key == "GENERAL.CONNECTION":
                connection = value if value not in ("", "--") else None
    # The name lookup is not covered by create_connection's timeout: a hotspot without mobile
    # data can make it hang past the backend's 5 s wait. Both run in a thread with a deadline.
    internet = probe_internet(3.5)
    return {"state": "internet" if internet else "connected", "device": device, "type": kind,
            "connection": connection, "gateway": route.get("gateway")}


def probe_internet(deadline_s):
    """Whether github.com:443 answers within deadline_s seconds (name lookup included)."""
    result = []

    def probe():
        try:
            with socket.create_connection(("github.com", 443), timeout=deadline_s):
                result.append(True)
        except OSError:
            pass

    worker = threading.Thread(target=probe, daemon=True)
    worker.start()
    worker.join(deadline_s)
    return bool(result)


@action("uplink.list", optional=("scan",))
def uplink_list(args):
    require_nm()
    adapters = uplink_adapters()
    visible = {}
    if args.get("scan", True) is not False:
        for adapter in adapters:
            code, output = nmcli("-t", "-f", "SSID,SIGNAL,SECURITY,IN-USE", "device", "wifi", "list",
                                 "ifname", adapter, "--rescan", "auto", timeout=40)
            for line in output.splitlines() if code == 0 else []:
                ssid, strength, security, in_use = (nm_fields(line) + ["", "", "", ""])[:4]
                if not ssid:
                    continue
                entry = {"ssid": ssid, "signal": int(strength or 0), "security": security, "in_use": in_use == "*"}
                if ssid not in visible or entry["signal"] > visible[ssid]["signal"]:
                    visible[ssid] = entry
    return {"adapters": adapters, "saved": [{k: p[k] for k in ("ssid", "active")} for p in wifi_profiles()],
            "visible": sorted(visible.values(), key=lambda n: -n["signal"])}


@action("uplink.join", required=("ssid",), optional=("psk",))
def uplink_join(args):
    """Saves a Wi-Fi network for the uplink adapter (e.g. the phone hotspot) and connects.
    The UI runs on the access point, so a failed join never cuts anyone off. Without the USB
    stick it is only saved: NetworkManager joins it once the stick is plugged in."""
    require_nm()
    ssid = ssid_arg(args)
    psk = psk_arg(args, required=False)
    adapters = uplink_adapters()
    ap = ap_device()
    for profile in wifi_profiles():
        if profile["ssid"] == ssid:
            nmcli("connection", "delete", "uuid", profile["uuid"])
    name = f"uplink {ssid}"
    settings = ["connection", "add", "type", "wifi", "con-name", name, "ssid", ssid,
                "connection.autoconnect", "yes", "ipv4.method", "auto", "ipv6.method", "auto"]
    if ap:
        # Never on the access point's adapter: by its MAC address, which stays when the
        # adapters' names (wlan0, wlan1) swap between boots.
        mac = dict(wifi_devices()).get(ap)
        if mac:
            settings += ["802-11-wireless.mac-address-denylist", mac]
    if psk:
        settings += ["wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.psk", psk]
    code, output = nmcli(*settings)
    if code != 0:
        raise Refused(output or "NetworkManager did not save the network", "failed")
    if not adapters:
        return {"saved": True, "connected": False,
                "message": "no USB Wi-Fi stick: the Pi joins this network once the stick is plugged in"}
    code, output = nmcli("--wait", "45", "connection", "up", name, "ifname", adapters[0], timeout=60)
    return {"saved": True, "connected": code == 0, "message": "" if code == 0 else output}


@action("uplink.forget", required=("ssid",))
def uplink_forget(args):
    require_nm()
    ssid = ssid_arg(args)
    found = [p for p in wifi_profiles() if p["ssid"] == ssid]
    if not found:
        raise Refused(f"no saved network {ssid}", "not_found")
    for profile in found:
        code, output = nmcli("connection", "delete", "uuid", profile["uuid"])
        if code != 0:
            raise Refused(output or "NetworkManager did not delete it", "failed")
    return {"forgotten": len(found)}


# -- Access point --
#
# ap.set takes effect at once (devices on the access point drop and must join again with
# the new settings) and is reverted after AP_REVERT_SECONDS unless ap.confirm arrives, so a
# mistake cannot lock everyone out. The pending change is kept in a file, so a restart of
# the agent in between still reverts it.

ap_pending = {"timer": None}


def ap_pending_path():
    return os.path.join(STATE, "ap-pending.json")


def ap_read():
    try:
        with open(AP_SETTINGS) as file:
            stored = json.load(file)
    except (OSError, ValueError):
        stored = {}
    stored = stored if isinstance(stored, dict) else {}
    return {"ssid": str(stored.get("ssid") or "windtunnel"), "channel": int(stored.get("channel") or 6),
            "psk": read(AP_PSK, "") or ""}


def ap_put(settings):
    """Saves the settings (the network role builds the connection from these files) and
    gives them to NetworkManager; the access point restarts if it is on."""
    write_file(AP_SETTINGS, json.dumps({"ssid": settings["ssid"], "channel": settings["channel"]}) + "\n")
    write_file(AP_PSK, settings["psk"] + "\n", mode=0o640, group=SOCKET_GROUP)
    code, output = nmcli("connection", "modify", AP, "802-11-wireless.ssid", settings["ssid"],
                         "802-11-wireless.channel", str(settings["channel"]), "wifi-sec.psk", settings["psk"])
    if code != 0:
        return False, output
    code, active = nmcli("-t", "-f", "NAME", "connection", "show", "--active")
    if code == 0 and AP in active.splitlines():
        code, output = nmcli("connection", "up", AP, timeout=40)
    return code == 0, output


def ap_pending_read():
    try:
        with open(ap_pending_path()) as file:
            pending = json.load(file)
    except (OSError, ValueError):
        return None
    return pending if isinstance(pending, dict) else None


def ap_revert_later(seconds, token):
    """Reverts the change with this token. A timer that fires late (it was already waiting
    for the lock when ap.confirm cancelled it) finds another token or none, and does nothing."""
    def revert():
        with ap_lock:
            pending = ap_pending_read()
            if not pending or pending.get("token") != token:
                return
            ok, output = ap_put(pending["old"])
            log(f"ap.set not confirmed in time: previous access point settings back ({'ok' if ok else output})")
            with contextlib.suppress(OSError):
                os.remove(ap_pending_path())
            if ap_pending["timer"] is timer:
                ap_pending["timer"] = None

    timer = threading.Timer(max(1.0, seconds), revert)
    timer.daemon = True
    ap_pending["timer"] = timer
    timer.start()


def ap_resume():
    """At start: a change that was waiting for its confirmation is reverted in time."""
    pending = ap_pending_read()
    with contextlib.suppress(KeyError, TypeError, ValueError):
        # A file written by an agent before revert tokens has none: it is reverted all the same.
        ap_revert_later(float(pending["deadline"]) - time.time(), pending.get("token"))


def ap_configured():
    require_nm()
    if nmcli("-t", "connection", "show", AP)[0] != 0:
        raise Refused("this machine has no access point (profile demo, or no Wi-Fi adapter)", "unavailable")


@action("ap.get")
def ap_get(_args):
    settings = ap_read()
    active = False
    if shutil.which("nmcli"):
        code, output = nmcli("-t", "-f", "NAME", "connection", "show", "--active")
        active = code == 0 and AP in output.splitlines()
    pending = None
    with contextlib.suppress(OSError, ValueError, KeyError, TypeError), open(ap_pending_path()) as file:
        pending = {"revert_in": max(0, round(float(json.load(file)["deadline"]) - time.time()))}
    return {**settings, "active": active, "interface": ap_device() if shutil.which("nmcli") else None,
            "pending": pending}


@action("ap.set", optional=("ssid", "psk", "channel"))
def ap_set(args):
    if not args:
        raise Refused("give at least one of ssid, psk, channel")
    ap_configured()
    old = ap_read()
    new = dict(old)
    if "ssid" in args:
        new["ssid"] = ssid_arg(args)
    if "psk" in args:
        new["psk"] = psk_arg(args)
    if "channel" in args:
        # 2.4 GHz only: the ESP32 nodes have no 5 GHz.
        # 1-11: an ESP32 starts with the world-wide channel set (1-11) and may not find an
        # access point on 12 or 13 before it knows the country.
        new["channel"] = int_arg(args, "channel", 1, 11)
    with ap_lock:
        if os.path.exists(ap_pending_path()):
            raise Refused("an earlier change of the access point waits for its confirmation (ap.confirm)", "busy")
        if new == old:
            return {"changed": False}
        token = secrets.token_hex(8)
        write_file(ap_pending_path(), json.dumps({"old": old, "deadline": time.time() + AP_REVERT_SECONDS,
                                                  "token": token}), 0o600)
        ok, output = ap_put(new)
        if not ok:
            ap_put(old)
            os.remove(ap_pending_path())
            raise Refused(output or "NetworkManager did not take the new settings", "failed")
        ap_revert_later(AP_REVERT_SECONDS, token)
    return {"changed": True, "revert_in": AP_REVERT_SECONDS}


@action("ap.confirm")
def ap_confirm(_args):
    with ap_lock:
        if not os.path.exists(ap_pending_path()):
            raise Refused("nothing to confirm", "not_found")
        if ap_pending["timer"]:
            ap_pending["timer"].cancel()
            ap_pending["timer"] = None
        os.remove(ap_pending_path())
    return {"confirmed": True}


# -- USB sticks --

USB_FILESYSTEMS = {"vfat": "vfat", "exfat": "exfat", "ntfs": "ntfs-3g"}


def usb_entries():
    """Partitions (or whole sticks without partitions) with a file system on USB disks."""
    code, output = run(["lsblk", "-J", "-b", "-o", "NAME,PATH,TYPE,SIZE,LABEL,FSTYPE,MOUNTPOINT,TRAN,MODEL,VENDOR"],
                       timeout=10)
    try:
        disks = json.loads(output).get("blockdevices", []) if code == 0 else []
    except (ValueError, AttributeError):
        disks = []
    entries = []
    for disk in disks:
        if disk.get("type") != "disk" or disk.get("tran") != "usb":
            continue
        model = " ".join(str(disk.get(k) or "").strip() for k in ("vendor", "model")).strip()
        for part in [disk, *(disk.get("children") or [])]:
            if not part.get("fstype"):
                continue
            mountpoint = part.get("mountpoint")
            entries.append({"device": part["path"], "disk": disk["path"], "label": part.get("label") or "",
                            "fstype": part["fstype"], "size": int(part.get("size") or 0), "model": model,
                            "mountpoint": mountpoint if mountpoint and mountpoint.startswith(USB_ROOT + "/") else None,
                            "mounted_elsewhere": bool(mountpoint) and not mountpoint.startswith(USB_ROOT + "/"),
                            "supported": part["fstype"] in USB_FILESYSTEMS})
    return entries


def usb_find(args):
    device = text_arg(args, "device", r"/dev/[a-z][a-z0-9]{1,15}", 30)
    found = [e for e in usb_entries() if device in (e["device"], e["disk"])]
    if not found:
        raise Refused(f"{device} is not a USB stick here", "not_found")
    return device, found


@action("usb.list")
def usb_list(_args):
    return {"devices": usb_entries()}


@action("usb.mount", required=("device",))
def usb_mount(args):
    device, found = usb_find(args)
    entry = next((e for e in found if e["device"] == device), None)
    if entry is None:
        raise Refused("give the partition to mount (see usb.list)")
    if entry["mountpoint"]:
        return {"mountpoint": entry["mountpoint"]}
    if entry["mounted_elsewhere"]:
        raise Refused(f"{device} is already mounted elsewhere", "busy")
    if not entry["supported"]:
        raise Refused(f"{entry['fstype']} is not supported: use a stick formatted as FAT32, exFAT or NTFS")
    account = pwd.getpwnam(APP_USER)
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", entry["label"]).strip("._") or os.path.basename(device)
    os.makedirs(USB_ROOT, mode=0o755, exist_ok=True)
    mountpoint, number = os.path.join(USB_ROOT, name), 2
    while os.path.ismount(mountpoint) or (os.path.exists(mountpoint) and os.listdir(mountpoint)):
        mountpoint, number = os.path.join(USB_ROOT, f"{name}-{number}"), number + 1
    os.makedirs(mountpoint, mode=0o755, exist_ok=True)
    options = f"nosuid,nodev,noexec,uid={account.pw_uid},gid={account.pw_gid},umask=0022"
    if entry["fstype"] == "vfat":
        options += ",flush,utf8,shortname=mixed"
    mount = ["mount", "-t", USB_FILESYSTEMS[entry["fstype"]], "-o", options, device, mountpoint]
    if systemd_available():
        # In a scope of its own: NTFS is served by a process (ntfs-3g), which would otherwise
        # belong to the agent's service and end with it, mid-export, when the agent restarts.
        mount = ["systemd-run", "--scope", "--quiet", "--collect", f"--description=Wind tunnel: USB stick {name}",
                 *mount]
    code, output = run(mount, timeout=30)
    if code != 0:
        with contextlib.suppress(OSError):
            os.rmdir(mountpoint)
        raise Refused(output or "mount failed", "failed")
    return {"mountpoint": mountpoint}


@action("usb.eject", required=("device",))
def usb_eject(args):
    _device, found = usb_find(args)
    run(["sync"], timeout=120)
    for entry in found:
        if entry["mountpoint"]:
            code, output = run(["umount", entry["mountpoint"]], timeout=60)
            if code != 0:
                raise Refused(f"{entry['mountpoint']} is still in use: {output}", "busy")
            with contextlib.suppress(OSError):
                os.rmdir(entry["mountpoint"])
        elif entry["mounted_elsewhere"]:
            raise Refused(f"{entry['device']} is mounted elsewhere; not ejected", "busy")
    disk = found[0]["disk"]
    if shutil.which("udisksctl"):
        run(["udisksctl", "power-off", "--no-user-interaction", "-b", disk], timeout=30)
    return {"ejected": disk}


# -- Serial ports and flashing nodes --

def serial_ports():
    ports, seen = [], set()
    for link in sorted(glob.glob("/dev/serial/by-id/*")):
        real = os.path.realpath(link)
        seen.add(real)
        ports.append({"port": real, "by_id": link, "description": os.path.basename(link)})
    for device in sorted(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*")):
        if device not in seen:
            ports.append({"port": device, "by_id": None, "description": os.path.basename(device)})
    for port in ports:
        # USB vendor and product (e.g. 10c4:ea60 for the CP2102 on the DevKitC).
        path = os.path.realpath(f"/sys/class/tty/{os.path.basename(port['port'])}/device")
        for _ in range(6):
            vendor = read(os.path.join(path, "idVendor"))
            if vendor:
                port["usb_id"] = f"{vendor}:{read(os.path.join(path, 'idProduct'), '')}"
                break
            path = os.path.dirname(path)
    return ports


@action("serial.list")
def serial_list(_args):
    return {"ports": serial_ports()}


def known_port(args):
    port = text_arg(args, "port", r"/dev/[A-Za-z0-9/_.:+-]+", 300)
    known = {p["port"] for p in serial_ports()} | {p["by_id"] for p in serial_ports() if p["by_id"]}
    if port not in known:
        raise Refused(f"{port} is not a serial port here (see serial.list)", "not_found")
    if not os.access(ESPTOOL, os.X_OK):
        raise Refused("esptool is not installed (it comes with the tunnel profile)", "unavailable")
    return port


# esptool's chip names, lower case without the dash: what the firmware calls them (CONFIG_IDF_TARGET).
CHIP = re.compile(r"^esp32[a-z0-9]{0,4}$")


@action("serial.detect", required=("port",))
def serial_detect(args):
    """Which chip is on the port (esptool connects, reads its MAC and resets it): the backend
    picks that chip's firmware build."""
    port = known_port(args)
    # No reset afterwards: a chip on its own USB port (S2, and the USB-Serial-JTAG of S3/C3/C5/C6)
    # leaves the bus while it resets, and the flash that follows would find no port. It stays in
    # its loader instead; the flash resets it when done.
    code, output = run([ESPTOOL, "--chip", "auto", "--port", port, "--baud", "115200", "--after", "no-reset", "read-mac"],
                       timeout=40)
    found = re.search(r"Connected to (ESP[0-9A-Za-z-]+) on ", output)
    if not found:
        last = output.strip().splitlines()[-1] if output.strip() else f"esptool exited with {code}"
        raise Refused(f"No ESP32 answers on {port}: {last}", "failed")
    return {"chip": found.group(1).lower().replace("-", ""), "name": found.group(1)}


@action("serial.flash", required=("port", "chip", "images"), optional=("baud",))
def serial_flash(args):
    port = known_port(args)
    # The chip serial.detect found: esptool refuses a different one (a board swapped meanwhile).
    chip = text_arg(args, "chip", CHIP.pattern, 12)
    images = args.get("images")
    if not isinstance(images, list) or not 1 <= len(images) <= 8:
        raise Refused("images must be a list of 1 to 8 {offset, path}")
    baud = int_arg(args, "baud", 9600, 921600, default=460800)
    if baud not in (115200, 230400, 460800, 921600):
        raise Refused("baud must be 115200, 230400, 460800 or 921600")
    checked = []
    for image in images:
        if not isinstance(image, dict) or set(image) != {"offset", "path"}:
            raise Refused("each image is {offset, path}")
        offset = int_arg(image, "offset", 0, FLASH_MAX - 1)
        if offset % 0x1000:
            raise Refused("offsets must be multiples of 0x1000 (a flash sector)")
        checked.append((offset, image["path"]))
    folder, pairs = stage_images(checked)
    # Clear the node's settings area first: a board that ran other firmware before keeps its old
    # entries there, which can leave too little room for the node's config. Then write; at a
    # slower speed once more if that fails (CH340 adapters, long cables).
    tries = [baud] + ([115200] if baud != 115200 else [])
    script = "\n".join([
        "for b in " + " ".join(str(b) for b in tries) + "; do",
        "  " + shlex.join([ESPTOOL, "--chip", chip, "--port", port, "--baud", "BAUD", "--after", "no-reset",
                     "erase-region", "0x9000", "0x6000"]).replace("BAUD", '"$b"')
        + " && " + shlex.join([ESPTOOL, "--chip", chip, "--port", port, "--baud", "BAUD", "write-flash", *pairs]).replace("BAUD", '"$b"')
        + " && exit 0",
        '  echo "Flashing at $b baud did not work."',
        "done",
        "exit 1",
    ])
    argv = ["/bin/sh", "-c", script]
    try:
        job_id = job_start("serial-flash", f"Flash the node on {os.path.basename(port)}", argv, cleanup=folder)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return {"job": job_id}


@action("serial.monitor", required=("port",), optional=("seconds", "restart"))
def serial_monitor(args):
    """Reads the node's console after it was flashed, as a job (its log is the console), so the
    Add node dialog can show how the node joins the network and say why when it does not. Ends
    after `seconds`, or earlier with job.stop. restart: restart the board first, whatever it is."""
    seconds = int_arg(args, "seconds", 10, 300, default=120)
    # Just flashed, a board on the chip's own USB may still be away (it restarts): wait for it.
    deadline = time.monotonic() + 10
    while True:
        try:
            port = known_port(args)
            break
        except Refused as error:
            if error.code != "not_found" or time.monotonic() > deadline:
                raise
            time.sleep(0.5)
    restart = args.get("restart", False)
    if not isinstance(restart, bool):
        raise Refused("restart must be true or false")
    found = next((p for p in serial_ports() if port in (p["port"], p["by_id"])), {})
    usb_id = found.get("usb_id", "")
    # Its stable name (/dev/serial/by-id/…) when it has one: a board that restarts may come back
    # as another ttyACM number.
    port = found.get("by_id") or port
    # A board behind a USB-serial adapter is restarted, so its console starts from the top. One on
    # the chip's own USB (Espressif's vendor id) leaves the bus when it restarts, and esptool has
    # just restarted it: only when asked (it is read again once it is back).
    reset = "1" if restart or not usb_id.startswith("303a:") else "0"
    python = os.path.join(os.path.dirname(ESPTOOL), "python")  # esptool's environment has pyserial
    argv = [python, os.path.abspath(__file__), "monitor", port, str(seconds), reset]
    return {"job": job_start("serial-monitor", f"Read the node's console on {os.path.basename(port)}", argv)}


@action("job.stop", required=("job",))
def job_stop(args):
    """Ends a running job early. Only reading a console: stopping a flash or an update halfway
    would leave a node or the system half written."""
    job = job_read(args["job"])
    if job["kind"] != "serial-monitor":
        raise Refused("only reading a node's console can be stopped", "refused")
    # Just started: run-job writes its pid within a moment of being launched.
    deadline = time.monotonic() + 5
    while job_state(job) == "running" and not job_alive(job) and time.monotonic() < deadline:
        time.sleep(0.1)
        job = job_read(job["id"])
    if job_state(job) == "running" and job_alive(job):
        with contextlib.suppress(ProcessLookupError):
            os.kill(job["pid"], signal.SIGTERM)  # run-job passes it on; the reader ends cleanly
    return {"stopping": True}


def monitor(port, seconds, reset):
    """The console reader of serial.monitor (runs in esptool's environment for pyserial): prints
    each line the node writes until the time is up or it is stopped. A port that goes away (a board
    on its own USB restarting) is opened again when it comes back."""
    import serial  # noqa: PLC0415 - only in esptool's environment, not in the agent's

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    end = time.monotonic() + float(seconds)
    first = True
    lost = False  # said once per time the board is gone
    while time.monotonic() < end:
        try:
            con = serial.Serial()
            con.port, con.baudrate, con.timeout = port, 115200, 0.5
            # Both lines released, so the auto-reset circuit neither holds the board in reset
            # nor in its download mode.
            con.dtr = con.rts = False
            con.open()
        except (OSError, serial.SerialException):
            time.sleep(0.5)
            continue
        with con:
            if first:
                print("Reading the node's console.", flush=True)
                if reset == "1":
                    with contextlib.suppress(OSError, serial.SerialException):
                        con.rts = True  # EN low: the board restarts and its console starts from the top
                        time.sleep(0.1)
                        con.rts = False
            first = False
            rest = b""
            while time.monotonic() < end:
                try:
                    data = con.read(512)
                except (OSError, serial.SerialException):
                    if not lost:
                        print("The board left USB (it restarts); waiting for it.", flush=True)
                    lost = True
                    time.sleep(0.5)  # not at once: a port another program also reads fails again at once
                    break
                lost = False
                *lines, rest = (rest + data).split(b"\n")
                for line in lines:
                    text = line.decode("utf-8", "replace").rstrip("\r")
                    if text.strip():
                        print(text, flush=True)
                if len(rest) > 2000:  # no line break for a long time: show what came
                    print(rest.decode("utf-8", "replace"), flush=True)
                    rest = b""
    return 0


# -- Time and power --

LOCAL_REFERENCE = "7F7F0101"  # chrony's own clock ("local stratum 10" for the nodes): not a real source


def clock_synced():
    """True only when chrony follows a real time source. With `local stratum 10` chrony reports
    "Leap status: Normal" from its own clock too, even if it never synchronised."""
    code, output = run(["chronyc", "-n", "-c", "tracking"], timeout=5)
    if code == 0:
        fields = output.strip().split(",")
        ref_id, leap = fields[0].upper(), fields[-1]
        return ref_id not in ("00000000", LOCAL_REFERENCE) and leap == "Normal"
    code, output = run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"], timeout=5)
    return code == 0 and output.strip() == "yes"


@action("time.status")
def time_status(_args):
    """Whether the clock follows a time server: then it is not set by hand (time.set refuses)."""
    return {"synced": clock_synced()}


@action("time.set", required=("iso",))
def time_set(args):
    """Sets the clock by hand, only while it is not synchronised (RTC battery empty and no
    internet since)."""
    text = text_arg(args, "iso", None, 40)
    try:
        moment = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise Refused("iso must be a date and time like 2026-12-02T14:30:00+01:00") from None
    if moment.tzinfo is None:
        raise Refused("iso needs a time zone (e.g. Z or +01:00)")
    if not 2024 <= moment.year <= 2100:
        raise Refused("that date is not plausible")
    if clock_synced():
        raise Refused("the clock is synchronised over the internet; it is not set by hand", "busy")
    epoch = moment.timestamp()
    local = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(epoch))
    code, output = run(["timedatectl", "set-time", local], timeout=15)
    if code != 0:
        # timedatectl refuses while a time service is enabled (chrony): set it directly.
        code, output = run(["date", "--utc", f"--set=@{int(epoch)}"], timeout=15)
        if code != 0:
            raise Refused(output or "the clock could not be set", "failed")
        if os.path.exists("/dev/rtc0") and shutil.which("hwclock"):
            run(["hwclock", "--systohc", "--utc"], timeout=15)
    return {"time": datetime.datetime.now(datetime.UTC).isoformat(timespec="seconds")}


def power(verb):
    check_free()
    # A few seconds later, so the reply still reaches the backend and the UI.
    code, output = run(["systemd-run", "--quiet", "--collect", "--on-active=3", "--timer-property=AccuracySec=100ms",
                        "systemctl", verb], timeout=15)
    if code != 0:
        raise Refused(output or f"systemctl {verb} could not be scheduled", "failed")
    return {"in_seconds": 3}


@action("system.reboot")
def system_reboot(_args):
    return power("reboot")


@action("system.shutdown")
def system_shutdown(_args):
    return power("poweroff")


# ---- The power button (Raspberry Pi 5, J2 header) --------------------------------------------
#
# A short press asks on the screens before the Pi shuts down (the backend shows the question
# while `system.button` says it is open); a second press within BUTTON_WINDOW_S confirms it.
# The agent holds logind's handle-power-key lock so logind leaves the key to it; when the agent
# is not running, logind's own setting (HandlePowerKey=poweroff, ansible/roles/base) shuts down.
# When the backend has not called for BACKEND_SILENT_S, nobody could answer the question, and
# a press shuts down at once. Holding the button cuts the power in the Pi's power controller,
# whatever any software does.

BUTTON_WINDOW_S = 30
BACKEND_SILENT_S = 15
KEY_POWER, EV_KEY = 116, 1
INPUT_EVENT = struct.Struct("llHHi")  # struct input_event on a 64-bit kernel

button_lock = threading.Lock()
button = {"found": False, "pressed_at": None, "presses": 0, "refused": None, "refused_at": 0.0, "screens": 0}
last_contact = [0.0]  # time.monotonic() of the backend's latest request
REFUSED_SHOWN_S = 15  # how long system.button reports a refused shutdown


def button_decision(now, pressed_at, contact_at, screens):
    """What a press does: "twice" (a second press while the question is open), "alone" (nobody
    can answer: the backend has not called lately, or no screen is connected to it), or "ask"."""
    if pressed_at is not None and now - pressed_at < BUTTON_WINDOW_S:
        return "twice"
    if now - contact_at > BACKEND_SILENT_S or screens == 0:
        return "alone"
    return "ask"


def button_press():
    with button_lock:
        now = time.monotonic()
        decision = button_decision(now, button["pressed_at"], last_contact[0], button["screens"])
        if decision == "ask":
            button["pressed_at"] = now
            button["presses"] += 1
            log("power button: asking on the screens")
            return
        button["pressed_at"] = None
    log("power button: " + ("pressed again, shutting down" if decision == "twice"
                            else "the wind tunnel program does not answer, shutting down"))
    try:
        power("poweroff")
    except Refused as error:
        log(f"power button: not shutting down: {error}")
        with button_lock:  # the screens say so (system.button), or the person would pull the plug
            button["refused"], button["refused_at"] = str(error), time.monotonic()


def power_button_device():
    """The Pi 5's power button as an input device, or None."""
    for path in sorted(glob.glob("/sys/class/input/event*/device/name")):
        if (read(path) or "").strip() == "pwr_button":
            return "/dev/input/" + path.split("/")[4]
    return None


def watch_button():
    device = power_button_device()
    if not device:
        log("power button: none found (only a Raspberry Pi 5 has one)")
        return
    inhibitor = None
    try:
        with open(device, "rb", buffering=0) as events:
            if shutil.which("systemd-inhibit"):
                # Ends with the agent's service (systemd stops it along), or below when the
                # button cannot be read any more: then logind's own setting shuts down.
                inhibitor = subprocess.Popen(
                    ["systemd-inhibit", "--what=handle-power-key", "--mode=block", "--who=Wind tunnel",
                     "--why=The wind tunnel asks on its screens before it shuts down", "sleep", "infinity"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            with button_lock:
                button["found"] = True
            log(f"power button: watching {device}")
            while True:
                data = events.read(INPUT_EVENT.size * 16)
                if not data:
                    break
                for offset in range(0, len(data) - INPUT_EVENT.size + 1, INPUT_EVENT.size):
                    _, _, kind, code, value = INPUT_EVENT.unpack_from(data, offset)
                    if kind == EV_KEY and code == KEY_POWER and value == 1:
                        try:
                            button_press()
                        except Exception as error:  # noqa: BLE001 - the next press must still work
                            log(f"power button: {error!r}")
    except OSError as error:
        log(f"power button: cannot read {device}: {error}")
    finally:
        with button_lock:
            button["found"] = False
        if inhibitor:
            inhibitor.terminate()
        log("power button: no longer read here; logind shuts down on a press")


@action("system.button", optional=("screens",))
def system_button(args):
    with button_lock:
        if "screens" in args:  # how many screens could show the question
            button["screens"] = int_arg(args, "screens", 0, 1000)
        now = time.monotonic()
        pressed_at = button["pressed_at"]
        left = BUTTON_WINDOW_S - (now - pressed_at) if pressed_at is not None else 0
        if left <= 0:
            button["pressed_at"], left = None, 0
        refused = button["refused"] if now - button["refused_at"] < REFUSED_SHOWN_S else None
        return {"found": button["found"], "presses": button["presses"], "open": left > 0, "left_s": round(left, 1),
                "refused": refused}


@action("system.button.cancel")
def system_button_cancel(_args):
    with button_lock:
        button["pressed_at"] = None
    return {"open": False}


# ---- The socket server ----------------------------------------------------------------------


# Read-only actions the backend polls: not logged when they succeed.
QUIET = {"ping", "job.status", "job.log", "job.list", "ap.get", "uplink.status", "uplink.list", "usb.list",
         "serial.list", "update.check", "system.button", "time.status"}


def respond(raw):
    """One request line → one response line (bytes)."""
    try:
        try:
            request = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise Refused("the request is not valid JSON") from None
        last_contact[0] = time.monotonic()  # the backend is there to ask about the power button
        result = handle(request)
        reply = {"ok": True, "result": result}
        if request.get("action") not in QUIET:
            log(f"{request.get('action')}: ok")
    except Refused as error:
        reply = {"ok": False, "error": str(error), "code": error.code}
        log(f"refused: {error}")
    except Exception as error:  # noqa: BLE001 - one bad request must not stop the agent
        reply = {"ok": False, "error": f"internal error: {type(error).__name__}: {error}", "code": "failed"}
        log(f"internal error: {error!r}")
    return (json.dumps(reply) + "\n").encode()


class Handler(socketserver.StreamRequestHandler):
    timeout = 10

    def handle(self):
        try:
            raw = self.rfile.readline(REQUEST_MAX + 1)
        except OSError:
            return
        if not raw:
            return
        if len(raw) > REQUEST_MAX:
            reply = (json.dumps({"ok": False, "error": "request too large", "code": "invalid"}) + "\n").encode()
        else:
            reply = respond(raw)
        with contextlib.suppress(OSError):
            self.wfile.write(reply)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def server_bind(self):
        with contextlib.suppress(FileNotFoundError):
            os.remove(SOCKET)
        os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
        # Nobody but root can connect before the group and mode are set.
        previous = os.umask(0o177)
        try:
            super().server_bind()
        finally:
            os.umask(previous)
        try:
            os.chown(SOCKET, 0, grp.getgrnam(SOCKET_GROUP).gr_gid)
            os.chmod(SOCKET, 0o660)
        except (KeyError, PermissionError) as error:
            log(f"socket stays root-only ({error})")


def flash_leftovers():
    """At start, before any request: copies of flash images whose job is gone (power cut)."""
    used = {job.get("cleanup") for job in running_jobs()}
    for folder in glob.glob(os.path.join(flash_dir(), "flash-*")):
        if folder not in used:
            shutil.rmtree(folder, ignore_errors=True)


def serve():
    os.makedirs(jobs_dir(), mode=0o700, exist_ok=True)
    flash_leftovers()
    ap_resume()
    threading.Thread(target=watch_button, daemon=True).start()
    with Server(SOCKET, Handler) as server:
        log(f"windtunnel agent {VERSION} on {SOCKET} (checkout {CHECKOUT or 'not set'})")
        signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
        server.serve_forever()


def call(name, arguments=None, path=None, timeout=120):
    """Sends one request to the running agent and returns the parsed response."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(timeout)
        connection.connect(path or SOCKET)
        connection.sendall((json.dumps({"action": name, "args": arguments or {}}) + "\n").encode())
        data = b""
        while not data.endswith(b"\n"):
            chunk = connection.recv(65536)
            if not chunk:
                break
            data += chunk
    return json.loads(data.decode())


def main(argv):
    match argv:
        case ["serve"]:
            serve()
        case ["run-job", job_id]:
            return run_job(job_id)
        case ["monitor", port, seconds, reset]:
            return monitor(port, seconds, reset)
        case ["call", name]:
            print(json.dumps(call(name), indent=2))
        case ["call", name, arguments]:
            print(json.dumps(call(name, json.loads(arguments)), indent=2))
        case _:
            print(__doc__, file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
