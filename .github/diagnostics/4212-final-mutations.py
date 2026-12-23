import hashlib, json, subprocess, sys
from pathlib import Path
target=Path('src/hooks/agent-activity.ts')
original=target.read_text()
evidence=Path(sys.argv[1])
mutations=[
('yield-validator', 'await atomicWriteFile(path, updated, undefined, validateBeforeRename);', 'await atomicWriteFile(path, updated);', 'event-loop yield', 'Expected to contain: "External edit during yield"'),
('skills-validator', 'await atomicWriteFile(path, updated, undefined, validateBeforeRename);', 'await atomicWriteFile(path, updated);', 'Available Skills writer', 'Expected to contain: "## Available Skills"'),
('late-truncation', 'syncBaseline.size > 0 &&', 'false &&', 'file truncated during an edit', '-   "body": ""'),
('async-truncation', 'stampBefore.size > 0 &&', 'false &&', '', '-   "body": ""'),
('pre-rename', 'await atomicWriteFile(path, updated, undefined, validateBeforeRename);', 'await atomicWriteFile(path, updated);', 'after temp-file fsync', 'Expected to contain: "External edit after fsync"'),
('tail-owner', 'if (flushPromise === owned) flushPromise = null;', 'flushPromise = null;', 'three flush triggers', 'Expected: false'),
('batch-admission', 'automaticFlush.eventsSinceSubmission < AUTOMATIC_FLUSH_EVENT_BATCH', 'automaticFlush.eventsSinceSubmission < 1', 'persistent skips are bounded', '-   "starts": 42'),
('deferred-inflight', 'automaticFlush.inFlight ||', 'false ||', '', '-   "observations": 12'),
('deferred-resubmit', 'automaticFlush.inFlight = false;\n\t\t\t\tsubmitAutomaticFlush();', 'automaticFlush.inFlight = false;', '', '-   "observations": 12')]
inventory=[]
try:
    for name,old,new,filter,signature in mutations:
        if original.count(old)!=1:
            raise RuntimeError('Mutation anchor count mismatch: '+name)
        mutated=original.replace(old,new)
        target.write_text(mutated)
        if target.read_text()!=mutated: raise RuntimeError('Mutation write mismatch')
        baseline_argv=['timeout','--kill-after=5s','25s','bun','test','--isolate','--timeout','20000','-t',filter,('tests/unit/hooks/agent-activity-async-truncation.test.ts' if name=='async-truncation' else ('tests/unit/hooks/agent-activity-async-truncation.test.ts' if name=='async-truncation' else ('tests/unit/hooks/agent-activity-deferred-batch.test.ts' if name.startswith('deferred-') else 'tests/unit/hooks/agent-activity-flush-hardening.test.ts')))]
        target.write_text(original)
        with (evidence/(name+'.baseline.stdout.txt')).open('wb') as bo,(evidence/(name+'.baseline.stderr.txt')).open('wb') as be:
            baseline=subprocess.run(baseline_argv,stdin=subprocess.DEVNULL,stdout=bo,stderr=be)
        if baseline.returncode!=0: raise RuntimeError('Baseline not green '+name)
        target.write_text(mutated)
        argv=['timeout','--kill-after=5s','25s','bun','test','--isolate','--timeout','20000','-t',filter,('tests/unit/hooks/agent-activity-deferred-batch.test.ts' if name.startswith('deferred-') else 'tests/unit/hooks/agent-activity-flush-hardening.test.ts')]
        out=evidence/(name+'.stdout.txt')
        err=evidence/(name+'.stderr.txt')
        with out.open('wb') as o,err.open('wb') as e:
            run=subprocess.run(argv,stdin=subprocess.DEVNULL,stdout=o,stderr=e)
        body=err.read_text()
        killed=run.returncode==1 and signature in body and '(fail)' in body
        target.write_text(original)
        restored=target.read_text()==original
        inventory.append(dict(name=name,argv=argv,baseline_exit=baseline.returncode,native_exit=run.returncode,killed=killed,mutation_landed=True,restored=restored,before_sha256=hashlib.sha256(original.encode()).hexdigest(),mutated_sha256=hashlib.sha256(mutated.encode()).hexdigest(),after_sha256=hashlib.sha256(target.read_bytes()).hexdigest(),redaction='none',timeout=run.returncode==124))
        target.write_text(original)
finally:
    target.write_text(original)
    (evidence/'mutation-inventory.json').write_text(json.dumps(inventory,indent=2))
if len(inventory)!=5 or not all(i['killed'] for i in inventory):
    raise SystemExit(1)
