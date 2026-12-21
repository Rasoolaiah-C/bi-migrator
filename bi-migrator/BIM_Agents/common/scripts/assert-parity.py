#!/usr/bin/env python3
"""HARD GATE (parity) — the migration is done only when every parity check is
PASS or the user accepted it. Ruby twin: assert-parity.rb.

  python scripts/assert-parity.py --work WORK [--write-template]

Fails when parity.json is missing, older than the last migrate.mjs run, or has
a non-PASS result with no "parity" entry in <WORK>/signoff.json (decision,
reason, by). There is no skip flag: a non-PASS is fixed or explained to and
accepted by the user. Canonical copy: shared/scripts/node-gates/.
Exit 0 pass, 1 fail, 2 usage.
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import node_gates  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description='Parity gate.')
    ap.add_argument('--work', required=True)
    ap.add_argument('--write-template', action='store_true', help='add empty sign-off entries for non-PASS checks')
    a = ap.parse_args()
    work = os.path.abspath(a.work)
    if a.write_template:
        print('wrote %s' % node_gates.signoff_template(work))
    ok, lines = node_gates.assert_parity(work)
    for line in lines:
        print(line, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
