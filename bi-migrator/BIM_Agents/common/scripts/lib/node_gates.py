"""node_gates.py — environment check + phase gates for the Node.js converters
(tableau-to-powerbi, qlik-to-powerbi, powerbi-to-omni, powerbi-to-tableau,
tableau-to-streamlit, powerbi-to-streamlit, powerbi-to-quicksight, tableau-to-quicksight,
microstrategy-to-tableau).

Canonical copy: shared/lib/ (vendored into each of those plugins' scripts/lib/).
Ruby twin: shared/lib/node_gates.rb — same public API, same doctor.json /
signoff.json formats, same verdicts. tools/lint-twin-parity.rb keeps them aligned.

The converters themselves need only Node 18+. These gates turn the SKILL.md
prose ("run the doctor first", "review every gap with the user", "parity is a
hard gate") into checks that stop the run with the exact remediation.

Files:
  <WORK>/doctor.json, ~/.any-to-any-migration/doctor-<skill>.json   written by doctor
  <WORK>/signoff.json   the user's decisions: one entry per gap / non-PASS parity check

Stdlib only; Python 3.8 floor.
"""

import datetime
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

VERSION = 1
MIN_NODE = 18
DECISIONS = ['accepted', 'fixed-by-hand', 'deferred', 'recreated']

COMMON_OUTPUTS = ['migration-report.md', 'gaps.json', 'parity-plan.json', 'summary.json']
CREDENTIALS = {
    'tableau': {'required': ['TABLEAU_SERVER_URL', 'TABLEAU_PAT_NAME', 'TABLEAU_PAT_SECRET'], 'optional': ['TABLEAU_SITE_CONTENT_URL', 'TABLEAU_API_VERSION'],
                'hosts': ['$TABLEAU_SERVER_URL']},
    'tableau-db': {'required': ['TABLEAU_DB_USERNAME', 'TABLEAU_DB_PASSWORD'], 'optional': [], 'hosts': []},
    'fabric': {'required': [], 'optional': ['PBI_TENANT', 'PBI_CLIENT_ID', 'PBI_TOKEN_CACHE', 'FABRIC_ACCESS_TOKEN', 'POWERBI_ACCESS_TOKEN'],
               'hosts': ['https://login.microsoftonline.com', 'https://api.fabric.microsoft.com', 'https://api.powerbi.com']},
    'omni': {'required': ['OMNI_BASE_URL', 'OMNI_API_TOKEN'], 'optional': [], 'hosts': ['$OMNI_BASE_URL']},
    'microstrategy': {'required': ['MSTR_BASE_URL', 'MSTR_USERNAME', 'MSTR_PASSWORD', 'MSTR_PROJECT_ID'], 'optional': ['MSTR_LOGIN_MODE'],
                      'hosts': ['$MSTR_BASE_URL']},
    'aws': {'required': [], 'optional': ['AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ACCOUNT_ID', 'AWS_ACCESS_KEY_ID'], 'hosts': [],
            'note': 'the AWS CLI sign-in (profile, SSO or environment keys)', 'cli': ['aws', '--version']},
}

# needs: what each optional mode of the converter needs (doctor --need a,b)
PROFILES = {
    'tableau-to-powerbi': {'artifact': 'pbip/*.pbip', 'kind': 'pbip', 'plan_key': 'visuals',
                           'needs': {'tableau': 'download the workbook / Tableau-side parity', 'fabric': 'publish + Power BI-side parity'}},
    'qlik-to-powerbi': {'artifact': 'pbip/*.pbip', 'kind': 'pbip', 'plan_key': 'visuals',
                        'needs': {'fabric': 'publish + Power BI-side parity'}},
    'powerbi-to-omni': {'artifact': 'omni/model/*.view', 'kind': 'omni', 'plan_key': 'checks',
                        'needs': {'fabric': 'live report intake + Power BI-side parity', 'omni': 'publish + Omni-side parity'}},
    'powerbi-to-tableau': {'artifact': 'tableau/*.twb', 'kind': 'twb', 'plan_key': 'visuals',
                           'needs': {'fabric': 'live report intake + Power BI-side parity', 'tableau': 'publish + Tableau-side parity',
                                     'tableau-db': 'publish --embed-credentials'}},
    'tableau-to-streamlit': {'artifact': 'streamlit/streamlit_app.py', 'kind': 'streamlit', 'plan_key': 'visuals',
                             'needs': {'tableau': 'download the workbook / Tableau-side parity'}},
    'powerbi-to-streamlit': {'artifact': 'streamlit/streamlit_app.py', 'kind': 'streamlit', 'plan_key': 'visuals',
                             'needs': {'fabric': 'live report intake + Power BI-side parity'}},
    'powerbi-to-quicksight': {'artifact': 'quicksight/analysis.json', 'kind': 'quicksight', 'plan_key': 'visuals',
                              'needs': {'fabric': 'live report intake + Power BI-side parity', 'aws': 'deploy to Amazon Quick Sight'}},
    'tableau-to-quicksight': {'artifact': 'quicksight/analysis.json', 'kind': 'quicksight', 'plan_key': 'visuals',
                              'needs': {'tableau': 'download the workbook / Tableau-side parity', 'aws': 'deploy to Amazon Quick Sight'}},
    'microstrategy-to-tableau': {'artifact': 'tableau/*.twb', 'kind': 'twb', 'plan_key': 'visuals',
                                 'needs': {'microstrategy': 'live intake + MicroStrategy-side parity', 'tableau': 'publish + Tableau-side parity',
                                           'tableau-db': 'publish --embed-credentials'}},
}

INVALID = object()  # load_json sentinel: file exists but is not JSON


# ------------------------------------------------------------------ helpers

def _s(v):
    """String form matching Ruby's to_s for the values that appear in ids."""
    if v is None:
        return ''
    if v is True:
        return 'true'
    if v is False:
        return 'false'
    return str(v)


def skill_name(scripts_dir):
    """skill dir = parent of the scripts/ dir the CLI lives in"""
    return os.path.basename(os.path.dirname(os.path.abspath(scripts_dir)))


# any other <source>-to-powerbi converter: PBIP output, Fabric for publish + Power BI-side
# parity, plus the source-access needs it declares in gate-profile.json next to this file:
#   {"needs": {"looker": "live parity"}, "credentials": {"looker": {"required": [...], "optional": [...], "hosts": ["$URL_VAR"]}}}
PBIP_DEFAULT = {'artifact': 'pbip/*.pbip', 'kind': 'pbip', 'plan_key': 'visuals',
                'needs': {'fabric': 'publish + Power BI-side parity'}}


def local_profile():
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gate-profile.json')
    d = load_json(p)
    return d if isinstance(d, dict) else {}


def profile(skill):
    if skill not in PROFILES and str(skill).endswith('-to-powerbi'):
        loc = local_profile()
        needs = dict(PBIP_DEFAULT['needs'])
        needs.update(loc.get('needs') or {})
        return dict(PBIP_DEFAULT, needs=needs, credentials=loc.get('credentials') or {})
    if skill not in PROFILES:
        raise ValueError("unknown skill '%s' (known: %s); pass --skill" % (skill, ', '.join(PROFILES)))
    return PROFILES[skill]


def load_json(path):
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding='utf-8-sig') as f:
            return json.load(f)
    except ValueError:
        return INVALID


def write_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(json.dumps(obj, indent=2, ensure_ascii=False) + '\n')
    return path


def item_id(item, fields):
    """stable id for a gap / parity result: first 10 hex of sha1 over its identifying fields"""
    return hashlib.sha1('\u0001'.join(_s(item.get(f)) for f in fields).encode('utf-8')).hexdigest()[:10]


def gap_id(gap):
    return item_id(gap, ['kind', 'table', 'page', 'field', 'detail'])


def parity_id(result):
    return item_id(result, ['page', 'worksheet', 'visualId', 'title', 'n', 'kind'])


def home_dir():
    return os.path.join(os.path.expanduser('~'), '.any-to-any-migration')


def _utcnow():
    return datetime.datetime.now(datetime.timezone.utc)


# ------------------------------------------------------------------ doctor

def node_version():
    try:
        out = subprocess.run(['node', '--version'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True, check=False)
    except OSError:
        return None
    if out.returncode != 0:
        return None
    m = re.match(r'v?(\d+)\.(\d+)\.(\d+)', out.stdout.strip())
    return [int(m.group(1)), int(m.group(2)), int(m.group(3))] if m else None


def reachable(url, timeout=8):
    u = urllib.parse.urlparse(url)
    if u.scheme not in ('http', 'https'):
        return [False, 'not an http(s) URL']
    try:
        req = urllib.request.Request(url, method='HEAD')
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return [True, 'HTTP %s' % res.status]
    except urllib.error.HTTPError as e:
        return [True, 'HTTP %s' % e.code]
    except Exception as e:  # noqa: BLE001 — any network failure is "unreachable"
        return [False, type(e).__name__]


def _host(url):
    return urllib.parse.urlparse(url).hostname or url


def doctor(skill, skill_dir, workdir=None, needs=None, online=False):
    needs = list(needs or [])
    prof = profile(skill)
    checks = []

    def add(id_, level, ok, detail):
        checks.append({'id': id_, 'level': level, 'ok': ok, 'detail': detail})

    v = node_version()
    if v is None:
        add('node', 'fail', False, 'node not found on PATH — install Node.js 18+ (https://nodejs.org) and reopen the shell')
    else:
        add('node', 'fail', v[0] >= MIN_NODE, 'node %s%s' % ('.'.join(map(str, v)), '' if v[0] >= MIN_NODE else ' — need %d+' % MIN_NODE))

    for rel in ['scripts/migrate.mjs', 'scripts/parity.mjs', 'scripts/lib/powerbi/args.mjs']:
        p = os.path.join(skill_dir, rel)
        if not os.path.isfile(p):
            add('file:' + rel, 'fail', False, rel + ' missing — reinstall the plugin')
            continue
        if not (v and v[0] >= MIN_NODE and rel.startswith('scripts/') and rel.count('/') == 1):
            continue
        r = subprocess.run(['node', '--check', p], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True, check=False)
        ok = r.returncode == 0
        add('syntax:' + rel, 'fail', ok, rel + ' parses' if ok else rel + ': ' + ''.join(r.stdout.splitlines(True)[:3]).strip())

    if workdir:
        try:
            os.makedirs(workdir, exist_ok=True)
            probe = os.path.join(workdir, '.doctor-probe-%d' % os.getpid())
            with open(probe, 'w') as f:
                f.write('ok')
            os.remove(probe)
            add('workdir', 'fail', True, '%s is writable' % workdir)
        except OSError as e:
            add('workdir', 'fail', False, '%s is not writable (%s)' % (workdir, type(e).__name__))

    unknown = [n for n in needs if n not in prof['needs']]
    if unknown:
        add('need', 'fail', False, 'unknown --need %s for %s (choose from %s)' % (', '.join(unknown), skill, ', '.join(prof['needs'])))
    for need, why in prof['needs'].items():
        cred = (prof.get('credentials') or {}).get(need) or CREDENTIALS[need]
        required = need in needs
        missing = [k for k in cred['required'] if not os.environ.get(k)]
        level = 'fail' if required else 'info'
        if not cred['required']:
            detail = '%s (%s): %s at run time, no env needed' % (need, why, cred.get('note') or 'device-code sign-in')
        elif not missing:
            detail = '%s (%s): %s set' % (need, why, ', '.join(cred['required']))
        else:
            detail = '%s (%s): missing %s%s' % (need, why, ', '.join(missing), '' if required else ' — only needed for that mode')
        add('credentials:' + need, level, not missing, detail)
        if cred.get('cli') and required:
            try:
                cli_ok = subprocess.run(cred['cli'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT).returncode == 0
            except OSError:
                cli_ok = False
            add('cli:' + cred['cli'][0], 'fail', cli_ok, ('%s CLI found' % cred['cli'][0]) if cli_ok else ('%s CLI not found on PATH — install it and sign in (for AWS: https://aws.amazon.com/cli/, then aws configure or aws sso login)' % cred['cli'][0]))
        if not (online and required):
            continue
        for h in cred['hosts']:
            url = os.environ.get(h[1:], '') if h.startswith('$') else h
            if not url:
                continue
            ok, how = reachable(url)
            add('reach:' + _host(url), 'fail', ok, '%s: %s' % (_host(url), ('reachable (%s)' % how) if ok else ('unreachable (%s) — check proxy / VPN' % how)))

    passed = not any(c['level'] == 'fail' and not c['ok'] for c in checks)
    return {'version': VERSION, 'skill': skill, 'pass': passed, 'runtime': 'python %d.%d.%d' % sys.version_info[:3],
            'node': '.'.join(map(str, v)) if v else None, 'needs': needs, 'online': online,
            'ran_at': _utcnow().strftime('%Y-%m-%dT%H:%M:%SZ'), 'checks': checks}


def write_doctor(report, workdir=None):
    paths = [write_json(os.path.join(home_dir(), 'doctor-%s.json' % report['skill']), report)]
    if workdir:
        paths.append(write_json(os.path.join(workdir, 'doctor.json'), report))
    return paths


# ------------------------------------------------------------------ gates
# Every gate returns [ok, lines]; the CLI prints the lines and exits 0 / 1.

def assert_doctor(skill, workdir=None, needs=None):
    needs = list(needs or [])
    candidates = ([os.path.join(workdir, 'doctor.json')] if workdir else []) + [os.path.join(home_dir(), 'doctor-%s.json' % skill)]
    path = next((p for p in candidates if os.path.isfile(p)), None)
    fix = 'run: ruby scripts/doctor.rb%s%s   (or python scripts/doctor.py ...)' % (
        ' --workdir %s' % workdir if workdir else '', ' --need %s' % ','.join(needs) if needs else '')
    if not path:
        return [False, ['[FAIL] environment gate — no doctor report found (the environment check never ran).', '       ' + fix]]
    d = load_json(path)
    if not isinstance(d, dict):
        return [False, ['[FAIL] environment gate — %s is not valid JSON.' % path, '       ' + fix]]
    if d.get('skill') != skill:
        return [False, ["[FAIL] environment gate — %s is for '%s', not '%s'." % (path, d.get('skill'), skill), '       ' + fix]]
    if not d.get('pass'):
        bad = ['       - %s: %s' % (c.get('id'), c.get('detail')) for c in d.get('checks') or [] if c.get('level') == 'fail' and not c.get('ok')]
        return [False, ['[FAIL] environment gate — the last doctor run FAILED (%s):' % path] + bad + ['       fix the items above, then ' + fix]]
    missing = [n for n in needs if n not in (d.get('needs') or [])]
    if missing:
        return [False, ['[FAIL] environment gate — the doctor did not check %s (this run needs it).' % ', '.join(missing), '       ' + fix]]
    try:
        ran = datetime.datetime.fromisoformat(str(d.get('ran_at')).replace('Z', '+00:00'))
        if ran.tzinfo is None:
            ran = ran.replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        return [False, ['[FAIL] environment gate — %s has no valid ran_at.' % path, '       ' + fix]]
    age_h = round((_utcnow() - ran).total_seconds() / 3600.0, 1)
    lines = ['[PASS] environment gate — doctor passed %s h ago (%s)' % (age_h, path)]
    if age_h > 168:
        lines.append('       WARN: older than 7 days — re-run the doctor if anything changed.')
    return [True, lines]


def artifact_check(kind, path):
    try:
        with open(path, encoding='utf-8-sig') as f:
            text = f.read()
        if kind == 'pbip':
            json.loads(text)
            base = re.sub(r'\.pbip\Z', '', path, flags=re.I)
            if not os.path.isdir(base + '.SemanticModel'):
                return os.path.basename(base) + '.SemanticModel/ missing'
            if not os.path.isdir(base + '.Report'):
                return os.path.basename(base) + '.Report/ missing'
        elif kind == 'omni':
            if not text.strip():
                return 'empty view file'
        elif kind == 'quicksight':
            d = json.loads(text).get('Definition')
            if not (isinstance(d, dict) and isinstance(d.get('Sheets'), list) and d['Sheets']):
                return 'no Definition.Sheets'
            if not glob.glob(os.path.join(os.path.dirname(path), 'datasets', '*.json')):
                return 'no datasets/*.json next to it'
            v = load_json(os.path.join(os.path.dirname(os.path.dirname(path)), 'validation.json'))
            if isinstance(v, dict) and isinstance(v.get('errors'), list) and v['errors']:
                return 'validation.json lists %d error(s)' % len(v['errors'])
        elif kind == 'twb':
            if not re.search(r'<workbook[\s>]', text):
                return 'no <workbook> root'
            import xml.etree.ElementTree as ET  # stdlib; parse only, no external entities fetched
            ET.fromstring(text.encode('utf-8'))
            if '<datasource ' not in text:
                return 'no <datasource>'
        elif kind == 'streamlit':
            if 'import streamlit' not in text:
                return 'not a Streamlit entry script (no import streamlit)'
            app = os.path.dirname(path)
            for f in ('queries.py', 'common.py'):
                if not os.path.isfile(os.path.join(app, f)):
                    return f + ' missing next to it'
            with open(os.path.join(app, 'queries.py'), encoding='utf-8-sig') as f:
                if 'QUERIES = {' not in f.read():
                    return 'queries.py has no QUERIES table'
    except ValueError as e:
        return 'invalid JSON (%s)' % str(e)[:80]
    except Exception as e:  # noqa: BLE001
        return 'unreadable (%s: %s)' % (type(e).__name__, str(e)[:80])
    return None


def assert_outputs(skill, work, max_gaps=None):
    prof = profile(skill)
    errs = []
    for f in COMMON_OUTPUTS:
        if not os.path.isfile(os.path.join(work, f)):
            errs.append(f + ' missing')
    arts = sorted(glob.glob(os.path.join(work, prof['artifact'])))
    if not arts:
        errs.append('no %s — migrate.mjs did not finish' % prof['artifact'])
    for a in arts:
        e = artifact_check(prof['kind'], a)
        if e:
            errs.append('%s: %s' % (os.path.relpath(a, work).replace(os.sep, '/'), e))
    gaps = load_json(os.path.join(work, 'gaps.json'))
    summary = load_json(os.path.join(work, 'summary.json'))
    plan = load_json(os.path.join(work, 'parity-plan.json'))
    for f, j in (('gaps.json', gaps), ('summary.json', summary), ('parity-plan.json', plan)):
        if j is INVALID:
            errs.append(f + ' is not valid JSON')
    gap_list = (gaps.get('gaps') or []) if isinstance(gaps, dict) else []
    if isinstance(gaps, dict) and not isinstance(gaps.get('gaps'), list):
        errs.append('gaps.json has no "gaps" array')
    checks = (plan.get(prof['plan_key']) or []) if isinstance(plan, dict) else []
    if isinstance(plan, dict) and not checks:
        errs.append('parity-plan.json has no %s — nothing can be verified, so the parity gate cannot pass' % prof['plan_key'])
    if max_gaps is not None and len(gap_list) > max_gaps:
        errs.append('%d gaps > --max-gaps %d' % (len(gap_list), max_gaps))
    if errs:
        return [False, ['[FAIL] output gate — the conversion output is incomplete:'] + ['       - ' + e for e in errs] +
                ['       re-run migrate.mjs into the same --out, then this gate.']]
    by_kind = {}
    for g in gap_list:
        by_kind[_s(g.get('kind'))] = by_kind.get(_s(g.get('kind')), 0) + 1
    kinds = '' if not by_kind else ' (%s)' % ', '.join('%s %d' % (k, n) for k, n in by_kind.items())
    return [True, ['[PASS] output gate — %d artifact(s), %d parity check(s), %d gap(s)%s' % (len(arts), len(checks), len(gap_list), kinds)]]


def signoff_path(work):
    return os.path.join(work, 'signoff.json')


def signed(entry):
    return (isinstance(entry, dict) and _s(entry.get('decision')) in DECISIONS
            and _s(entry.get('reason')).strip() != '' and _s(entry.get('by')).strip() != '')


def signoff_template(work):
    """write/merge signoff.json with an empty entry for every unsigned gap / parity result"""
    so = load_json(signoff_path(work))
    if not isinstance(so, dict):
        so = {}
    so['_how'] = 'One entry per item: decision = %s; reason and by (who agreed) are required.' % ' | '.join(DECISIONS)
    so.setdefault('gaps', {})
    so.setdefault('parity', {})
    gaps = load_json(os.path.join(work, 'gaps.json'))
    for g in (gaps.get('gaps') or []) if isinstance(gaps, dict) else []:
        where = ' / '.join(_s(g.get(k)) for k in ('table', 'page', 'field') if g.get(k) is not None)
        so['gaps'].setdefault(gap_id(g), {'what': '%s: %s — %s' % (_s(g.get('kind')), where, _s(g.get('detail'))[:160]), 'decision': '', 'reason': '', 'by': ''})
    par = load_json(os.path.join(work, 'parity.json'))
    for r in (par.get('results') or []) if isinstance(par, dict) else []:
        if r.get('verdict') == 'PASS':
            continue
        where = ' / '.join(_s(x) for x in (r.get('page'), r.get('worksheet') or r.get('title')) if x is not None)
        so['parity'].setdefault(parity_id(r), {'what': '%s: %s' % (_s(r.get('verdict')), where), 'decision': '', 'reason': '', 'by': ''})
    return write_json(signoff_path(work), so)


def assert_gaps_reviewed(work):
    gaps = load_json(os.path.join(work, 'gaps.json'))
    if not isinstance(gaps, dict):
        return [False, ['[FAIL] gap-review gate — gaps.json missing or invalid; run migrate.mjs first.']]
    so = load_json(signoff_path(work))
    signed_map = so.get('gaps') if isinstance(so, dict) and isinstance(so.get('gaps'), dict) else {}
    all_gaps = gaps.get('gaps') or []
    open_items = [g for g in all_gaps if not signed(signed_map.get(gap_id(g)))]
    if not open_items:
        sec = sum(1 for g in all_gaps if g.get('kind') == 'security')
        return [True, ['[PASS] gap-review gate — all %d gap(s) signed off%s.' % (len(all_gaps), ' (incl. %d security/RLS)' % sec if sec else '')]]
    lines = ['[FAIL] gap-review gate — %d of %d gap(s) have no sign-off in %s:' % (len(open_items), len(all_gaps), signoff_path(work))]
    for g in open_items[:25]:
        lines.append('       - [%s] %s%s: %s' % (gap_id(g), _s(g.get('kind')), ' (RLS — never drop silently)' if g.get('kind') == 'security' else '', _s(g.get('detail'))[:140]))
    if len(open_items) > 25:
        lines.append('       … and %d more' % (len(open_items) - 25))
    lines.append('       Review each with the user, then fill decision / reason / by (template: --write-template).')
    return [False, lines]


def assert_parity(work):
    ppath = os.path.join(work, 'parity.json')
    par = load_json(ppath)
    if not isinstance(par, dict):
        return [False, ['[FAIL] parity gate — parity.json missing or invalid: run node scripts/parity.mjs --work <WORK> first.']]
    summ = os.path.join(work, 'summary.json')
    if os.path.isfile(summ) and os.path.getmtime(ppath) < os.path.getmtime(summ):
        return [False, ['[FAIL] parity gate — parity.json is older than the last migrate.mjs run (stale): re-run parity.mjs.']]
    results = par.get('results') or []
    if not results:
        return [False, ['[FAIL] parity gate — parity.json has no results.']]
    so = load_json(signoff_path(work))
    signed_map = so.get('parity') if isinstance(so, dict) and isinstance(so.get('parity'), dict) else {}
    passed = sum(1 for r in results if r.get('verdict') == 'PASS')
    open_items = [r for r in results if r.get('verdict') != 'PASS' and not signed(signed_map.get(parity_id(r)))]
    accepted = len(results) - passed - len(open_items)
    if not open_items:
        return [True, ['[PASS] parity gate — %d PASS, %d non-PASS accepted by the user, of %d.' % (passed, accepted, len(results))]]
    lines = ['[FAIL] parity gate — %d check(s) neither PASS nor signed off:' % len(open_items)]
    for r in open_items[:25]:
        where = ' / '.join(_s(x) for x in (r.get('page'), r.get('worksheet') or r.get('title')) if x is not None)
        lines.append('       - [%s] %s %s: %s' % (parity_id(r), _s(r.get('verdict')), where, _s(r.get('detail'))[:120]))
    lines.append('       Fix the cause and re-run migrate + parity, or explain each to the user and record their decision in signoff.json (--write-template).')
    return [False, lines]
