#!/usr/bin/env python3
"""GATE (after migrate.mjs) — the conversion output is complete and readable.
Ruby twin: assert-outputs.rb.

  python scripts/assert-outputs.py --work WORK [--max-gaps N] [--skill NAME]

Checks migration-report.md / gaps.json / parity-plan.json / summary.json exist
and parse, the converter's artifact exists and is readable (PBIP opens as JSON
with its .SemanticModel/.Report, .twb is well-formed XML, Omni views are
non-empty), and the parity plan has something to verify.
Canonical copy: shared/scripts/node-gates/. Exit 0 pass, 1 fail, 2 usage.
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import node_gates  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description='Output gate.')
    ap.add_argument('--work', required=True)
    ap.add_argument('--max-gaps', type=int, help='fail when there are more gaps than N')
    ap.add_argument('--skill')
    a = ap.parse_args()
    skill = a.skill or node_gates.skill_name(HERE)
    try:
        ok, lines = node_gates.assert_outputs(skill, os.path.abspath(a.work), a.max_gaps)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2
    for line in lines:
        print(line, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
