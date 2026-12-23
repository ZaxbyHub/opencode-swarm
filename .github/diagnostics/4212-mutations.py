import hashlib, json, subprocess, sys
from pathlib import Path
target=Path('src/hooks/agent-activity.ts')
original_bytes=target.read_bytes()
original=original_bytes.decode('utf8')
evidence=Path(sys.argv[1])
mutations=[
  [
    "yield-validator",
    "await atomicWriteFile(path, updated, undefined, validateBeforeRename);",
    "await atomicWriteFile(path, updated);",
    "event-loop yield",
    "Expected to contain: \"External edit during yield\"",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "skills-validator",
    "await atomicWriteFile(path, updated, undefined, validateBeforeRename);",
    "await atomicWriteFile(path, updated);",
    "Available Skills writer",
    "Expected to contain: \"## Available Skills\"",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "pre-rename",
    "await atomicWriteFile(path, updated, undefined, validateBeforeRename);",
    "await atomicWriteFile(path, updated);",
    "after temp-file fsync",
    "Expected to contain: \"External edit after fsync\"",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "tail-owner",
    "if (flushPromise === owned) flushPromise = null;",
    "flushPromise = null;",
    "three flush triggers",
    "Expected: false",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "late-truncation",
    "observedNonEmpty && stamp.size === 0",
    "false && stamp.size === 0",
    "file truncated during an edit",
    "-   \"body\": \"\"",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "async-truncation",
    "observedNonEmpty && stamp.size === 0",
    "false && stamp.size === 0",
    "a truncation observed at the async comparison",
    "-   \"body\": \"\"",
    "tests/unit/hooks/agent-activity-async-truncation.test.ts"
  ],
  [
    "retry-truncation",
    "for (let attempt = 0; ; attempt++) {",
    "for (let attempt = 0; ; attempt++) {\n\t\t\tobservedNonEmpty = false;",
    "a nonempty observation in an earlier attempt",
    "-   \"body\": \"\"",
    "tests/unit/hooks/agent-activity-retry-truncation.test.ts"
  ],
  [
    "batch-admission",
    "automaticFlush.eventsSinceSubmission < AUTOMATIC_FLUSH_EVENT_BATCH",
    "automaticFlush.eventsSinceSubmission < 1",
    "persistent skips are bounded",
    "-   \"starts\": 42",
    "tests/unit/hooks/agent-activity-flush-hardening.test.ts"
  ],
  [
    "deferred-inflight",
    "automaticFlush.inFlight ||",
    "false ||",
    "events during an in-flight flush",
    "-   \"observations\": 12",
    "tests/unit/hooks/agent-activity-deferred-batch.test.ts"
  ],
  [
    "deferred-resubmit",
    "automaticFlush.inFlight = false;\n\t\t\t\tsubmitAutomaticFlush();",
    "automaticFlush.inFlight = false;",
    "events during an in-flight flush",
    "-   \"observations\": 12",
    "tests/unit/hooks/agent-activity-deferred-batch.test.ts"
  ]
]
inventory=[]
def digest(value): return hashlib.sha256(value).hexdigest()
try:
    for name,old,new,filter,signature,test_file in mutations:
        if original.count(old)!=1: raise RuntimeError('Mutation anchor count mismatch: '+name)
        argv=['timeout','--kill-after=5s','25s','bun','test','--isolate','--timeout','20000','-t',filter,test_file]
        target.write_bytes(original_bytes)
        with (evidence/(name+'.baseline.stdout.txt')).open('wb') as o,(evidence/(name+'.baseline.stderr.txt')).open('wb') as e:
            baseline=subprocess.run(argv,stdin=subprocess.DEVNULL,stdout=o,stderr=e)
        baseline_body=(evidence/(name+'.baseline.stderr.txt')).read_text()
        baseline_pass=baseline.returncode==0 and '\n 1 pass\n' in baseline_body and '\n 0 fail\n' in baseline_body
        if not baseline_pass: raise RuntimeError('Baseline did not execute exactly one passing test: '+name)
        changed=original.replace(old,new).encode('utf8')
        target.write_bytes(changed)
        landed=target.read_bytes()==changed
        if not landed: raise RuntimeError('Mutation not written: '+name)
        try:
            with (evidence/(name+'.stdout.txt')).open('wb') as o,(evidence/(name+'.stderr.txt')).open('wb') as e:
                run=subprocess.run(argv,stdin=subprocess.DEVNULL,stdout=o,stderr=e)
            body=(evidence/(name+'.stderr.txt')).read_text()
            named_failure=any(line.startswith('(fail)') and filter in line for line in body.splitlines())
            killed=run.returncode==1 and signature in body and named_failure
        finally:
            target.write_bytes(original_bytes)
        restored=target.read_bytes()==original_bytes
        inventory.append(dict(name=name,argv=argv,baseline_exit=baseline.returncode,baseline_exact_one_test=baseline_pass,native_exit=run.returncode,killed=killed,mutation_landed=landed,restored=restored,before_sha256=digest(original_bytes),mutated_sha256=digest(changed),after_sha256=digest(target.read_bytes()),redaction='none',timeout=run.returncode==124))
finally:
    target.write_bytes(original_bytes)
    (evidence/'mutation-inventory.json').write_text(json.dumps(inventory,indent=2)+'\n')
if len(inventory)!=len(mutations) or not all(i['killed'] and i['restored'] for i in inventory): raise SystemExit(1)
