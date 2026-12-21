# 03 Server core + HTTP API (`server/bim` top level, `bim/api`, `bim/catalog`, packaging)

## Scope

All paths relative to R = `bi-migrator_1/`. Line/byte counts from `wc -lc`.

| Path | Bytes | Lines | Kind | Status |
| --- | ---: | ---: | --- | --- |
| server/README.md | 23291 | 313 | doc | read fully |
| server/pyproject.toml | 776 | 34 | config | read fully |
| server/bim_server.egg-info/PKG-INFO | 496 | 15 | generated | read fully |
| server/bim_server.egg-info/SOURCES.txt | 1914 | 85 | generated | read fully |
| server/bim_server.egg-info/dependency_links.txt | 1 | 1 | generated | read fully (one blank line) |
| server/bim_server.egg-info/entry_points.txt | 44 | 2 | generated | read fully |
| server/bim_server.egg-info/requires.txt | 144 | 11 | generated | read fully |
| server/bim_server.egg-info/top_level.txt | 12 | 2 | generated | read fully |
| server/bim/__init__.py | 58 | 3 | code | read fully |
| server/bim/main.py | 3426 | 86 | code | read fully |
| server/bim/config.py | 3146 | 80 | code | read fully |
| server/bim/db.py | 2102 | 66 | code | read fully |
| server/bim/models.py | 14013 | 269 | code | read fully |
| server/bim/crypto.py | 1884 | 51 | code | read fully |
| server/bim/security.py | 1739 | 35 | code | read fully |
| server/bim/static.py | 1364 | 33 | code | read fully |
| server/bim/ids.py | 1059 | 35 | code | read fully |
| server/bim/common.py | 2442 | 83 | code | read fully |
| server/bim/eula.py | 1527 | 40 | code | read fully |
| server/bim/cleanup.py | 4551 | 115 | code | read fully |
| server/bim/mcp_check.py | 3913 | 79 | code | read fully |
| server/bim/platforms.py | 4652 | 116 | code | read fully |
| server/bim/questions.py | 4230 | 100 | code | read fully |
| server/bim/settings.py | 3134 | 72 | code | read fully |
| server/bim/signin_env.py | 4207 | 112 | code | read fully |
| server/bim/views.py | 4982 | 128 | code | read fully |
| server/bim/seed.py | 8694 | 169 | code | read fully |
| server/bim/assistant.py | 27660 | 489 | code | read fully |
| server/bim/results.py | 18108 | 285 | code | read fully |
| server/bim/summarize.py | 51781 | 775 | code | read fully |
| server/bim/vendor_checks.py | 16750 | 360 | code | read fully |
| server/bim/api/__init__.py | 259 | 7 | code | read fully |
| server/bim/api/system.py | 3201 | 93 | code | read fully |
| server/bim/api/projects.py | 3766 | 100 | code | read fully |
| server/bim/api/data_sources.py | 7389 | 168 | code | read fully |
| server/bim/api/extensions.py | 9079 | 208 | code | read fully |
| server/bim/api/tests.py | 5261 | 134 | code | read fully |
| server/bim/api/assistant.py | 5384 | 162 | code | read fully |
| server/bim/api/jobs.py | 64608 | 1248 | code | read fully |
| server/bim/catalog/capability-matrix.json | 8486 | 174 | data | read fully (byte-identical to `BIM_Agents/capability-matrix.json`, md5 a22ed0e7c2f60f455c3123b0ecc72699) |
| server/bim/catalog/seed.json | 55048 | 2144 | data | read fully |

Excluded (other slices): `server/bim/pipeline/**`, `server/bim_mcp/**`, `server/tests/**`. `__pycache__` folders ignored.

## Overview

(see the "Overview" block inserted below after the full read; kept here as the anchor)

