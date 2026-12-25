"""Offline, read-only Bun evidence comparison. See docs/ci/compare-bun.md."""
import hashlib
import io
import json
import ntpath
import posixpath
import re
import stat
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

CHECKS = ['security', 'memory-recall-regression', 'smoke', 'php-validation']
PHP = ['lang/profiles-php', 'lang/framework-detector', 'build/discovery-php',
       'tools/pkg-audit-composer', 'tools/sast-scan-laravel', 'lang/laravel-fixture']
# Extra check on unit shard 1 of the self-hosted Mac pool, in ci.yml order.
AUTOMOUNT = ['tests/unit/utils/path-security-autofs-mount-root-bounds.test.ts',
             'tests/unit/cli/cleanup-guard-autofs-mount-root-bounds.test.ts']
# The only case in those files that must skip on a Mac.
AUTOMOUNT_SKIP = 'runBoundedBunChild kills descendants holding inherited pipes on timeout (B)'
SHA = r'[a-f0-9]{40}'
ID = r'[1-9][0-9]*'

# Independent, source-reviewed floor. Never infer these from a plan or results.
NATIVE_BUN = 'tests/unit/ci/native-bun.test.ts'
STABLE_UNIT = frozenset(('unit', NATIVE_BUN, NATIVE_BUN, (title,)) for title in (
    'native validation binds structured cases to the original bounded report',
    'native security check binds tracked children and flags redacted titles without leaking them',
))


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'duplicate key')
    return obj


def decode(raw):
    return json.loads(raw.decode('utf8'), object_pairs_hook=unique,
                      parse_constant=lambda _: require(False, 'invalid number'))


def encode(value, sort=False):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=sort, allow_nan=False).encode()


def equal(actual, expected, label):
    require(encode(actual, True) == encode(expected, True), label)


def fields(obj, **expected):
    for k, value in expected.items():
        equal(obj[k], value, 'mismatch: ' + k)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(files):
    return sha('\n'.join(files).encode())


def summary(n):
    return dict(discovered=n, started=n, completed=n, passed=n, failed=0,
                crashed=0, timedOut=0, outputTruncated=0, missing=0, skipped=0)


def archives(root, job, used):
    members = {}
    for a in job['archives']:
        ident = a['id']
        require(re.fullmatch(ID, ident) and ident not in used, 'archive id')
        used.add(ident)
        path = root / (ident + '.zip')
        require(stat.S_ISREG(path.lstat().st_mode), 'archive path')
        raw = path.read_bytes()
        equal(sha(raw), a['sha256'], 'archive digest')
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            require(z.infolist(), 'empty archive')
            for f in z.infolist():
                name = f.filename
                require(re.fullmatch(r'[\w.-]+\.(?:identity|jsonl|json|txt)', name, re.ASCII)
                        and name == f.orig_filename and name not in members
                        and stat.S_IFMT(f.external_attr >> 16) in (0, stat.S_IFREG), 'archive member')
                members[name] = z.read(f)
    require(len({n.lower() for n in members}) == len(members), 'aliased member')
    return members

def inventory(m):
    files = m['tracked']
    require(files and len(set(map(str.casefold, files))) == len(files), 'tracked aliases')
    for f in files:
        require(f.endswith('.test.ts') and not re.search(r'[\\:\x00-\x1f\ufffd]', f)
                and all(part and not part.endswith((' ', '.')) for part in f.split('/')), 'unsafe file')
    lanes = m['lanes']
    require(lanes and len(set(lanes)) == len(lanes) and set(lanes) <= {'unit', 'integration', 'checks'}, 'scope')
    groups = {}
    specs = {}
    for lane, pattern in [('unit', r'^(src/|tests/((unit|adversarial|architect|cli|tools|helpers)/|[^/]+\.test\.ts$))'),
                          ('integration', r'^(tests/integration/|test/)')]:
        if lane in lanes:
            selected = sorted((f for f in files if re.match(pattern, f)), key=lambda f: f.encode('utf-16be'))
            groups[lane] = selected
            for f in selected:
                specs[f] = (lane, [f])
    if 'checks' in lanes:
        commands = []
        for surface, names in [('security', ['security-tests']),
                               ('memory-recall-regression', ['memory-recall', 'retrieval-quality']),
                               ('smoke', ['smoke-tests', 'repro-704', 'repro-1873', 'repro-2487']),
                               ('php-validation', ['tests/unit/' + x + '.test.ts' for x in PHP])]:
            for name in names:
                owner = f'surface:{surface}/{name}'
                commands.append(owner)
                if name.endswith('-tests'):
                    specs[owner] = (surface, sorted(f for f in files if f.startswith('tests/' + surface + '/')))
                elif name in files:
                    specs[owner] = (surface, [name])
                elif surface == 'php-validation':
                    raise ValueError('missing PHP file')
        groups['checks'] = commands
    require(all(groups.values()) and all(fs for _, fs in specs.values()), 'empty scope')
    equal(sorted(m['discovered']), sorted({f for _, fs in specs.values() for f in fs}), 'discovery')
    require(set(m['cases']) == set(specs), 'incomplete baseline')
    return groups, specs


def identity(owner, spec, file, title):
    surface, files = spec
    require(file in files and type(title) is list and title and all(type(x) is str and x for x in title), 'case')
    return surface, owner, file, tuple(title)


def ambiguous_title(case):
    return any('\ufffd' in x or '[REDACTED' in x for x in case[-1])


def rows_for(owner, spec, rows, counts):
    seen = Counter()
    result = []
    for row in rows:
        require(set(row) == {'file', 'title', 'occurrence', 'status'}, 'unexpected fields')
        k = identity(owner, spec, row['file'], row['title'])
        seen[k] += 1
        equal(row['occurrence'], seen[k], 'occurrence')
        result.append((k, row['status']))
    c = Counter(status for _, status in result)
    require(result and set(c) <= {'pass', 'skip', 'todo'}, 'invalid results')
    equal(counts, dict(passed=c['pass'], skipped=c['skip'], todo=c['todo'], total=len(rows), files=len(spec[1])), 'counts')
    return result

def container(m, job, members, full, selected, specs):
    require(list(members) == ['bun-evidence.jsonl'], 'missing container stream')
    raw = members['bun-evidence.jsonl']
    require(raw.endswith(b'\n'), 'truncated stream')
    lines = raw[:-1].split(b'\n')
    records = [decode(line) for line in lines]
    require(all(encode(rec) == line for rec, line in zip(records, lines)), 'noncanonical stream')
    lane = job['surface']
    checks = lane == 'checks'
    footer = dict(lane=lane, commit=m['checkout'], evidenceSha256=sha(raw[:-len(lines[-1])-1]))
    if checks:
        footer.update(commands=len(full), commandsSha256=digest(full))
    else:
        footer.update(shard=job['shard'], verifiedFiles=len(selected), allFiles=len(full),
                      allFilesSha256=digest(full), shardSha256=digest(selected))
    equal(records.pop(), footer, 'footer')
    i = 0
    for start in range(0, len(selected), 32):
        batch = selected[start:start+32]
        pending = set(batch) & specs.keys()
        while pending:
            owner = records[i]['bunTestIdentity']
            require(owner in pending, 'wrong owner')
            pending.remove(owner)
            rows = []
            while 'bunTestIdentity' in records[i]:
                row = records[i]
                equal(row.pop('bunTestIdentity'), owner, 'mixed owners')
                rows.append(row)
                i += 1
            counts = records[i]
            equal(counts.pop('bunTestReceipt'), owner, 'receipt')
            equal(counts.pop('lossless'), True, 'lossless container receipt')
            yield from rows_for(owner, specs[owner], rows, counts)
            i += 1
        equal(records[i], dict(surfaces=CHECKS if checks else [lane], **summary(len(batch)),
                               inventorySha256=digest(batch)), 'batch')
        i += 1
    require(i == len(records), 'extra records')


def timestamp(value):
    require(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z', value), 'timestamp')
    return datetime.fromisoformat(value[:-1])


def report(raw, name, p, path):
    equal(sha(raw), p['reportSha256'], 'report digest')
    r = decode(raw)
    fields(r, schemaVersion=1, status='passed', mode='full', root=p['cwd'], inventory=[p['surface']],
           runtime={k: p[k] for k in ('bunVersion', 'platform', 'arch')}, summary=summary(1),
           reportPath=path.join(p['cwd'], '.swarm', 'repository-validation', name),
           bounds=dict(testTimeoutMs=120000, perItemTimeoutMs=180000, suiteTimeoutMs=900000, maxOutputBytes=65536))
    row, = r['results']
    file = path.join(p['cwd'], *p['owner'].split('/'))
    fields(row, kind='test', file=file, id=p['surface'] + ':' + file, status='passed', cleanedUp=True,
           **{k: p[k] for k in ('surface', 'cwd', 'argv', 'exitCode', 'signal', 'startedAt', 'endedAt')})
    require('attempts' not in row and timestamp(r['startedAt']) <= timestamp(p['startedAt'])
            <= timestamp(p['endedAt']) <= timestamp(r['endedAt']), 'retry or lifecycle')
    for stream in (row['stdout'], row['stderr']):
        require(len(stream.encode()) <= 65536 and '[TRUNCATED]' not in stream, 'bounded output')
    proof = p['terminal']
    require(set(proof) == {'bytes', 'lines'}, 'terminal schema')
    size, lines = proof['bytes'], proof['lines']
    require(type(size) is int and 0 < size <= 2**53-1 and isinstance(lines, str)
            and 0 < len(lines) <= min(size, 256), 'terminal bounds')
    equal(row['nativeTerminalSha256'], sha(encode([row['stderr'], size, lines])), 'terminal binding')
    match = re.fullmatch(r' {0,12}(0|[1-9][0-9]{0,9}) pass\n(?: {0,12}([1-9][0-9]{0,9}) skip\n)?'
                         r'(?: {0,12}([1-9][0-9]{0,9}) todo\n)? {0,12}0 fail\n'
                         r'(?: {0,12}[1-9][0-9]{0,9} expect\(\) calls?\n)?'
                         r'Ran ([1-9][0-9]{0,9}) tests? across 1 file\. \[[0-9]{1,10}(?:\.[0-9]{1,6})?(?:ms|s)\]', lines)
    text = re.sub(r'\x1b\[[0-9;]*m', '', row['stderr']).replace('\r\n', '\n')
    if size <= 65536:
        require(('\n' + text.removesuffix('\n')).endswith('\n' + lines), 'terminal mismatch')
    else:
        # A detached footer cannot rescue a short diagnostic or override a
        # conflicting visible summary, even if the envelope was rehashed.
        require(len(row['stderr'].encode()) == 65536, 'short stderr prefix')
        visible = re.search(r'(?m)^ *(?:[0-9]+ (?:pass|skip|todo|fail)\b|Ran [0-9]+ tests? across )', text)
        if visible:
            require((lines + '\n').startswith(text[visible.start():]), 'conflicting stderr prefix')
        # Normalization only removes bytes. Any portion that cannot fit
        # beyond the cap must already be visible at a line boundary.
        minimum = len(lines) - (size - 65536)
        if minimum > 0:
            require(any(text.endswith('\n' + lines[:i]) for i in range(minimum, len(lines) + 1)),
                    'impossible stderr overlap')
    if match is None:
        raise ValueError('missing native terminal counts')
    equal(list(map(int, match.groups('0'))), [p['counts'][k] for k in ('passed', 'skipped', 'todo', 'total')], 'terminal')


def native(m, job, members, full, selected, specs):
    surface, shard, root = job['surface'], job['shard'], job['cwd']
    path = ntpath if job['platform'] == 'win32' else posixpath
    validation = surface in ('unit', 'integration')
    if surface == 'unit':
        for name, files in [('unit-inventory', full), (f'unit-shard-{shard}-expected-files', selected)]:
            equal(members.pop(name + '.txt').decode().splitlines(), files, 'unit assignment')
    for i, owner in enumerate(selected):
        _, files = specs[owner]
        if validation:
            name = f'unit-shard-{shard}-{i}.json' if surface == 'unit' else f'integration-{i}.json'
            argv = ['bun', '--smol', '--preload', path.join(root, 'scripts', 'ci', 'bun-32056-keepalive.ts'),
                    'test', path.join(root, *owner.split('/')), '--timeout', '120000']
        elif surface == 'php-validation':
            name = posixpath.basename(owner)
            argv = ['bun', '--smol', 'test', files[0], '--timeout', '60000']
        elif surface == 'automount':
            name = 'automount-tests'
            argv = ['bun', '--smol', 'test', *('./' + f for f in AUTOMOUNT), '--timeout', '30000']
        else:
            name = surface + '-tests'
            target = files[0] if surface == 'guidance' else 'tests/' + surface
            argv = ['bun', 'test', target, '--timeout', '120000']
        raw = members.pop(name + '.identity')
        envelope = decode(raw)
        p = envelope['payload']
        keys = set(('checkout tree schemaVersion owner surface files argv cwd startedAt endedAt exitCode signal '
                    'platform arch bunVersion bunRevision junitSha256 repository event sha workflow workflowSha '
                    'run attempt job counts rows lossless blockers end').split())
        if validation:
            keys.update(('reportSha256', 'retry', 'terminal'))
        require(set(p) == keys, 'sidecar schema')
        require(raw == encode(dict(payload=p, sha256=sha(encode(p)))), 'sidecar digest')
        fields(p, **{k: m[k] for k in ('checkout', 'tree', 'repository', 'event', 'bunVersion', 'bunRevision')},
               **{k: job[k] for k in ('workflow', 'workflowSha', 'run', 'attempt', 'job', 'platform', 'arch', 'cwd')},
               sha=m['checkout'], schemaVersion=1, end=True, owner=owner, surface=surface, files=files,
               exitCode=0, signal=None)
        require(re.fullmatch(SHA + '[a-f0-9]{24}', p['junitSha256']) and
                timestamp(p['startedAt']) <= timestamp(p['endedAt']), 'execution')
        equal(p['argv'][:-1], argv + ['--reporter=junit'], 'command')
        suffix = '0.xml' if validation else 'check.xml'
        require(re.fullmatch(r'--reporter-outfile=(?:[A-Za-z]:)?/[^\r\n]*/swarm-native-[\w-]+/' + re.escape(suffix),
                             p['argv'][-1]), 'JUnit path')
        if validation:
            fields(p, retry=False)
            report(members.pop(name), name, p, path)
        else:
            require('retry' not in p and 'reportSha256' not in p, 'check metadata')
        fields(p, lossless=True)
        rows = rows_for(owner, specs[owner], p['rows'], p['counts'])
        reasons = set()
        if len({key for key, _ in rows}) < len(rows):
            reasons.add('duplicate')
        reasons.update(status for _, status in rows if status != 'pass')
        require(sorted(p['blockers']) == sorted(reasons), 'unexplained blockers')
        yield from rows
    # The smoke archive also contains a native-only command. Verify it, never
    # count it as a second execution of the unit or smoke surface.
    if surface == 'smoke':
        child = 'tests/unit/host/v2/guidance-parity-fixture-2910.test.ts'
        require(child in m['tracked'], 'untracked guidance')
        aux = 'surface:guidance/guidance-tests'
        extra = list(native(m, dict(job, surface='guidance'), members, [aux], [aux], {aux: ('guidance', [child])}))
        require(all(status == 'pass' and not ambiguous_title(case) for case, status in extra)
                and len(set(extra)) == len(extra), 'guidance blockers')
    # Hosted Macs skip this check, so it is optional. Verify it when present and
    # never count it: the same files already run in the unit surface.
    if (surface, job['platform'], shard) == ('unit', 'darwin', 1) and 'automount-tests.identity' in members:
        require(set(AUTOMOUNT) <= set(m['tracked']), 'untracked automount')
        aux = 'surface:automount/automount-tests'
        extra = list(native(m, dict(job, surface='automount'), members, [aux], [aux],
                            {aux: ('automount', sorted(AUTOMOUNT))}))
        nonpass = [(case[2:], status) for case, status in extra if status != 'pass']
        require(nonpass == [((AUTOMOUNT[0], (AUTOMOUNT_SKIP,)), 'skip')]
                and not any(ambiguous_title(case) for case, _ in extra)
                and len({case for case, _ in extra}) == len(extra), 'automount blockers')
    require(not members, 'unexpected native members')


def assignments(m, groups, specs):
    platforms = m['nativePlatforms']
    require(platforms and len(set(platforms)) == len(platforms) and
            set(platforms) <= {'linux', 'darwin', 'win32'}, 'native scope')
    if 'unit' in groups:
        require({'linux', 'darwin'} <= set(platforms), 'stable unit scope')
    for lane, files in groups.items():
        count = 6 if lane == 'unit' else 1
        for i in range(count):
            yield ('container', 'win32', lane, i+1), (files, files[i::count])
    for platform in platforms:
        for surface in sorted({s for s, _ in specs.values()}):
            owners = [o for o, (s, _) in specs.items() if s == surface]
            if surface != 'php-validation':
                owners.sort()
            count = 10 if surface == 'unit' else 1
            for i in range(count):
                yield ('native', platform, surface, i+1), (owners, owners[i::count])


def reviewed_pairs(m, specs, baseline, legs):
    if 'osPairs' not in m:
        return {}
    rules = m['osPairs']
    require(type(rules) is list and rules and m['lanes'] == ['unit'] and
            {'linux', 'darwin'} <= set(m['nativePlatforms']), 'OS pair scope')
    pairs = {}
    for rule in rules:
        require(set(rule) == {'file', 'title', 'skip', 'requirePass', 'reason'}, 'OS pair schema')
        owner = rule['file']
        case = identity(owner, specs[owner], owner, rule['title'])
        require(case not in STABLE_UNIT, 'stable unit OS pair')
        require(baseline[case] == 1 and not ambiguous_title(case) and case not in pairs,
                'unknown or ambiguous OS pair')
        skips = rule['skip']
        require(type(skips) is list and skips and len(set(skips)) == len(skips) and
                set(skips) <= set(legs) and rule['requirePass'] in legs and
                rule['requirePass'] not in skips and rule['reason'].strip(), 'OS pair designation')
        pairs[case] = rule
    return pairs


def compare(manifest):
    m = decode(manifest.read_bytes())
    allowed = set('schemaVersion repository event pr head base checkout tree round bunVersion bunRevision lanes tracked discovered cases nativePlatforms workflowPins jobs osPairs'.split())
    require(set(m) <= allowed, 'unknown manifest field')
    fields(m, schemaVersion=1, bunVersion='1.3.13', bunRevision='bf2e2cecf27e800962b1e7f03d66278f9d5d2e79')
    require(all(re.fullmatch(SHA, m[k]) for k in ('head', 'base', 'checkout', 'tree')) and
            re.fullmatch(r'[\w.-]+/[\w.-]+', m['repository']) and m['round'].strip() and
            m['event'] in ('pull_request', 'merge_group', 'push'), 'round')
    if m['event'] == 'pull_request':
        require(type(m['pr']) is int and m['pr'] > 0, 'PR')
    groups, specs = inventory(m)
    pending = dict(assignments(m, groups, specs))
    baseline = Counter()
    for owner, cases in m['cases'].items():
        require(type(cases) is list and cases, 'empty baseline')
        baseline.update(identity(owner, specs[owner], *item) for item in cases)
    legs = ['container:win32'] + ['native:' + os for os in m['nativePlatforms']]
    if 'unit' in groups:
        require(all(baseline[key] == 1 for key in STABLE_UNIT), 'stable unit baseline')
    pairs = reviewed_pairs(m, specs, baseline, legs)
    seen = defaultdict(lambda: defaultdict(list))
    used, ids, runs = set(), set(), {}
    for j in m['jobs']:
        leg, platform, surface, shard = (j[k] for k in ('leg', 'platform', 'surface', 'shard'))
        require(set(j) == set(('leg platform surface shard job jobId run attempt workflow workflowSha cwd arch '
                               'checkout tree stepsPassed complete lossless exitCode bunRevision bunVersion archives').split()), 'job schema')
        key = leg, platform, surface, shard
        require(type(shard) is int and key in pending, 'unexpected job')
        full, selected = pending.pop(key)
        require(selected and all(re.fullmatch(ID, j[k]) for k in ('jobId', 'run', 'attempt')) and
                j['jobId'] not in ids and j['job'].strip() and re.fullmatch(SHA, j['workflowSha']), 'job proof')
        ids.add(j['jobId'])
        workflow = 'ci' if leg == 'native' else 'windows-container-ci'
        require(j['workflow'].startswith(f"{m['repository']}/.github/workflows/{workflow}.yml@") and
                (ntpath if platform == 'win32' else posixpath).isabs(j['cwd']) and
                j['arch'] in (['x64'] if platform == 'win32' else ['x64', 'arm64']), 'workflow/runtime')
        equal(j['workflowSha'], m['workflowPins'][leg], 'workflow pin')
        if m['event'] == 'pull_request':
            require(j['workflow'].endswith(f"@refs/pull/{m['pr']}/merge"), 'wrong PR')
        binding = [j[k] for k in ('run', 'attempt', 'workflow', 'workflowSha')]
        equal(runs.setdefault(leg, binding), binding, 'mixed attempts')
        fields(j, checkout=m['checkout'], tree=m['tree'], stepsPassed=True, complete=True, lossless=True, exitCode=0,
               bunRevision=m['bunRevision'], bunVersion=m['bunVersion'])
        members = archives(manifest.parent, j, used)
        reader = container if leg == 'container' else native
        for case, status in reader(m, j, members, full, selected, specs):
            seen[case][leg + ':' + platform].append([j['jobId'], status])
    require(not pending, 'missing job')
    require(runs['native'][0] != runs['container'][0], 'conflicting runs')
    equal(runs['native'][1], runs['container'][1], 'cross-workflow attempt mismatch')
    out: dict = dict(round=m['round'], checkout=m['checkout'], runs=runs, direct=0, paired=0,
               missing=[], extra=[], ambiguous=[], nonpass=[], provenance=[])
    if pairs:
        out['pairedCases'] = []
    for case in sorted(set(baseline) | set(seen)):
        proof = seen[case]
        out['provenance'].append([case, dict(proof)])
        if not baseline[case]:
            out['extra'].append(case)
        if baseline[case] > 1 or any(len(v) > 1 for v in proof.values()) or ambiguous_title(case):
            out['ambiguous'].append(case)
        rule = pairs.get(case)
        # A designation is mandatory even if another OS passed. Every leg
        # outside the exact reviewed skip list must independently pass.
        skips = rule['skip'] if rule else ()
        covered = baseline[case] == 1 and not ambiguous_title(case)
        for leg in legs:
            expected = 'skip' if leg in skips else 'pass'
            if not proof[leg]:
                out['missing'].append([case, leg])
            elif any(status != expected for _, status in proof[leg]):
                out['nonpass'].append([case, leg])
            if len(proof[leg]) != 1 or proof[leg][0][1] != expected:
                covered = False
        if covered and rule:
            out['paired'] += 1
            out['pairedCases'].append(rule)
        elif covered:
            out['direct'] += 1
    return out, 2 if any(out[k] for k in ('missing', 'extra', 'ambiguous', 'nonpass')) else 0

if __name__ == '__main__':
    try:
        filename, = sys.argv[1:]
        result, code = compare(Path(filename))
        print(json.dumps(result, allow_nan=False))
    except Exception as exc:
        print(json.dumps(dict(error='invalid evidence', detail=str(exc) if type(exc) is ValueError else type(exc).__name__)))
        sys.exit(1)
    sys.exit(code)
