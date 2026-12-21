#!/usr/bin/env python3
"""Copy only the Huawei account credentials from the local .env to production."""

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile


KEYS = ("HUAWEI_CLIENT_ID", "HUAWEI_CLIENT_SECRET")
PRODUCTION_ENV = Path("/opt/travel-os/.env")


def read_credentials(source):
    values = {}
    for line in source.read_text(encoding="utf-8-sig").splitlines():
        key, separator, value = line.partition("=")
        if separator and key.strip() in KEYS:
            values[key.strip()] = value.strip()
    validate_credentials(values)
    return values


def validate_credentials(values):
    for key in KEYS:
        value = values.get(key, "")
        if not value.strip('"').strip() or any(char in value for char in "\r\n\0"):
            raise ValueError(f"{key} is missing or invalid")
    if set(values) != set(KEYS):
        raise ValueError("Unexpected configuration keys")


def update_env(original, values):
    lines = []
    replaced = set()
    for line in original.splitlines(keepends=True):
        key, separator, _ = line.partition("=")
        key = key.strip()
        if separator and key in values:
            ending = line[len(line.rstrip("\r\n")):]
            lines.append(f"{key}={values[key]}{ending}")
            replaced.add(key)
        else:
            lines.append(line)

    updated = "".join(lines)
    for key in KEYS:
        if key not in replaced:
            if updated and not updated.endswith(("\n", "\r")):
                updated += "\n"
            updated += f"{key}={values[key]}\n"
    return updated


def write_private_file(directory, prefix, content):
    descriptor, filename = tempfile.mkstemp(prefix=prefix, dir=directory)
    path = Path(filename)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return path


def apply_credentials(target, values):
    validate_credentials(values)
    if target.is_symlink() or not target.is_file():
        raise ValueError("Production .env must be an existing regular file")
    if target.stat().st_uid != os.geteuid():
        raise PermissionError("Connect as the owner of the production .env")

    original = target.read_bytes()
    updated = update_env(original.decode("utf-8"), values).encode("utf-8")
    if updated == original:
        print("Huawei account credentials are already configured")
        return

    backup = write_private_file(target.parent, ".env.huawei-backup-", original)
    temporary = write_private_file(target.parent, ".env.huawei-update-", updated)
    try:
        if target.read_bytes() != original:
            raise RuntimeError("Production .env changed during the update; retry")
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    print(f"Updated {target}; backup: {backup}")
    print("Restart travel-os-api to activate the new configuration")


def main():
    if sys.argv[1:] == ["--apply-stdin"]:
        apply_credentials(PRODUCTION_ENV, json.load(sys.stdin))
        return

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", default="ubuntu")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parents[1] / ".env")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", args.host):
        parser.error("invalid SSH host")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]*", args.user):
        parser.error("invalid SSH username")
    values = read_credentials(args.source)

    # The command contains only this program; credentials travel through encrypted SSH stdin.
    program = Path(__file__).read_text(encoding="utf-8")
    command = ["ssh", "-o", "StrictHostKeyChecking=yes", "-p", str(args.port)]
    if args.identity is not None:
        command.extend(["-i", str(args.identity)])
    command.extend([f"{args.user}@{args.host}", f"python3 -c {shlex.quote(program)} --apply-stdin"])
    subprocess.run(command, input=json.dumps(values).encode("utf-8"), check=True)


if __name__ == "__main__":
    main()
