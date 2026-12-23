import hashlib, subprocess, sys
from pathlib import Path
trace=Path(sys.argv[1])
original=(trace/'repro/checkpoint.manifest').read_text().splitlines()
rows=[line.split('\t') for line in original[1:]]
table=[]
for line in (trace/'02-reproduction.md').read_text().splitlines():
    fields=[cell.strip() for cell in line.split('|')]
    if len(fields)==10 and fields[1].startswith('AC') and fields[1][2:].isdigit():
        table.append(fields[1:6])
lookup={row[2]:row for row in table if row[1]!='NON-EXECUTABLE'}
for ident in ['C1','C2','C3','C4','C5','C6','C8','C9']:
    ac,cls,check,argv,expect=lookup[ident]
    path=('tests/unit/hooks/agent-activity-flush-hardening.test.ts' if ident in ['C1','C2','C3','C4','C5','C6'] else 'tests/unit/hooks/agent-activity-'+('deferred-batch' if ident=='C8' else 'async-truncation')+'.test.ts')
    blob=subprocess.run(['git','hash-object',path],check=True,stdout=subprocess.PIPE,stdin=subprocess.DEVNULL,timeout=10).stdout.decode().strip()
    rows.append([str(len(rows)+1),'AMEND' if int(ident[1:])<7 else 'CHECKPOINT',path,blob,'100644',ident,argv,expect,'9441b238ace65125b8ce9a2fb7fc45ebf4823619','CHECK_WRONG' if int(ident[1:])<7 else '-'])
candidate='# issue-tracer checkpoint manifest v2 rows='+str(len(rows))+'\n'+'\n'.join('\t'.join(r) for r in rows)+'\n'
(trace/'repro/checkpoint-candidate.manifest').write_text(candidate)
(trace/'repro/checkpoint-table.tsv').write_text('\n'.join('\t'.join(r) for r in table)+'\n')
