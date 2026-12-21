#!/usr/bin/env python3
"""Parse Qlik LOAD/SQL table blocks into final warehouse-backed tables."""
import copy
import re

from qlik_load_expr import referenced_columns


# A Qlik table/field name: bare identifier, [bracketed with spaces/punctuation]
# (what Data Manager and the Qlik Sense editor emit), or "double quoted".
NAME = r'(?:\[[^\]\r\n]+\]|"[^"\r\n]+"|[A-Za-z_][A-Za-z0-9_$]*)'
LABEL = re.compile(
    r"(?im)^[ \t]*(?:(?P<no_concatenate>NOCONCATENATE)[ \t]*(?:\r?\n[ \t]*)?)?"
    r"(?P<name>" + NAME + r")[ \t]*:[ \t]*(?:\r?\n|$)"
)
DROP_TABLE = re.compile(
    r"(?im)^\s*DROP\s+TABLES?\s+(" + NAME + r"(?:\s*,\s*" + NAME + r")*)\s*;")
SQL_SELECT = re.compile(
    r'\b(?:SQL\s+)?SELECT\b(.*?)\bFROM\s+([A-Za-z0-9_."`]+)', re.IGNORECASE | re.DOTALL)
# Load-statement prefixes that still create (or extend into) a data table.
# MAPPING is deliberately absent: a mapping table is a lookup, never a model table.
LOAD_PREFIX = (
    r"(?:(?:NOCONCATENATE|GENERIC|ADD|REPLACE|ONLY|BUFFER(?:\s*\([^)]*\))?|FIRST\s+\d+"
    r"|CROSSTABLE\s*\([^)]*\)|HIERARCHY\s*\([^)]*\)|HIERARCHYBELONGSTO\s*\([^)]*\))\s+)*"
)
CROSSTABLE = re.compile(
    r"\bCROSSTABLE\s*\(\s*(" + NAME + r")\s*,\s*(" + NAME + r")(?:\s*,\s*(\d+))?\s*\)",
    re.IGNORECASE,
)
DECLARE_CALENDAR = re.compile(
    r"(?is)(" + NAME + r")\s*:\s*DECLARE\s+FIELD\s+DEFINITION\b(.*?)\bFIELDS\b(.*?);")
DERIVE_FIELDS = re.compile(
    r"(?is)\bDERIVE\s+FIELDS\s+FROM\s+FIELDS\s+(.*?)\s+USING\s+(" + NAME + r")\s*;")
FILE_EXT = r"\.(qvd|qvx|csv|txt|tsv|xlsx?|xlsm|json|xml|parquet)$"


def strip_name(name):
    """`[Order Date]` / `"Order Date"` / `Order_Date` → the bare Qlik name."""
    name = (name or "").strip()
    if len(name) >= 2 and name[0] == "[" and name[-1] == "]":
        return name[1:-1].strip()
    if len(name) >= 2 and name[0] == name[-1] and name[0] in "\"`":
        return name[1:-1].strip()
    return name


def split_names(text):
    return [strip_name(part) for part in split_fields(text) if strip_name(part)]


def split_fields(text):
    parts, current, depth, quote = [], [], 0, None
    for char in text:
        if quote:
            current.append(char)
            if char == quote:
                quote = None
        elif char in "'\"`":
            quote = char
            current.append(char)
        elif char in "([":
            depth += 1
            current.append(char)
        elif char in ")]":
            depth = max(0, depth - 1)
            current.append(char)
        elif char == "," and depth == 0:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if current:
        parts.append("".join(current))
    return parts


def clean_source(source):
    return ".".join(part.strip('"`[]') for part in source.split("."))


IDENTIFIER = re.compile(
    r'(?:(?:["`\[]?[A-Za-z_][A-Za-z0-9_$]*["`\]]?)\.)*'
    r'(?:\[(?P<bracket>[^\]]+)\]|"(?P<dquote>[^"]+)"|`(?P<bquote>[^`]+)`'
    r'|(?P<plain>[A-Za-z_][A-Za-z0-9_$]*|\*))'
)


def field_record(token, sql=False):
    token = token.strip().strip(";").strip()
    token = re.sub(r"^DISTINCT\s+", "", token, flags=re.IGNORECASE)
    if not token:
        return None
    alias = re.search(
        r'^(.*?)\s+AS\s+(' + NAME + r')$',
        token,
        re.IGNORECASE | re.DOTALL,
    )
    real = alias.group(1).strip() if alias else token
    qlik = strip_name(alias.group(2)) if alias else None
    identifier = IDENTIFIER.fullmatch(real)
    if identifier:
        physical = next(v for v in identifier.groups() if v is not None).strip()
        qlik = qlik or physical
        return {
            "qlikField": qlik,
            "realColumn": physical,
            "renamed": physical.upper() != qlik.upper(),
            "isExpression": False,
        }
    if sql or not qlik:
        return None
    dual = re.match(
        r'^Dual\s*\(\s*(' + NAME + r')\s*,\s*(' + NAME + r')\s*\)$',
        real,
        re.IGNORECASE,
    )
    if dual:
        physical = strip_name(dual.group(2))
        return {
            "qlikField": qlik,
            "realColumn": physical,
            "renamed": physical.upper() != qlik.upper(),
            "isExpression": False,
        }
    return {
        "qlikField": qlik,
        "realColumn": real.strip('"'),
        "renamed": True,
        "isExpression": True,
        "loadExpression": real.strip('"'),
        "expressionColumns": referenced_columns(real),
    }


def mask_comments(qvs):
    """Blank out // and /* */ comments, preserving offsets. `lib://` is kept."""
    def blank(match):
        return re.sub(r"[^\n]", " ", match.group(0))
    qvs = re.sub(r"/\*.*?\*/", blank, qvs, flags=re.DOTALL)
    return re.sub(r"(?m)(?<![:A-Za-z0-9])//[^\n]*", blank, qvs)


def statement_ends(qvs):
    """Offsets just past each top-level `;` (outside quotes/brackets)."""
    ends, depth, quote = [], 0, None
    for index, char in enumerate(qvs):
        if quote:
            if char == quote:
                quote = None
        elif char in "'\"`":
            quote = char
        elif char in "([":
            depth += 1
        elif char in ")]":
            depth = max(0, depth - 1)
        elif char == ";" and depth == 0:
            ends.append(index + 1)
    return ends


# A table-creating statement with no label. JOIN/KEEP/CONCATENATE/MAPPING
# prefixes are excluded: they extend an existing table or build a map.
UNLABELED_START = re.compile(
    r"(?:(?<=;)|^)(\s*)(?P<prefix>" + LOAD_PREFIX + r")"
    r"(?P<verb>LOAD|SQL\s+SELECT|SELECT)\b",
    re.IGNORECASE,
)


def lib_file_name(statement):
    lib_file = re.search(r"\bFROM\s+\[lib://[^/]+/([^]]+)\]", statement, re.IGNORECASE)
    if not lib_file:
        return None
    return re.sub(FILE_EXT, "", lib_file.group(1).split("/")[-1], flags=re.IGNORECASE)


def unlabeled_name(statement):
    name = lib_file_name(statement)
    if name:
        return name
    sql = SQL_SELECT.search(statement)
    if sql:
        return clean_source(sql.group(2)).split(".")[-1]
    return None


def table_blocks(qvs):
    masked = mask_comments(qvs)
    labels = list(LABEL.finditer(masked))
    ends = statement_ends(masked)
    unlabeled = []
    for match in UNLABELED_START.finditer(masked):
        start = match.start("prefix")
        if any(
            label.end() <= start
            and re.fullmatch(r"\s*", masked[label.end():start])
            for label in labels
        ):
            continue  # the labeled table's own first statement
        verb = match.group("verb").upper()
        if verb != "LOAD":
            prior_ends = [end for end in ends if end <= start]
            previous = masked[(prior_ends[-2] if len(prior_ends) > 1 else 0):prior_ends[-1]] \
                if prior_ends else ""
            if re.search(r"\bLOAD\b", previous, re.IGNORECASE) and not re.search(
                    r"\b(FROM|RESIDENT|INLINE|AUTOGENERATE)\b", previous, re.IGNORECASE):
                continue  # the source of a preceding load, not a table of its own
        stop = next((end for end in ends if end > start), len(masked))
        statement = masked[start:stop]
        if verb == "LOAD" and not re.search(
                r"\b(FROM|RESIDENT|INLINE|AUTOGENERATE)\b", statement, re.IGNORECASE):
            # Preceding load: the table's source is the SQL SELECT that follows.
            stop = next((end for end in ends if end > stop), len(masked))
            statement = masked[start:stop]
        name = unlabeled_name(statement)
        if name:
            no_concatenate = bool(re.search(r"\bNOCONCATENATE\b", match.group("prefix"), re.I))
            unlabeled.append((start, stop, name, no_concatenate))

    blocks = [
        (
            match.start(),
            match.end(),
            strip_name(match.group("name")),
            True,
            bool(match.group("no_concatenate")),
        )
        for match in labels
    ]
    blocks += [
        (start, start, name, False, no_concatenate)
        for start, _stop, name, no_concatenate in unlabeled
    ]
    blocks.sort()
    for index, (begin, body_start, name, labeled, no_concatenate) in enumerate(blocks):
        end = blocks[index + 1][0] if index + 1 < len(blocks) else len(masked)
        body = masked[body_start:end]
        if labeled:
            no_concatenate = no_concatenate or bool(
                re.match(r"\s*NOCONCATENATE\b", body, re.IGNORECASE)
            )
        yield name, body, labeled, no_concatenate


def apply_auto_concatenate(records):
    """Mirror Qlik auto-concatenation across labeled and unlabeled loads."""
    kept, seen = [], set()
    for record in records:
        signature = frozenset(field["qlikField"].upper() for field in record["fields"])
        if signature in seen and not record["_no_concatenate"]:
            continue
        if signature not in seen:
            seen.add(signature)
        kept.append(record)
    return kept


def inline_header(block):
    """Column names of a `LOAD * INLINE [ ... ]` block (its first data line)."""
    inline = re.search(r"\bINLINE\s*\[\s*\r?\n?([^\r\n]*)", block, re.IGNORECASE)
    if not inline:
        return []
    delimiter = re.search(r"delimiter\s+is\s+'([^']*)'", block, re.IGNORECASE)
    sep = delimiter.group(1) if delimiter else ","
    sep = {"\\t": "\t", "spaces": " "}.get(sep, sep) or ","
    return [strip_name(part) for part in inline.group(1).split(sep) if strip_name(part)]


def crosstable_fields(block, fields):
    """CROSSTABLE(attr, data, n) LOAD a, b, c... → a..(n) + attr + data."""
    cross = CROSSTABLE.search(block)
    if not cross:
        return fields
    qualifiers = int(cross.group(3) or 1)
    kept = [field for field in fields if field][:qualifiers]
    for name in (strip_name(cross.group(1)), strip_name(cross.group(2))):
        kept.append({"qlikField": name, "realColumn": name, "renamed": False,
                     "isExpression": False, "crosstable": True})
    return kept


def parse_raw(qvs):
    records = []
    for name, block, labeled, no_concatenate in table_blocks(qvs):
        sql_match = SQL_SELECT.search(block)
        load_match = re.search(
            r'^\s*' + LOAD_PREFIX + r'LOAD\b'
            r'(.*?)(?=\bRESIDENT\b|\bFROM\s+\[|\bAUTOGENERATE\b|\bINLINE\b|;)',
            block,
            re.IGNORECASE | re.DOTALL,
        )
        if load_match:
            tokens = split_fields(load_match.group(1))
            fields = [field_record(token) for token in tokens]
            resident = re.search(r"\bRESIDENT\s+(" + NAME + r")", block, re.IGNORECASE)
            lib_file = lib_file_name(block)
            special = re.search(r"\b(INLINE|AUTOGENERATE)\b", block, re.IGNORECASE)
            if sql_match:
                source = clean_source(sql_match.group(2))
            elif resident:
                source = f"RESIDENT {strip_name(resident.group(1))}"
            elif lib_file:
                source = lib_file
            else:
                source = special.group(1).upper() if special else "?"
            if source == "INLINE" and any(f and f["realColumn"] == "*" for f in fields):
                fields = [f for f in fields if f and f["realColumn"] != "*"] + [
                    {"qlikField": col, "realColumn": col, "renamed": False, "isExpression": False}
                    for col in inline_header(block)]
            fields = crosstable_fields(block, fields)
        elif sql_match and not block[:sql_match.start()].strip():
            fields = [field_record(token, sql=True) for token in split_fields(sql_match.group(1))]
            source = clean_source(sql_match.group(2))
        else:
            continue
        fields = [field for field in fields if field]
        if fields:
            records.append({"qlikTable": name, "sourceTable": source, "fields": fields,
                            "_labeled": labeled, "_no_concatenate": no_concatenate})
    records = apply_auto_concatenate(records)
    for record in records:
        record.pop("_labeled", None)
        record.pop("_no_concatenate", None)
    return records


def calendar_definitions(qvs):
    """`[cal]: DECLARE FIELD DEFINITION ... FIELDS expr AS [Name] Tagged (...), ...;`
    → {cal: [(name, expression-with-$1, hidden)]}."""
    masked = mask_comments(qvs)
    definitions = {}
    for match in DECLARE_CALENDAR.finditer(masked):
        name, header, body = strip_name(match.group(1)), match.group(2), match.group(3)
        is_date = "$date" in header.lower()
        fields = []
        for token in split_fields(body):
            token = token.strip()
            tagged = re.search(r"\bTagged\s*\((.*?)\)\s*$", token, re.IGNORECASE | re.DOTALL)
            tags = tagged.group(1).lower() if tagged else ""
            if tagged:
                token = token[:tagged.start()].strip()
            alias = re.search(r"^(.*?)\s+AS\s+(" + NAME + r")$", token, re.IGNORECASE | re.DOTALL)
            if not alias:
                continue
            expression = alias.group(1).strip()
            if is_date:
                # Floor() of a date-tagged field is the date itself (time part dropped).
                expression = re.sub(r"\bFloor\s*\(\s*\$1\s*\)", "$1", expression, flags=re.IGNORECASE)
            fields.append((strip_name(alias.group(2)), expression, "$hidden" in tags))
        definitions[name.upper()] = (name, fields)
    return definitions


def derived_fields(qvs, records):
    """Expand `DERIVE FIELDS FROM FIELDS a, b USING [cal];` into expression fields
    `a.cal.Name` on the table that owns `a` — the names Qlik charts reference."""
    definitions = calendar_definitions(qvs)
    if not definitions:
        return
    masked = mask_comments(qvs)
    owners = {}
    for record in records:
        for field in record["fields"]:
            owners.setdefault(field["qlikField"].upper(), (record, field))
    for match in DERIVE_FIELDS.finditer(masked):
        definition = definitions.get(strip_name(match.group(2)).upper())
        if not definition:
            continue
        cal_name, cal_fields = definition
        for base in split_names(match.group(1)):
            owner = owners.get(base.upper())
            if not owner:
                continue
            record, base_field = owner
            existing = {f["qlikField"].upper() for f in record["fields"]}
            for name, expression, hidden in cal_fields:
                if hidden:
                    continue
                derived = f"{base}.{cal_name}.{name}"
                if derived.upper() in existing:
                    continue
                load_expression = expression.replace("$1", f"[{base}]")
                record["fields"].append({
                    "qlikField": derived,
                    "realColumn": load_expression,
                    "renamed": True,
                    "isExpression": True,
                    "loadExpression": load_expression,
                    "expressionColumns": [base],
                    "derivedFrom": base,
                })


def dropped_tables(qvs):
    names = set()
    for group in DROP_TABLE.findall(mask_comments(qvs)):
        names.update(name.upper() for name in split_names(group))
    return names


def parse_reconcile(qvs):
    raw = parse_raw(qvs)
    by_name = {record["qlikTable"].upper(): record for record in raw}

    def resolve(record, seen=None):
        result = copy.deepcopy(record)
        match = re.match(r"^RESIDENT\s+(.+)$", result["sourceTable"], re.IGNORECASE)
        if not match:
            return result
        seen = set(seen or ())
        source_name = match.group(1).upper()
        if source_name in seen or source_name not in by_name:
            return result
        seen.add(source_name)
        base = resolve(by_name[source_name], seen)
        base_fields = {field["qlikField"].upper(): field for field in base["fields"]}
        result["sourceTable"] = base["sourceTable"]
        for field in result["fields"]:
            if field["isExpression"]:
                continue
            inherited = base_fields.get(field["realColumn"].upper())
            if not inherited:
                continue
            field["realColumn"] = inherited["realColumn"]
            field["renamed"] = field["realColumn"].upper() != field["qlikField"].upper()
            if inherited["isExpression"]:
                field["isExpression"] = True
                field["loadExpression"] = inherited["loadExpression"]
                field["expressionColumns"] = inherited["expressionColumns"]
        return result

    dropped = dropped_tables(qvs)
    records = [resolve(record) for record in raw if record["qlikTable"].upper() not in dropped]
    derived_fields(qvs, records)
    return records


def parse_tables(qvs):
    return [
        {
            "name": record["qlikTable"],
            "noOfRows": 0,
            "fields": [{"name": field["qlikField"]} for field in record["fields"]],
        }
        for record in parse_reconcile(qvs)
    ]
