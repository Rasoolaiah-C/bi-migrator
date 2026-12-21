"""Check that the skills' copies of the Power BI library match engine/lib/powerbi/.

engine/lib/powerbi/ is the one Power BI library of the code converter. Four skills ship their own copy in
scripts/lib/powerbi/, because the agent gets each skill folder on its own. This script lists every copy that no
longer matches the engine's file (line endings aside). With --fix it copies the engine's file over the stale ones.

    python tools/check_shared_libs.py          # exit 1 when a copy differs
    python tools/check_shared_libs.py --fix    # make the copies match engine/lib/powerbi/
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIB = ROOT / "engine" / "lib" / "powerbi"


def same(a: Path, b: Path) -> bool:
    return a.read_bytes().replace(b"\r\n", b"\n") == b.read_bytes().replace(b"\r\n", b"\n")


def main() -> int:
    fix = "--fix" in sys.argv[1:]
    copies = sorted((ROOT / "skills").glob("*/*/scripts/lib/powerbi/*.mjs"))
    checked, stale = 0, []
    for copy in copies:
        source = LIB / copy.name
        if not source.is_file():
            continue  # a file only that skill uses
        checked += 1
        if not same(source, copy):
            stale.append(copy)
    for copy in stale:
        rel = copy.relative_to(ROOT).as_posix()
        if fix:
            shutil.copyfile(LIB / copy.name, copy)
            print(f"updated  {rel}")
        else:
            print(f"differs  {rel}  (engine/lib/powerbi/{copy.name})")
    print(f"{checked} shared files checked in {len({c.parent for c in copies})} skills, {len(stale)} "
          + ("updated" if fix else "different"))
    return 1 if stale and not fix else 0


if __name__ == "__main__":
    sys.exit(main())
