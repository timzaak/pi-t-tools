"""Run the Pi extension package checks from the project root.

Kept as the project-local ``scripts/ci.py`` entry required by the t-tools runtime
boundaries (project CI only calls local entry points); it forwards to ``npm run check``.
"""

import os
import subprocess
from pathlib import Path


if __name__ == "__main__":
    npm = "npm.cmd" if os.name == "nt" else "npm"
    raise SystemExit(subprocess.call([npm, "run", "check"], cwd=Path(__file__).resolve().parent.parent))
