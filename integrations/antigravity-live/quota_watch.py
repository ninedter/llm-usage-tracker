"""Refresh Google Antigravity account quota from the host's signed-in CLI."""

import argparse
import os
from pathlib import Path
import subprocess
import sys
import time


COLLECTOR = Path(__file__).resolve().parents[1] / "antigravity" / "collector.py"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interval", type=int, metavar="SECONDS", help="Repeat observations (minimum 60 seconds)")
    args = parser.parse_args()
    if args.interval is not None and args.interval < 60:
        parser.error("--interval must be at least 60 seconds")
    env = os.environ.copy()
    env["PATH"] = os.pathsep.join([env.get("PATH", os.defpath), str(Path.home() / ".local/bin")])
    while True:
        result = subprocess.run([sys.executable, str(COLLECTOR), "quota", "--run-agy"], env=env)
        if args.interval is None:
            return result.returncode
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
