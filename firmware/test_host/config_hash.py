#!/usr/bin/env python3
"""Reference implementation of the node's config_hash (see firmware/README.md).

    python3 config_hash.py config.json   ->  sha256:<hex>

The backend computes the same value to decide whether `welcome` must carry
the config.
"""
import hashlib
import json
import sys


def canon(o):
    # Whole-number floats are written as integers, like the firmware does.
    if isinstance(o, float) and o.is_integer() and abs(o) < 2**53:
        return int(o)
    if isinstance(o, dict):
        return {k: canon(v) for k, v in o.items()}
    if isinstance(o, list):
        return [canon(v) for v in o]
    return o


def config_hash(config) -> str:
    text = json.dumps(canon(config), sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False)
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as f:
        print(config_hash(json.load(f)))
