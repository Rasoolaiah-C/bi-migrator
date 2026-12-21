#!/usr/bin/env python3
"""GATE (review gaps, incl. RLS) — every gap in gaps.json has the user's decision.
Ruby twin: assert-gaps-reviewed.rb.

  python scripts/assert-gaps-reviewed.py --work WORK [--write-template]

Each gap needs an entry in <WORK>/signoff.json under "gaps" (keyed by the id
this gate prints) with decision (accepted | fixed-by-hand | deferred |
recreated), reason, and by (who agreed). --write-template adds an empty entry
for every unsigned gap (existing entries are kept) — fill it in WITH the user;
never sign off on their behalf. Canonical copy: shared/scripts/node-gates/.
Exit 0 pass, 1 fail, 2 usage.
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import node_gates  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description='Gap-review gate.')
    ap.add_argument('--work', required=True)
    ap.add_argument('--write-template', action='store_true', help='add empty sign-off entries for unsigned gaps')
    a = ap.parse_args()
    work = os.path.abspath(a.work)
    if a.write_template:
        print('wrote %s' % node_gates.signoff_template(work))
    ok, lines = node_gates.assert_gaps_reviewed(work)
    for line in lines:
        print(line, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
