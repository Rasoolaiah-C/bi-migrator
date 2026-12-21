import hashlib,re,collections
rows=[l.rstrip('\n').split('\t') for l in open('docs/reference/inventory.txt')]
canon={};dups=collections.defaultdict(list);src=[];tests=collections.defaultdict(list);data=collections.defaultdict(list);cfg=[];binary=[]
DATA=re.compile(r'(samples?|fixtures?(-[\w-]+)?|examples?|design|reference)/|\.(lkml|view|tmdl|tml|twb|bim|pbir|pbism|topic|lookml|qvs|xml|csv|sql|yaml|yml|html)$')
TEST=re.compile(r'(^|/)tests?/|\.test\.|\.spec\.|(^|/)test_[^/]*\.py$')
CFG=re.compile(r'(^|/)(package\.json|angular\.json|tsconfig[^/]*|pyproject\.toml|proxy\.conf\.json|\.editorconfig|\.prettierrc|\.gitignore|requirements\.txt)$')
for n,p in rows:
    n=int(n)
    if n<0: binary.append(p);continue
    h=hashlib.md5(open(p,'rb').read()).hexdigest()
    if h in canon: dups[canon[h]].append(p);continue
    canon[h]=p
    if TEST.search(p):
        tests[p.split('/tests/')[0]+'/tests' if '/tests/' in p else p.rsplit('/',1)[0]].append(p)
    elif DATA.search(p) and not p.endswith(('.py','.mjs','.rb','.ts','.js')):
        m=re.search(r'^(.*?/(samples?|fixtures?[\w-]*|examples?|design|reference))/',p)
        data[m.group(1) if m else p].append(p)
    elif CFG.search(p): cfg.append((p,n))
    else: src.append((p,n))
L=dict((p,int(n)) for n,p in rows)
ENTRY=['server/bim/main.py','server/bim_mcp/__main__.py','server/bim_mcp/app/server.py','BIM_Agents/compile/compile.mjs','web/src/main.ts','server/bim/pipeline/orchestrator.py']
src.sort(key=lambda x:(x[0] not in ENTRY, ENTRY.index(x[0]) if x[0] in ENTRY else 0, x[0]))
out=['# Ingestion progress','','## Phases','- [x] Phase 1 Inventory','- [ ] Phase 2 Dependency scan','- [ ] Phase 3 Read and document','- [ ] Phase 4 Synthesis','- [ ] Phase 5 CLAUDE.md','','## Files (src: read fully; dup copies documented with their canonical file)']
for p,n in src:
    d=dups.get(p,[])
    out.append(f'- [ ] {p} ({n})'+(f' +{len(d)} identical copies' if d else ''))
out+=['','## Config']+[f'- [ ] {p} ({n})' for p,n in cfg]
out+=['','## Bulk data (sampled)']+[f'- [ ] {k}/ ({len(v)} files, {sum(L[x] for x in v)} lines)' for k,v in sorted(data.items())]
out+=['','## Tests (grep names only)']+[f'- [ ] {k}/ ({len(v)} files)' for k,v in sorted(tests.items())]
out+=['','## Binary (tree only)']+[f'- [x] {p}' for p in binary]
open('docs/reference/progress.md','w').write('\n'.join(out)+'\n')
with open('docs/reference/dups.txt','w') as f:
    for k,v in sorted(dups.items()): f.write(k+'\n'+''.join('    = '+x+'\n' for x in v))
print(len(src),sum(n for _,n in src),len(cfg),len(data),len(tests),len(dups))
