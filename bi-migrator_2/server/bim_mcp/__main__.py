"""python -m bim_mcp <server>  - start one of BI Migrator's MCP servers on stdio."""

import sys

BUILT = {"read", "verify", "app"}
PLANNED = {"write"}


def main() -> int:
    name = sys.argv[1] if len(sys.argv) > 1 else ""
    if name == "verify":
        from .verify.server import main as run_verify

        run_verify()
        return 0
    if name == "read":
        from .read.server import main as run_read

        run_read()
        return 0
    if name == "app":
        from .app.server import main as run_app

        run_app()
        return 0
    if name in PLANNED:
        print(f"bim-{name} isn't built yet. Built: {', '.join(sorted(BUILT))}.", file=sys.stderr)
        return 2
    print("usage: python -m bim_mcp read|verify|app", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
