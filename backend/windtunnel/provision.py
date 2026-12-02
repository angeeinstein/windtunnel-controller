"""Provisioning NVS image for new nodes (partition `prov`, namespace `prov`; conventions.md)."""

from __future__ import annotations

import csv
import subprocess
import sys
import tempfile
from pathlib import Path

PROV_SIZE = 0x6000


def make_provisioning_image(out: Path, *, ssid: str, psk: str, server: str, token: str, name: str = "") -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    rows = [("key", "type", "encoding", "value"), ("prov", "namespace", "", ""),
            ("ssid", "data", "string", ssid), ("psk", "data", "string", psk),
            ("server", "data", "string", server), ("token", "data", "string", token)]
    if name:
        rows.append(("name", "data", "string", name))
    with tempfile.TemporaryDirectory() as d:
        src = Path(d) / "prov.csv"
        with open(src, "w", newline="") as fh:
            csv.writer(fh).writerows(rows)
        subprocess.run([sys.executable, "-m", "esp_idf_nvs_partition_gen", "generate", str(src), str(out), hex(PROV_SIZE)],
                       check=True, capture_output=True, text=True, timeout=60)
    return out
