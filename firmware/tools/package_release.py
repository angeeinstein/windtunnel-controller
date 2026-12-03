#!/usr/bin/env python3
"""Packages the built node firmware of every chip into node-firmware-<version>.zip.

Run after `pio run` (all environments) in firmware/:

    python3 tools/package_release.py              # version from firmware/VERSION
    python3 tools/package_release.py --version 1.0.5 --out ../dist

The zip holds, for each chip (an environment of platformio.ini, named by the chip),
its images with the chip as prefix (esp32s3-bootloader.bin, esp32s3-partitions.bin,
esp32s3-ota_data_initial.bin, esp32s3-firmware.bin) and one manifest.json:

    {"version": "1.0.5",
     "chips": {"esp32s3": {"flash_settings": {...},
                           "images": [{"role", "file", "offset", "size", "sha256"}, ...],
                           "app": {"file", "size", "sha256"},
                           "partitions": [{"label", "type", "subtype", "offset", "size"}, ...]},
               ...}}

Flash offsets and settings come from each build's flasher_args.json (ESP-IDF); the
bootloader offset differs per chip. The images are bootloader first, partition table
second, app last. Next to the zip, SHA256SUMS holds its SHA-256.
"""

import argparse
import configparser
import hashlib
import json
import os
import re
import struct
import sys
import zipfile

FIRMWARE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The Pi's download script accepts only such names (no folders).
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")

# Images in flash order of their roles: flasher_args.json role -> file PlatformIO builds.
IMAGES = [("bootloader", "bootloader.bin"), ("partition-table", "partitions.bin"),
          ("otadata", "ota_data_initial.bin"), ("app", "firmware.bin")]

# Chip ID in the extended header of an ESP image (esptool), to catch a mix-up of builds.
CHIP_IDS = {"esp32": 0, "esp32s2": 2, "esp32c3": 5, "esp32s3": 9, "esp32c6": 13, "esp32c5": 23}
FLASH_MODES = {"qio": 0, "qout": 1, "dio": 2, "dout": 3}
PARTITION_TYPES = {0: "app", 1: "data"}


class PackagingError(Exception):
    pass


def chips_from_platformio(path):
    """The environments of platformio.ini; each is named by its chip."""
    config = configparser.ConfigParser()
    config.read(path)
    chips = [section[len("env:"):] for section in config.sections() if section.startswith("env:")]
    if not chips:
        raise PackagingError(f"no environments in {path}")
    return chips


def sha256(path):
    with open(path, "rb") as file:
        return hashlib.sha256(file.read()).hexdigest()


def image_header(path):
    """(flash mode, flash size/frequency byte, chip ID) of an ESP image."""
    with open(path, "rb") as file:
        head = file.read(24)
    if len(head) < 24 or head[0] != 0xE9:
        raise PackagingError(f"{path} is not an ESP image")
    chip_id = struct.unpack_from("<H", head, 12)[0]
    return head[2], head[3], chip_id


def read_partitions(path):
    partitions = []
    with open(path, "rb") as file:
        table = file.read()
    for start in range(0, len(table), 32):
        entry = table[start:start + 32]
        if entry[:2] != b"\xaa\x50":
            break
        kind, subtype, offset, size = struct.unpack_from("<BBII", entry, 2)
        label = entry[12:28].split(b"\0")[0].decode()
        partitions.append({"label": label, "type": PARTITION_TYPES.get(kind, kind), "subtype": subtype,
                           "offset": f"0x{offset:x}", "size": size})
    if not partitions:
        raise PackagingError(f"{path} holds no partitions")
    return partitions


def package_chip(chip, build):
    """The manifest entry of one chip and the files to put in the zip: [(path, name)]."""
    if chip not in CHIP_IDS:
        raise PackagingError(f"{chip}: unknown chip (add its image chip ID to CHIP_IDS)")
    flasher_path = os.path.join(build, "flasher_args.json")
    if not os.path.exists(flasher_path):
        raise PackagingError(f"{chip}: {flasher_path} is missing; build it first (pio run -e {chip})")
    with open(flasher_path) as file:
        flasher = json.load(file)
    built_for = flasher.get("extra_esptool_args", {}).get("chip")
    if built_for != chip:
        raise PackagingError(f"{chip}: {build} was built for {built_for}")

    # flasher_args.json names ESP-IDF's own build files; PlatformIO builds the
    # same images under the names in IMAGES.
    images, files = [], []
    for role, name in IMAGES:
        if role not in flasher:
            continue
        path = os.path.join(build, name)
        if not os.path.exists(path):
            if role == "otadata":
                continue
            raise PackagingError(f"{chip}: {name} is missing in {build}")
        file = f"{chip}-{name}"
        if not SAFE_NAME.match(file):
            raise PackagingError(f"{chip}: file name {file!r} is not allowed")
        images.append({"role": role, "file": file, "offset": flasher[role]["offset"],
                       "size": os.path.getsize(path), "sha256": sha256(path)})
        files.append((path, file))
    roles = [image["role"] for image in images]
    if roles[:2] != ["bootloader", "partition-table"] or roles[-1] != "app":
        raise PackagingError(f"{chip}: unexpected images {roles}")

    # The images must not overlap (the bootloader ends before the partition table).
    spans = sorted((int(image["offset"], 16), image["size"], image["role"]) for image in images)
    for (offset, size, role), (next_offset, _, next_role) in zip(spans, spans[1:]):
        if offset + size > next_offset:
            raise PackagingError(f"{chip}: {role} at 0x{offset:x} ({size} bytes) overlaps {next_role}")

    # The bootloader and the app are for this chip and have the same flash
    # settings (PlatformIO's board settings must match sdkconfig).
    settings = flasher.get("flash_settings", {})
    boot = image_header(os.path.join(build, "bootloader.bin"))
    app = image_header(os.path.join(build, "firmware.bin"))
    if boot[2] != CHIP_IDS[chip] or app[2] != CHIP_IDS[chip]:
        raise PackagingError(f"{chip}: the images are for chip ID {boot[2]} / {app[2]}, not {CHIP_IDS[chip]}")
    if boot[:2] != app[:2]:
        raise PackagingError(f"{chip}: bootloader and app differ in flash mode or speed "
                             f"({boot[:2]} / {app[:2]}): check board_build.flash_mode/f_flash in platformio.ini")
    if FLASH_MODES.get(settings.get("flash_mode")) != boot[0]:
        raise PackagingError(f"{chip}: flash mode {settings.get('flash_mode')} in flasher_args.json, "
                             f"{boot[0]} in the bootloader")

    partitions = read_partitions(os.path.join(build, "partitions.bin"))
    app_image = images[-1]
    slot = next((p for p in partitions if p["offset"] == app_image["offset"]), None)
    if slot is None or slot["type"] != "app":
        raise PackagingError(f"{chip}: no app partition at the app offset {app_image['offset']}")
    if app_image["size"] > slot["size"]:
        raise PackagingError(f"{chip}: the app ({app_image['size']} bytes) does not fit its slot ({slot['size']})")

    entry = {"flash_settings": settings, "images": images,
             "app": {"file": app_image["file"], "size": app_image["size"], "sha256": app_image["sha256"]},
             "partitions": partitions}
    return entry, files


def package(version, chips, build_root, out_dir):
    manifest = {"version": version, "chips": {}}
    files = []
    for chip in chips:
        entry, chip_files = package_chip(chip, os.path.join(build_root, chip))
        manifest["chips"][chip] = entry
        files += chip_files
    # One partitions.csv for all: the same table (the Pi writes the provisioning
    # to the `prov` partition of whichever chip it flashes).
    tables = {json.dumps(entry["partitions"]) for entry in manifest["chips"].values()}
    if len(tables) != 1:
        raise PackagingError("the chips have different partition tables")

    name = f"node-firmware-{version}.zip"
    os.makedirs(out_dir, exist_ok=True)
    zip_path = os.path.join(out_dir, name)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, file in files:
            archive.write(path, file)
        archive.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
    with open(os.path.join(out_dir, "SHA256SUMS"), "w") as file:
        file.write(f"{sha256(zip_path)}  {name}\n")
    return manifest, zip_path


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--version", help="firmware version (default: firmware/VERSION)")
    parser.add_argument("--build-dir", default=os.path.join(FIRMWARE_DIR, ".pio", "build"),
                        help="PlatformIO build directory (default: firmware/.pio/build)")
    parser.add_argument("--out", default="dist", help="where the zip and SHA256SUMS go (default: ./dist)")
    args = parser.parse_args()

    version = args.version
    if not version:
        with open(os.path.join(FIRMWARE_DIR, "VERSION")) as file:
            version = file.read().strip()
    if not re.match(r"^\d+\.\d+\.\d+$", version):
        sys.exit(f"version {version!r} is not like 1.0.5")
    try:
        chips = chips_from_platformio(os.path.join(FIRMWARE_DIR, "platformio.ini"))
        manifest, zip_path = package(version, chips, args.build_dir, args.out)
    except PackagingError as error:
        sys.exit(f"packaging failed: {error}")
    print(json.dumps(manifest, indent=2))
    print(f"wrote {zip_path} and SHA256SUMS ({len(chips)} chips: {', '.join(chips)})", file=sys.stderr)


if __name__ == "__main__":
    main()
