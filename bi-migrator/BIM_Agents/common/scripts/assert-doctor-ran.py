#!/usr/bin/env python3
"""GATE (before migrate.mjs) — refuse to run on an unchecked / broken environment.
Ruby twin: assert-doctor-ran.rb.

  python scripts/assert-doctor-ran.py [--workdir DIR] [--need fabric,...] [--skill NAME]
    [--skip-doctor-gate REASON]   # waive — REQUIRED reason; name it in your report

Passes when the latest doctor report (<workdir>/doctor.json, else
~/.any-to-any-migration/doctor-<skill>.json) is for this skill, passed, and covered
every --need this run requires. Canonical copy: shared/scripts/node-gates/.
Exit 0 pass (or waived), 1 fail, 2 usage.
"""
import argparse
import datetime
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import node_gates  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description='Environment gate.')
    ap.add_argument('--workdir')
    ap.add_argument('--need', default='')
    ap.add_argument('--skill')
    ap.add_argument('--skip-doctor-gate', dest='skip', help='waive the gate — REQUIRED reason')
    a = ap.parse_args()
    skill = a.skill or node_gates.skill_name(HERE)
    needs = [n.strip() for n in a.need.split(',') if n.strip()]
    if a.skip is not None:
        if not a.skip.strip():
            print('usage error: --skip-doctor-gate needs a reason', file=sys.stderr)
            return 2
        print('[SKIP] environment gate WAIVED (%s) — name this in your report.' % a.skip)
        if a.workdir:
            os.makedirs(a.workdir, exist_ok=True)
            with open(os.path.join(a.workdir, 'waivers.jsonl'), 'a', encoding='utf-8', newline='\n') as f:
                at = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
                f.write(json.dumps({'gate': 'doctor', 'reason': a.skip, 'at': at}, ensure_ascii=False, separators=(',', ':')) + '\n')
        return 0
    ok, lines = node_gates.assert_doctor(skill, a.workdir, needs)
    for line in lines:
        print(line, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
