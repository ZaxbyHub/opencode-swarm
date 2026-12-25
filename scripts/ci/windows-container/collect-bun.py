"""One-shot public Actions collector. Only use from a trusted checkout; see compare-bun.md."""
import importlib.util
import re
import subprocess
import sys
import tempfile
from pathlib import Path

spec = importlib.util.spec_from_file_location('pair', Path(__file__).with_name('compare-bun.py'))
assert spec and spec.loader
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
require, equal, fields = pair.require, pair.equal, pair.fields
REPO = 'ZaxbyHub/opencode-swarm'
CHECKOUT = 'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'
UPLOAD = '##[group]Run actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'
WORKFLOWS = {'container': 'windows-container-ci', 'native': 'ci'}
OS = {'linux': 'ubuntu-latest', 'win32': 'windows-latest', 'darwin': 'macos-latest'}
RG_STEP = 'Install pinned ripgrep for Windows unit tests'
TESTS = {
    'integration': ['Integration tests'], 'security': ['Security tests'],
    'unit': ['Build', 'Collect and partition test files', 'Run unit tests'],
    'smoke': ['Build package', 'Smoke tests', 'v2-host-smoke — dual-host v2 lane (issue #2910)'],
    'php-validation': ['PHP profile command surface tests', 'PHP framework detection and command overlay tests',
                       'PHP Composer ecosystem discovery tests', 'Composer audit handler tests',
                       'Laravel SAST rule tests', 'Laravel fixture detection and SAST coverage tests'],
}


def get(path):
    raw = subprocess.run(['gh', 'api', '--hostname', 'github.com', '--method', 'GET',
                          'repos/'+REPO+path], check=True, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, timeout=120).stdout
    return raw if path.endswith(('/logs', '/zip')) else pair.decode(raw)


def positive(n):
    require(type(n) is int and n > 0, 'invalid id')
    return str(n)


def index(fetch, path, key):
    rows, ids = {}, set()
    page = 1
    while True:
        reply = fetch(f'{path}/{key}?per_page=100&page={page}')
        if page == 1:
            count = reply['total_count']
            positive(count)
        fields(reply, total_count=count)
        equal(len(reply[key]), min(100, count-len(ids)), 'incomplete page')
        for item in reply[key]:
            ident = positive(item['id'])
            require(ident not in ids, 'ambiguous '+key)
            ids.add(ident)
            # Older runs use one annotation name for every OS. These never supply proof.
            if key == 'artifacts' and re.fullmatch(r'flake-annotations-unit-shard-(?:[1-9]|10)', item['name']):
                continue
            require(item['name'] not in rows, 'ambiguous '+key)
            rows[item['name']] = item
        if len(ids) == count:
            return rows
        page += 1


def recipe(key, run, attempt):
    leg, platform, surface, shard = key
    if leg == 'container':
        lane = f'unit-{shard}' if surface == 'unit' else surface
        steps = ['Verify Windows Docker readiness before every build',
                 'Build the pinned image using the checked-out source',
                 'Execute the Windows CI suite in the built container',
                 'Retain reconciled Bun identities and receipts']
        if surface == 'checks':
            steps += ['Test the full Node CLI suite in the container', 'Verify Windows Node smoke parity in the container',
                      'Stage the exact in-container Rust build for packaging',
                      'Test the packed Plugin and its shipped Rust executable in the container']
        return f'Windows container ({lane})', 'windows-container', steps, [f'bun-evidence-{lane}-{attempt}']
    require(surface in ('unit', 'smoke') or platform == 'linux', 'unsupported native cell')
    suffix = OS[platform] if surface in ('unit', 'smoke') else ''
    if surface == 'unit':
        suffix += f', {shard}'
    display = f'{surface} ({suffix})' if suffix else surface
    label = surface + ('-'+suffix.replace(', ', '-') if suffix else '')
    uploads = [f'native-bun-{label}-{run}-{attempt}']
    steps = ['Install dependencies', *TESTS[surface], 'Upload native Bun identities']
    if platform == 'win32' and surface == 'unit':
        steps.insert(0, RG_STEP)
    if surface in ('unit', 'integration'):
        uploads.append('repository-validation-'+label)
        steps.append('Upload repository validation reports')
    return display, surface, steps, uploads


def one(lines, pattern):
    matches = [i for i, line in enumerate(lines) if re.fullmatch(pattern, line)]
    require(len(matches) == 1, 'missing or ambiguous log record')
    return matches[0]


def smoke_log(lines, key, m):
    if key[:3] != ('native', 'win32', 'smoke') or m['event'] != 'merge_group':
        return lines
    groups = [i for i, line in enumerate(lines) if line.startswith('##[group]Run actions/checkout@')]
    require(len(groups) == 2 and all(lines[i] == '##[group]'+CHECKOUT for i in groups), 'smoke checkouts')
    split = groups[1]
    require(one(lines, 'BUN_BINDING .*') < split, 'smoke binding order')
    tail = lines[split:]
    index = one(tail, r'\[command\](?:/[^ ]*/git|"[^"]+\\git.exe") log -1 --format=%H')
    require(tail[index+1:index+2] == [m['checkout']], 'packed smoke checkout')
    return lines[:split]


def bind(fetch, m, key, run, attempt, workflow, jobs, artifacts, folder, repo_id):
    leg, platform, surface, shard = key
    name, job, mandatory, uploads = recipe(key, run, attempt)
    require(name in jobs, 'missing job: '+name)
    row = jobs[name]
    fields(row, status='completed', conclusion='success', run_id=int(run), run_attempt=int(attempt), head_sha=m['head'])
    if leg == 'container' and m['event'] == 'pull_request' and attempt == '1':
        mandatory.append('Prove cold Windows layers for the first PR attempt or when requested')
    steps = [step['name'] for step in row['steps']]
    checkout = one(steps, r'Run actions/checkout@[a-f0-9]{40}')
    equal(steps[checkout], CHECKOUT, 'checkout action')
    runtime = one(steps, 'Record Bun binding')
    numbers = [step['number'] for step in row['steps']]
    require(numbers == sorted(set(numbers)), 'ambiguous step order')
    before = 'Build the pinned image using the checked-out source' if leg == 'container' else 'Install dependencies'
    suite = 'Execute the Windows CI suite in the built container' if leg == 'container' else TESTS[surface][-1]
    upload = 'Retain reconciled Bun identities and receipts' if leg == 'container' else 'Upload native Bun identities'
    require(checkout < steps.index(before) < runtime < steps.index(suite) < steps.index(upload), 'step order')
    if RG_STEP in mandatory:
        require(checkout < steps.index(RG_STEP) < steps.index(before), 'ripgrep staging order')
    for i in [checkout, runtime, *(one(steps, re.escape(n)) for n in mandatory)]:
        fields(row['steps'][i], status='completed', conclusion='success')
    job_id = positive(row['id'])
    log = fetch('/actions/jobs/'+job_id+'/logs').decode('utf-8-sig')
    lines = [re.sub(r'^\d{4}-\d\d-\d\dT[\d:.]+Z ', '', l) for l in log.splitlines()]
    git = r'\[command\](?:/[^ ]*/git|"[^"]+\\git.exe") '
    tested = smoke_log(lines, key, m)
    sha_line = one(tested, git+r'log -1 --format=%H')
    require(one(tested, re.escape('##[group]'+CHECKOUT)) < sha_line, 'checkout group')
    equal(lines[sha_line+1], m['checkout'], 'tested checkout')
    if m['event'] == 'pull_request':
        require(one(lines, git+f"checkout --progress --force refs/remotes/pull/{m['pr']}/merge") < sha_line, 'merge ref')
    marker = one(lines, 'BUN_BINDING .*')
    require(sha_line < marker, 'runtime order')
    version, revision, os_name, arch, cwd, *binding = pair.decode(lines[marker][12:].encode())
    equal(binding, [m['checkout'], m['tree'], workflow, m['workflowPins'][leg], run, attempt, job], 'job binding')
    equal([version, revision, os_name], [m['bunVersion'], m['bunRevision'], platform], 'runtime')
    if leg == 'container':
        equal([arch, cwd], ['x64', r'C:\swarm'], 'container runtime')
    if tested is not lines:
        packed = one(steps, 'Checkout packed Windows smoke source')
        require(steps.index(upload) < packed, 'packed smoke order')
        fields(row['steps'][packed], status='completed', conclusion='success')
    archives = []
    for label in uploads:
        require(label in artifacts, 'missing artifact: '+label)
        artifact = artifacts.pop(label)
        ident = positive(artifact['id'])
        fields(artifact, expired=False)
        fields(artifact['workflow_run'], id=int(run), repository_id=repo_id, head_sha=m['head'])
        digest = artifact['digest']
        require(re.fullmatch('sha256:[a-f0-9]{64}', digest), 'artifact digest')
        digest = digest[7:]
        start = one(lines, re.escape('  name: '+label))
        end = one(lines, re.escape(f'Artifact download URL: https://github.com/{REPO}/actions/runs/{run}/artifacts/{ident}'))
        require(marker < start < end < len(tested) and not any(l.startswith('##[group]Run ') for l in lines[start:end]), 'upload group')
        group = max(i for i in range(start) if lines[i].startswith('##[group]Run '))
        equal(lines[group], UPLOAD, 'upload action')
        stop = next((i for i in range(end+1, len(lines)) if lines[i].startswith('##[group]Run ')), len(lines))
        for prefix in ('SHA256 digest of uploaded artifact is ', f'Artifact {label} successfully finalized.',
                       'Artifact download URL: '):
            one(lines[group:stop], re.escape(prefix)+'.*')
        require(start < one(lines, 'SHA256 digest of uploaded artifact is '+digest) <
                one(lines, re.escape(f'Artifact {label} successfully finalized. Artifact ID {ident}')) < end, 'upload receipt')
        raw = fetch('/actions/artifacts/'+ident+'/zip')
        fields(artifact, size_in_bytes=len(raw), digest='sha256:'+pair.sha(raw))
        with (folder/(ident+'.zip')).open('xb') as f:
            f.write(raw)
        archives.append(dict(id=ident, sha256=digest))
    return dict(leg=leg, platform=platform, arch=arch, cwd=cwd, surface=surface, shard=shard,
                job=job, jobId=job_id, run=run, attempt=attempt, workflow=workflow,
                workflowSha=m['workflowPins'][leg], checkout=m['checkout'], tree=m['tree'],
                bunVersion=version, bunRevision=revision, archives=archives, stepsPassed=True,
                complete=True, lossless=True, exitCode=0)


def collect(plan, out, fetch=get):
    m = plan.copy()
    attempts = m.pop('attempts')
    require('jobs' not in m and set(attempts) == set(WORKFLOWS), 'expected independent scope')
    fields(m, repository=REPO, workflowPins=dict.fromkeys(WORKFLOWS, m['checkout']))
    require(all(re.fullmatch(pair.SHA, m[k]) for k in ('head','base','checkout','tree')), 'git ids')
    for entry in attempts.values():
        require(type(entry) is list and len(entry) == 2 and
                all(isinstance(v, str) and re.fullmatch(pair.ID, v) for v in entry), 'attempt')
    require(attempts['container'][0] != attempts['native'][0], 'distinct workflow runs')
    equal(attempts['container'][1], attempts['native'][1], 'cross-workflow attempt')
    repo = fetch('')
    fields(repo, full_name=REPO, private=False)
    repo_id = repo['id']
    positive(repo_id)
    commit = fetch('/git/commits/'+m['checkout'])
    fields(commit, sha=m['checkout'])
    fields(commit['tree'], sha=m['tree'])
    parents = [p['sha'] for p in commit['parents']]
    if m['event'] == 'pull_request':
        positive(m['pr'])
        equal(parents, [m['base'], m['head']], 'merge parents')
    else:
        require(m['event'] in ('push', 'merge_group') and m['checkout'] == m['head'] and
                parents[0] == m['base'], 'head/base')
    tree = fetch('/git/trees/'+m['tree']+'?recursive=1')
    fields(tree, sha=m['tree'], truncated=False)
    equal(sorted(x['path'] for x in tree['tree'] if x['type']=='blob' and x['path'].endswith('.test.ts')),
          sorted(m['tracked']), 'tracked files')
    keys = dict(pair.assignments(m, *pair.inventory(m)))
    m['jobs'] = []
    require(not out.exists(), 'output exists')
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        folder = Path(tmp)
        for leg, slug in WORKFLOWS.items():
            run, attempt = attempts[leg]
            require(re.fullmatch(pair.ID, run) and re.fullmatch(pair.ID, attempt), 'attempt')
            path = '/actions/runs/'+run
            exact = path+'/attempts/'+attempt
            meta = fetch(exact)
            wf = '.github/workflows/'+slug+'.yml'
            fields(meta, id=int(run), run_attempt=int(attempt), path=wf, event=m['event'],
                   status='completed', conclusion='success', head_sha=m['head'])
            for k in ('repository','head_repository'):
                fields(meta[k], id=repo_id, full_name=REPO, private=False)
            if m['event'] == 'pull_request':
                pr, = meta['pull_requests']
                fields(pr, number=m['pr'])
                for k in ('base','head'):
                    fields(pr[k], sha=m[k])
                    fields(pr[k]['repo'], id=repo_id)
                ref = f"refs/pull/{m['pr']}/merge"
            else:
                ref = 'refs/heads/'+meta['head_branch']
                if leg == 'container':
                    common_ref = ref
                equal(ref, common_ref, 'branch')
            jobs = index(fetch, exact, 'jobs')
            artifacts = index(fetch, path, 'artifacts')
            for key in keys:
                if key[0] == leg:
                    m['jobs'].append(bind(fetch, m, key, run, attempt, REPO+'/'+wf+'@'+ref,
                                          jobs, artifacts, folder, repo_id))
        manifest = folder/'round.json'
        manifest.write_bytes(pair.encode(m))
        _, code = pair.compare(manifest)
        require(code == 0, 'coverage blocked')
        folder.rename(out)


if __name__ == '__main__':
    try:
        plan_path, dest = map(Path, sys.argv[1:])
        collect(pair.decode(plan_path.read_bytes()), dest)
    except Exception as exc:
        sys.exit('No bindings published: '+type(exc).__name__)
