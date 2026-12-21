"""Build the file side of "Skills Export/" for the hub architecture:

    Read(any tool) --> BI Summary (plain English + neutral formulas) --> Write(any tool)

  read/read-<tool>/   source-side files only: discovery, auth, API clients, parsers,
                      assessment/, extract-to-warehouse/, samples/ (no translators)
  write/write-<tool>/ target-side, source-neutral builders only (no X-to-<tool> translators)
  common/             gate + doctor scripts shared by the Node-based writers

Copies only (plugins/ and shared/ are never modified). Hand-written docs (README, contracts/,
agents/, bi-summarizer/, refs/*.md under read/ and write/) are kept when re-run; only
scripts/, samples/, assessment/, extract-to-warehouse/, authoring/, MANIFEST.json and the
generated part of each SKILL.md are rebuilt.

usage: python build_export.py <repo_root>
"""
import hashlib, json, os, re, shutil, sys
from collections import defaultdict

ROOT = os.path.abspath(sys.argv[1])
PLUGINS = os.path.join(ROOT, "plugins")
SHARED = os.path.join(ROOT, "shared")
OUT = os.path.join(ROOT, "Skills Export")
SKIP_DIRS = {"node_modules", "__pycache__", ".pytest_cache", "test", "tests", "testdata", "dev"}
SKIP_EXT = {".pyc"}
RANK = {"gold": 0, "live": 1, "foundation": 2, "scaffold": 3, "unlisted": 4}

maturity = {}
for line in open(os.path.join(ROOT, "AGENTS.md"), encoding="utf-8"):
    m = re.match(r"\|[^|]*\|\s*`([a-z0-9-]+)`\s*\|\s*([a-z]+)\s*\|", line)
    if m:
        maturity[m.group(1)] = m.group(2)
mat = lambda s: maturity.get(s, "unlisted")

# ------------------------------------------------------------ read-side classification
TOKENS = {
    "tableau": r"tableau|twb|tds|tcalc|vds|published[-_]?d(ata)?s(ource)?|custom-views|land-extracts|hyper",
    "powerbi": r"pbi|pbix|pbir|powerbi|fabric|tmdl|tmsl|bookmark|report-classic|model-pbix",
    "qlik": r"qlik|qvs|qvf|qdisc|qconn|qix", "thoughtspot": r"thoughtspot|ts-api|ts_api|ts_discover|tml",
    "quicksight": r"quicksight|qs[-_]", "looker": r"looker|lookml|lkml", "cognos": r"cognos",
    "microstrategy": r"mstr|microstrategy", "sisense": r"sisense|elasticube|jaql",
    "gooddata": r"gooddata|gd[-_]", "domo": r"domo", "hex": r"hex", "mode": r"mode[-_]|mode\.",
    "metabase": r"metabase|mbql", "streamlit": r"streamlit", "spotfire": r"spotfire|dxp", "omni": r"omni",
}
READ_VERBS = (r"fetch|discover|extract|parse|parser|api|rest|client|capture|render|connections?|source|read|"
              r"export|audit|inventory|harvest|token|setup|login|auth|freshness|signature|import|land|snapshot|"
              r"crawl|download|resolve|scan|census|probe|session|unbuild|screenshot|shim")
READERS = {
    "twb.mjs": "tableau", "xml.mjs": "tableau", "tcalc-parse.mjs": "tableau", "tableau-rest.mjs": "tableau",
    "tableau_rest.py": "tableau", "tableau_rest.rb": "tableau",
    "pbi-read.mjs": "powerbi", "tmdl.mjs": "powerbi", "daxparse.mjs": "powerbi", "mparse.mjs": "powerbi",
    "calctable.mjs": "powerbi",
    "qvs.mjs": "qlik", "qdisc.mjs": "qlik", "qconn.mjs": "qlik", "qlik-connections.mjs": "qlik",
    "lkml.mjs": "looker", "hex_yaml.py": "hex", "pmbql-normalize.mjs": "metabase",
}
WRITE_FORCE = re.compile(r"^(test[-_])?build|sigma|workbook|post-and-readback|put-layout|enhance|cleanup-orphan|find-or-pick-dm|reuse|converter|[-_]dm[-_]signature")
EXTRA_READ = {
    "thoughtspot-to-sigma": {"scripts/ts_discover.py"},
    "gooddata-to-sigma": {"scripts/discover.py", "scripts/discover_platform.py"},
    "sisense-to-sigma": {"scripts/discover.py"},
    "streamlit-to-sigma": {"converter/analyzer.py"},
    "cognos-to-sigma": {"converter/cognos-fm.ts"},
    "qlik-to-sigma": {"scripts/qlik_load_script.py", "scripts/qlik_object_props.py",
                      "scripts/qlik_design_manifest.py", "scripts/qlik-screenshot.py", "scripts/qlik-onprem-shim.py"},
    "spotfire-to-sigma": {"scripts/inspect_dxp.py"},
}


def is_read(rel, src, skill):
    parts = rel.split("/")
    base = parts[-1]
    low = base.lower()
    if rel in EXTRA_READ.get(skill, ()):
        return True
    if READERS.get(base) == src:
        return True
    if low.startswith(("test", "skill.md", "quickstart")) or WRITE_FORCE.search(low):
        return False
    if re.search(TOKENS[src], low) and re.search(READ_VERBS, low):
        return True
    if re.match(r"(fetch|extract|parse)[-_]", low) or re.match(rf"get[-_]({TOKENS[src]})", low):
        return True
    return False


def walk(d):
    for cur, dirs, files in os.walk(d):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            if os.path.splitext(f)[1] not in SKIP_EXT:
                full = os.path.join(cur, f)
                yield full, os.path.relpath(full, d).replace("\\", "/")


# ------------------------------------------------------------ import closure
IMPORT_RES = [
    (".mjs", re.compile(r"""(?:from|import)\s+['"](\.{1,2}/[^'"]+)['"]""")),
    (".ts", re.compile(r"""(?:from|import)\s+['"](\.{1,2}/[^'"]+)['"]""")),
    (".rb", re.compile(r"""require_relative\s+['"]([^'"]+)['"]""")),
    (".py", re.compile(r"""^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))""", re.M)),
]


def deps_of(full):
    ext = os.path.splitext(full)[1]
    try:
        text = open(full, encoding="utf-8", errors="replace").read()
    except OSError:
        return []
    here = os.path.dirname(full)
    out = []
    for e, rx in IMPORT_RES:
        if e != ext:
            continue
        for m in rx.finditer(text):
            if ext == ".py":
                mod = m.group(1) or m.group(2)
                for base in (here, os.path.join(here, "lib")):
                    cand = os.path.join(base, *mod.split(".")) + ".py"
                    if os.path.isfile(cand):
                        out.append(cand)
            else:
                spec = m.group(1)
                for cand in (os.path.join(here, spec), os.path.join(here, spec + ext),
                             os.path.join(here, spec + ".mjs"), os.path.join(here, spec + ".rb")):
                    if os.path.isfile(cand):
                        out.append(os.path.normpath(cand))
                        break
    return out


# ------------------------------------------------------------ plan
class Skill:
    def __init__(self, path):
        self.path = path
        self.files = {}      # dest rel -> (src full, origin)
        self.variants = defaultdict(list)

    def add(self, rel, full, origin, prio=4):
        rel = rel.replace("\\", "/")
        if rel in self.files:
            prev_full, prev_origin, prev_prio = self.files[rel]
            if digest(prev_full) == digest(full):
                return
            if prio < prev_prio:
                self.variants[rel].append(prev_origin)
                self.files[rel] = (full, origin, prio)
            else:
                self.variants[rel].append(origin)
            return
        self.files[rel] = (full, origin, prio)


_dig = {}
def digest(p):
    if p not in _dig:
        _dig[p] = hashlib.sha1(open(p, "rb").read()).hexdigest()
    return _dig[p]


skills = {}
def skill(side, tool):
    key = f"{side}/{side}-{tool}"
    return skills.setdefault(key, Skill(os.path.join(OUT, side, f"{side}-{tool}")))


pairs = []
for plugin in sorted(os.listdir(PLUGINS)):
    sk = os.path.join(PLUGINS, plugin, "skills")
    if not os.path.isdir(sk):
        continue
    for name in sorted(os.listdir(sk)):
        sdir = os.path.join(sk, name)
        origin = f"plugins/{plugin}/skills/{name}"
        if plugin == "sigma-authoring":
            for full, rel in walk(sdir):
                skill("write", "sigma").add(f"authoring/{name}/{rel}", full, origin, 0)
            continue
        if name.endswith("-assessment"):
            tool = name[: -len("-assessment")]
            for full, rel in walk(sdir):
                skill("read", tool).add(f"assessment/{rel}", full, origin, 0)
            continue
        m = re.fullmatch(r"([a-z]+)-to-([a-z]+)", name)
        if not m:  # tableau-vds-to-cdw, *-import-to-snowflake: source -> warehouse landing
            tool = name.split("-")[0]
            for full, rel in walk(sdir):
                skill("read", tool).add(f"extract-to-warehouse/{name}/{rel}", full, origin, 0)
            continue
        src, tgt = m.groups()
        pairs.append({"source": src, "target": tgt, "skill": name, "maturity": mat(name), "original_path": origin + "/"})
        rd = skill("read", src)
        prio = RANK[mat(name)]
        todo = []
        for full, rel in walk(sdir):
            if rel.startswith("fixtures/"):
                rd.add("samples/" + rel[len("fixtures/"):], full, origin, prio)
            elif is_read(rel, src, name):
                todo.append((full, rel))
        seen = set()
        while todo:  # reader files + their relative-import closure
            full, rel = todo.pop()
            if full in seen:
                continue
            seen.add(full)
            rd.add(rel, full, origin, prio)
            for dep in deps_of(full):
                drel = os.path.relpath(dep, sdir).replace("\\", "/")
                if not drel.startswith(".."):
                    todo.append((dep, drel))

# ------------------------------------------------------------ write side: source-neutral builders
def add_shared(sk, sub, dest, keep=lambda rel: True):
    base = os.path.join(SHARED, sub)
    for full, rel in walk(base):
        if re.search(r"(^|/)test[-_]|\.test\.", rel) or not keep(rel):
            continue
        sk.add(f"{dest}/{rel}" if dest else rel, full, f"shared/{sub}", 0)


SIGMA_LIB_EXCLUDE = re.compile(r"^(powerbi|quicksight|streamlit)/|^tableau_rest\.|^node_gates\.")
ws = skill("write", "sigma")
add_shared(ws, "scripts", "scripts", lambda r: not r.startswith(("node-gates/", "testdata/")))
add_shared(ws, "lib", "scripts/lib", lambda r: not SIGMA_LIB_EXCLUDE.search(r))
add_shared(ws, "refs", "refs")
add_shared(ws, "schemas", "schemas")
add_shared(ws, "examples", "examples")

PBI_WRITE = {"kit", "pbip", "fabric", "mquery", "daxfmt", "sqlexpr", "sqlreport", "parity", "desktop", "args", "zip"}
wp = skill("write", "powerbi")
add_shared(wp, "lib/powerbi", "scripts/lib/powerbi", lambda r: r.split(".")[0] in PBI_WRITE)
dc = os.path.join(PLUGINS, "qlik-to-powerbi/skills/qlik-to-powerbi/scripts/desktop-check.mjs")
wp.add("scripts/desktop-check.mjs", dc, "plugins/qlik-to-powerbi/skills/qlik-to-powerbi", 0)

add_shared(skill("write", "quicksight"), "lib/quicksight", "scripts/lib/quicksight")
add_shared(skill("write", "streamlit"), "lib/streamlit", "scripts/lib/streamlit")
for tool, plugin, files in [("tableau", "powerbi-to-tableau", ["xmlw.mjs", "tableau-rest.mjs"]),
                            ("omni", "powerbi-to-omni", ["omni-api.mjs"])]:
    for f in files:
        full = os.path.join(PLUGINS, plugin, "skills", plugin, "scripts/lib", f)
        skill("write", tool).add(f"scripts/lib/{f}", full, f"plugins/{plugin}/skills/{plugin}", 0)

cm = Skill(os.path.join(OUT, "common"))
add_shared(cm, "scripts/node-gates", "scripts")
for f in ("node_gates.py", "node_gates.rb"):
    cm.add(f"scripts/lib/{f}", os.path.join(SHARED, "lib", f), "shared/lib", 0)
skills["common"] = cm

# ------------------------------------------------------------ self-containment fixups
# Assessment / landing skills reached into their sibling converter with paths like
# '../../domo-to-sigma/scripts/lib'. Rewrite those to the read skill's own root and pull
# the referenced files (and their requires) into read-<tool>/ so nothing points outside.
REWRITES = {}  # dest full path -> (old, new) list
SIB = re.compile(r"\.\./\.\./([a-z]+)-to-sigma/")
for key, sk in list(skills.items()):
    if not key.startswith("read/"):
        continue
    tool = key.split("read-")[1]
    conv_dir = next((os.path.join(PLUGINS, p, "skills", f"{tool}-to-sigma") for p in os.listdir(PLUGINS)
                     if os.path.isdir(os.path.join(PLUGINS, p, "skills", f"{tool}-to-sigma"))), None)
    for rel, (full, origin, prio) in list(sk.files.items()):
        if not rel.startswith(("assessment/", "extract-to-warehouse/")) or not rel.endswith((".rb", ".py", ".mjs", ".sh")):
            continue
        text = open(full, encoding="utf-8", errors="replace").read()
        if not SIB.search(text) or not conv_dir:
            continue
        depth = rel.count("/")  # dirs between skill root and the file
        up = "../" * depth
        REWRITES[rel] = (SIB, up)
        wanted = []
        for m in re.finditer(r"\.\./\.\./[a-z]+-to-sigma/([\w./-]+)", text):
            wanted.append(m.group(1).rstrip("/."))
        load_lib = any(w.rstrip("/") == "scripts/lib" for w in wanted)
        if load_lib:  # bare `require 'x'` resolved through $LOAD_PATH
            wanted += [f"scripts/lib/{n}" for n in re.findall(r"^\s*require\s+'([\w/]+)'", text, re.M)]
        todo = []
        for w in wanted:
            for cand in (w, w + ".rb", w + ".py", w + ".mjs"):
                p = os.path.join(conv_dir, cand)
                if os.path.isfile(p):
                    todo.append(p)
                    break
        seen = set()
        while todo:
            p = todo.pop()
            if p in seen:
                continue
            seen.add(p)
            sk.add(os.path.relpath(p, conv_dir).replace("\\", "/"), p, origin, prio)
            todo += [d for d in deps_of(p) if not os.path.relpath(d, conv_dir).startswith("..")]

# ------------------------------------------------------------ copy
GENERATED = {"scripts", "samples", "assessment", "extract-to-warehouse", "authoring", "schemas"}
for key, sk in skills.items():
    if os.path.isdir(sk.path):
        for d in GENERATED:
            shutil.rmtree(os.path.join(sk.path, d), ignore_errors=True)
    for rel, (full, origin, _) in sk.files.items():
        dest = os.path.join(sk.path, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copy2(full, dest)
        if key.startswith("read/") and rel in REWRITES:
            rx, up = REWRITES[rel]
            t = open(dest, encoding="utf-8", errors="replace").read()
            open(dest, "w", encoding="utf-8", newline="").write(rx.sub(up, t))
        if key == "write/write-sigma" and rel.startswith("refs/") and rel.endswith(".md"):
            t = open(dest, encoding="utf-8", errors="replace").read()
            t2 = (t.replace("full-clone path: `plugins/sigma-authoring/skills/", "path in this skill: `authoring/")
                   .replace("plugins/sigma-authoring/skills/", "authoring/")
                   .replace("shared/examples/", "examples/"))
            if t2 != t:
                open(dest, "w", encoding="utf-8", newline="").write(t2)
    by_origin = defaultdict(list)
    for rel, (full, origin, _) in sorted(sk.files.items()):
        by_origin[origin].append(rel)
    with open(os.path.join(sk.path, "MANIFEST.json"), "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"skill": os.path.basename(sk.path), "file_count": len(sk.files),
                   "copied_from": dict(sorted(by_origin.items())),
                   "skipped_variants": {r: sorted(set(v)) for r, v in sorted(sk.variants.items())}}, fh, indent=2)
        fh.write("\n")


# ------------------------------------------------------------ entry-point inventory (for SKILL.md)
def header(full):
    try:
        lines = open(full, encoding="utf-8", errors="replace").read().splitlines()[:30]
    except OSError:
        return ""
    for ln in lines:
        s = ln.strip()
        if not s or s.startswith(("#!", "import ", "from ", "require", "'use strict'", "# frozen", "# -*-", "set -", "\"\"\"", "/**")) and len(s) < 5:
            continue
        s = re.sub(r"^(#+|//+|/?\*+|\"\"\"|''')\s*", "", s).strip().rstrip('"').strip()
        if len(s) > 12 and not s.startswith(("import ", "from ", "require", "frozen_string", "-*-", "!/", "!", "usr/bin", "set -e", "encoding")):
            return s[:160].replace("|", "\\|")
    return ""


def inventory(sk, prefixes):
    rows = []
    for rel, (full, origin, _) in sorted(sk.files.items()):
        if not rel.startswith(prefixes) or not re.search(r"\.(mjs|ts|py|rb|sh|ps1)$", rel):
            continue
        rows.append(f"| `{rel}` | {header(full)} |")
    return rows


inv = {}
for key, sk in skills.items():
    if key.startswith("read/"):
        inv[key] = inventory(sk, ("scripts/", "converter/"))
    elif key.startswith("write/"):
        inv[key] = inventory(sk, ("scripts/",))
json.dump({"pairs": pairs, "inventory": inv,
           "counts": {k: len(s.files) for k, s in skills.items()},
           "has": {k: sorted({r.split("/")[0] for r in s.files}) for k, s in skills.items()}},
          open(os.path.join(OUT, "_tools", "_build.json"), "w", encoding="utf-8"), indent=2)
print({k: len(s.files) for k, s in sorted(skills.items())})
