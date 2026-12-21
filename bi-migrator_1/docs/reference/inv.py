import os,sys,collections
EX={'.git','node_modules','venv','.venv','__pycache__','dist','build','coverage','.idea','.vscode','.angular','.reference','bim_server.egg-info'}
BIN={'.png','.jpg','.jpeg','.gif','.ico','.svg','.woff','.woff2','.ttf','.otf','.zip','.pbix','.pbit','.qvf','.twbx','.pdf','.xlsx','.pyc','.lock','.db','.sqlite'}
rows=[]
for d,ds,fs in os.walk('.'):
    ds[:]=sorted(x for x in ds if x not in EX and not (d=='./docs' and x=='reference'))
    for f in sorted(fs):
        p=os.path.join(d,f)[2:].replace('\\','/')
        if p=='PROJECT_REFERENCE.md' or f.endswith(('-lock.json','.lock')): continue
        ext=os.path.splitext(f)[1].lower()
        if ext in BIN: n=-1
        else:
            try: n=sum(1 for _ in open(p,'rb'))
            except: n=-1
        rows.append((p,n,ext))
open('docs/reference/inventory.txt','w').write('\n'.join(f'{n}\t{p}' for p,n,e in rows)+'\n')
by=collections.Counter();bl=collections.Counter();te=collections.Counter()
for p,n,e in rows:
    k='/'.join(p.split('/')[:2]) if '/' in p else '.'
    by[k]+=1;bl[k]+=max(n,0);te[e or '(none)']+=1
print(len(rows),'files',sum(max(n,0) for _,n,_ in rows),'lines')
for k in sorted(by): print(f'{k:45} {by[k]:5} {bl[k]:8}')
print(te.most_common(25))
