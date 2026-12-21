#!/usr/bin/env python3
"""Phase 0 — environment check for this Node.js converter. Ruby twin: doctor.rb.

  python scripts/doctor.py [--workdir DIR] [--need fabric,tableau,omni,tableau-db] [--online] [--skill NAME] [--json]

Checks Node 18+, that the converter's scripts are intact and parse, that the
workdir is writable, and (for each --need) that the credentials that mode
needs are set — presence only, values are never printed. --online also checks
the needed hosts are reachable. Writes ~/.any-to-any-migration/doctor-<skill>.json
(+ <workdir>/doctor.json) for scripts/assert-doctor-ran.py.
Canonical copy: shared/scripts/node-gates/. Exit 0 pass, 1 fail, 2 usage.
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import node_gates  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description='Environment check for this Node.js converter.')
    ap.add_argument('--workdir')
    ap.add_argument('--need', default='', help='comma list of modes to check credentials for')
    ap.add_argument('--online', action='store_true', help='also check the needed hosts are reachable')
    ap.add_argument('--skill', help='override the skill (default: this skill directory)')
    ap.add_argument('--json', action='store_true', help='print the report as JSON')
    a = ap.parse_args()
    needs = [n.strip() for n in a.need.split(',') if n.strip()]
    skill = a.skill or node_gates.skill_name(HERE)
    try:
        rep = node_gates.doctor(skill, os.path.dirname(HERE), workdir=a.workdir, needs=needs, online=a.online)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2
    paths = node_gates.write_doctor(rep, a.workdir)
    if a.json:
        print(json.dumps(rep, indent=2, ensure_ascii=False))
    else:
        for c in rep['checks']:
            tag = '[ OK ]' if c['ok'] else '[FAIL]' if c['level'] == 'fail' else '[info]'
            print('%s %s' % (tag, c['detail']))
        print('%s: %s environment (%s) — wrote %s' % ('PASS' if rep['pass'] else 'FAIL', skill, rep['runtime'], ', '.join(paths)))
    return 0 if rep['pass'] else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
