"""Offline integration fixture: real Bun producers, local test provenance only."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CI = ROOT / 'scripts/ci'
CLI = CI / 'windows-container/compare-bun.py'
FILE = 'tests/integration/pair.test.ts'
ANCHOR = 'tests/unit/ci/native-bun.test.ts'
AUTOMOUNT = ['./tests/unit/utils/path-security-autofs-mount-root-bounds.test.ts',
             './tests/unit/cli/cleanup-guard-autofs-mount-root-bounds.test.ts']
FIRST = 'native validation binds structured cases to the original bounded report'
SECOND = 'native security check binds tracked children and flags redacted titles without leaking them'


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode()


class Pair(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = root = Path(tmp.name)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('GITHUB_', 'SWARM_'))}

        def run(*args, check=True):
            result = subprocess.run(args, cwd=root, env=env, check=check, capture_output=True)
            return result.stdout if check else result

        (root / FILE).parent.mkdir(parents=True)
        (root / FILE).write_text("import {describe,test} from 'bun:test'; describe('a',()=>test('b',()=>{})); test('a > b',()=>{});")
        (root / 'package.json').write_text('{"scripts":{"test":"bun test"}}')
        (root / 'scripts/ci').mkdir(parents=True)
        (root / 'scripts/ci/bun-32056-keepalive.ts').touch()
        cls.guidance = 'tests/unit/host/v2/guidance-parity-fixture-2910.test.ts'
        cls.units = sorted([cls.guidance, ANCHOR] + [f[2:] for f in AUTOMOUNT]
                           + [f'tests/unit/case{i}.test.ts' for i in range(7)])
        for file in [*cls.units, 'tests/smoke/demo.test.ts']:
            (root / file).parent.mkdir(parents=True, exist_ok=True)
            (root / file).write_text("import {test} from 'bun:test'; test('check',()=>{});")
        (root / cls.units[0]).write_text(
            "import {test,expect} from 'bun:test'; console.error('x'.repeat(80000)+'TAIL_CANARY');"
            "test('check',()=>expect(1).toBe(1));")
        for directory in ['src', 'tests/adversarial', 'tests/architect', 'tests/cli', 'tests/tools', 'tests/helpers']:
            (root / directory).mkdir()
        run('git', 'init', '-q')
        run('git', 'add', '.')
        run('git', '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-qm', 'fixture')
        commit, tree = run('git', 'rev-parse', 'HEAD', 'HEAD^{tree}').decode().split()
        env.update(RUNNER_TEMP=str(root), GITHUB_SHA=commit, SWARM_CI_SHA=commit,
                   GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='test/repo',
                   GITHUB_WORKFLOW_SHA=commit, GITHUB_EVENT_NAME='pull_request', GITHUB_JOB='integration',
                   GITHUB_WORKFLOW_REF='test/repo/.github/workflows/ci.yml@refs/pull/1/merge',
                   GITHUB_RUN_ID='22', GITHUB_RUN_ATTEMPT='1')
        report = '.swarm/repository-validation/integration-0.json'
        run('bun', CI / 'repository-validation.ts', '--native-identities', '--surface', 'integration',
            '--report', report, '--timeout', '120000', '--kill-timeout', '180000', '--suite-timeout',
            '900000', '--max-output-bytes', '65536', '--', FILE)
        cls.report = (root / report).read_bytes()
        cls.side = (root / 'native-bun/integration-0.json.identity').read_bytes()
        # Exercise actual batch, digest and footer code in this temporary Linux
        # fixture, which has neither the Windows bind nor the CLI inventory.
        suite = CI / 'windows-container/run-suite.ts'
        source = suite.read_text().replace("from './", f"from '{suite.parent}/").replace("from '../", f"from '{CI}/")
        source = source.replace('assertNativeWindowsHost(process.platform, process.arch);', '')
        source = source.replace('assertNativeWindowsResult(result.runtime.platform, result.status);',
                                "if (result.status !== 'passed') throw Error(result.status);")
        # Replace only the platform probe with this fixture's own inventory.
        # Exercise the same ordinary-pass gate on every selected fixture file.
        probe = "if (lane === 'unit') await probeShortNames();"
        assert source.count(probe) == 1
        expected = [dict(file=file, title=[FIRST if file == ANCHOR else 'check']) for file in cls.units]
        source = source.replace(probe, 'requiredShortNames.splice(0, requiredShortNames.length, ...'
                                + json.dumps(expected) + ');')
        (root / 'fixture.ts').write_text(source)
        cls.stream = run('bun', 'fixture.ts', 'integration')
        cls.run_fixture = staticmethod(run)
        cls.checks = {}
        for surface, target in [('guidance', cls.guidance), ('smoke', 'tests/smoke')]:
            run('bun', CI / 'native-bun.ts', surface, 'bun', 'test', target, '--timeout', '120000')
            name = surface + '-tests.identity'
            cls.checks[name] = (root / 'native-bun' / name).read_bytes()
        run('bun', CI / 'native-bun.ts', 'automount', 'bun', '--smol', 'test', *AUTOMOUNT, '--timeout', '30000')
        cls.automount = (root / 'native-bun/automount-tests.identity').read_bytes()
        payload = json.loads(cls.side)['payload']
        plan: dict = dict(schemaVersion=1, repository='test/repo', event='pull_request', pr=1,
                        head='a'*40, base='b'*40, checkout=commit, tree=tree, round='local-1',
                        bunVersion=payload['bunVersion'], bunRevision=payload['bunRevision'],
                        lanes=['integration'], tracked=[FILE], discovered=[FILE],
                        cases={FILE: [[FILE, ['a', 'b']], [FILE, ['a > b']]]},
                        nativePlatforms=['linux'], workflowPins=dict(container=commit, native=commit), jobs=[])
        cls.plan = plan
        for i, platform in enumerate(['win32', 'linux']):
            plan['jobs'].append(dict(platform=platform, arch='x64', run=['11', '22'][i], attempt='1',
                workflow=payload['workflow'].replace('/ci.yml', ['/windows-container-ci.yml', '/ci.yml'][i]),
                workflowSha=commit, job='integration', jobId=str(i+1), surface='integration', shard=1,
                checkout=commit, tree=tree, stepsPassed=True, lossless=True, complete=True, exitCode=0,
                bunRevision=payload['bunRevision'], bunVersion=payload['bunVersion'],
                cwd=[r'C:\src', str(root)][i], leg=['container', 'native'][i], archives=[]))

    def setUp(self):
        self.m = json.loads(json.dumps(self.plan))
        self.data = [{'bun-evidence.jsonl': self.stream}, {'integration-0.json.identity': self.side},
                     {'integration-0.json': self.report}]

    def check(self, code, job_indices=(0, 1, 1)):
        for j in self.m['jobs']:
            j['archives'] = []
        for i, files in enumerate(self.data):
            path = self.root / f'{i+1}.zip'
            with zipfile.ZipFile(path, 'w') as z:
                for name, raw in files.items():
                    z.writestr(name, raw)
            self.m['jobs'][job_indices[i]]['archives'].append(dict(id=str(i+1), sha256=sha(path.read_bytes())))
        manifest = self.root / 'plan.json'
        manifest.write_bytes(compact(self.m))
        result = subprocess.run([sys.executable, CLI, manifest], capture_output=True)
        self.assertEqual(result.returncode, code, result.stderr or result.stdout)
        return json.loads(result.stdout)

    def test_windows_unit_ripgrep_step(self):
        import runpy
        c = runpy.run_path(str(CLI.with_name('collect-bun.py')))
        rg = 'Install pinned ripgrep for Windows unit tests'
        key = ('native', 'win32', 'unit', 1)
        name, _, required, _ = c['recipe'](key, '22', '1')
        self.assertIn(rg, required)
        for platform in ('linux', 'darwin'):
            self.assertNotIn(rg, c['recipe'](('native', platform, 'unit', 1), '22', '1')[2])
        names = [c['CHECKOUT'], rg, 'Install dependencies', 'Build', 'Collect and partition test files',
                 'Record Bun binding', 'Run unit tests', 'Upload repository validation reports', 'Upload native Bun identities']

        def bind(order, conclusion='success'):
            steps = [dict(name=n, number=i+1, status='completed', conclusion=conclusion if n == rg else 'success')
                     for i, n in enumerate(order)]
            row = dict(id=1, run_id=22, run_attempt=1, head_sha='a'*40, status='completed', conclusion='success', steps=steps)
            c['bind']({}.__getitem__, {'head': 'a'*40}, key, '22', '1', '', {name: row}, {}, self.root, 123)

        with self.assertRaisesRegex(KeyError, '/actions/jobs/1/logs'):
            bind(names)  # Only a valid sequence may reach the log fetch.
        for order in (names[:1]+names[2:], names+[rg], names[1:2]+names[:1]+names[2:], names[:1]+names[2:]+[rg]):
            with self.assertRaises(ValueError):
                bind(order)
        with self.assertRaises(ValueError):
            bind(names, 'skipped')

    def test_smoke_checkout_boundary(self):
        import runpy
        c = runpy.run_path(str(CLI.with_name('collect-bun.py')))
        action = c['CHECKOUT']
        group = '##[group]'+action
        sha = 'a'*40
        git = '[command]/usr/bin/git log -1 --format=%H'
        first = [group, git, sha, 'BUN_BINDING []', 'Artifact download URL: https://example.test']
        second = [group, git, sha]
        key = ('native', 'win32', 'smoke', 0)
        m = dict(event='merge_group', checkout=sha)
        bound = c['smoke_log']
        self.assertEqual(bound(first+second, key, m), first)
        for lines in [first, first+second[:-1]+['b'*40], first+second+second,
                      first[:3]+second+first[3:], first+second+['BUN_BINDING []']]:
            with self.assertRaises(ValueError):
                bound(lines, key, m)
        self.assertEqual(bound(first+second, ('native','win32','unit',1), m), first+second)
        workflow = (ROOT/'.github/workflows/ci.yml').read_text(encoding='utf-8')
        self.assertIn('- name: "'+c['TESTS']['smoke'][-1]+'"', workflow)
        self.assertIn('- name: Checkout packed Windows smoke source', workflow)

    def test_collect(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('collector', CLI.with_name('collect-bun.py'))
        from typing import Any
        assert spec and spec.loader
        c: Any = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(c)
        self.check(0)
        m = self.m
        c.REPO = m['repository']
        repo = dict(full_name=c.REPO, id=123, private=False)
        checkout = m['checkout']
        evidence = m.pop('jobs')
        m['attempts'] = {'container': ['11', '1'], 'native': ['22', '1']}
        for bad in ({'container': ['11', '2'], 'native': ['22', '1']},
                    {'container': ['11', '1'], 'native': ['11', '1']}):
            with self.subTest(attempts=bad), self.assertRaises(ValueError):
                c.collect(dict(m, attempts=bad), self.root/'invalid-round',
                          lambda _: self.fail('invalid round reached GitHub'))
        commit: dict = dict(sha=checkout, tree=dict(sha=m['tree']), parents=[dict(sha=m[k]) for k in ('base', 'head')])
        data: dict = {'': repo, '/git/commits/'+checkout: commit,
                '/git/trees/'+m['tree']+'?recursive=1': dict(sha=m['tree'], truncated=False,
                    tree=[dict(type='blob', path=FILE)])}
        for i, job in enumerate(evidence):
            run = int(job['run'])
            route = f'/actions/runs/{run}'
            pr = dict(number=1, **{k: dict(sha=m[k], repo=dict(id=123)) for k in ('base', 'head')})
            data[route+'/attempts/1'] = dict(id=run, run_attempt=1, repository=repo, head_repository=repo,
                path=job['workflow'].split('@')[0][len(c.REPO)+1:], head_sha=m['head'], pull_requests=[pr],
                event='pull_request', status='completed', conclusion='success')
            names = [['bun-evidence-integration-1'], ['native-bun-integration-22-1', 'repository-validation-integration']][i]
            steps = ['Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1']
            if i:
                steps += ['Install dependencies', 'Record Bun binding', 'Integration tests', 'Upload repository validation reports',
                          'Upload native Bun identities']
            else:
                steps += ['Prove cold Windows layers for the first PR attempt or when requested',
                          'Verify Windows Docker readiness before every build',
                          'Build the pinned image using the checked-out source', 'Record Bun binding',
                          'Execute the Windows CI suite in the built container', 'Retain reconciled Bun identities and receipts']
            row: dict = dict(id=i+1, run_id=run, run_attempt=1, head_sha=m['head'], status='completed', conclusion='success',
                       name=['Windows container (integration)', 'integration'][i],
                       steps=[dict(name=n, status='completed', conclusion='success', number=k+1) for k,n in enumerate(steps)])
            data[route+'/attempts/1/jobs?per_page=100&page=1'] = dict(total_count=1, jobs=[row])
            artifacts: list[dict] = []
            data[route+'/artifacts?per_page=100&page=1'] = dict(total_count=len(names), artifacts=artifacts)
            runtime = [m['bunVersion'], m['bunRevision'], job['platform'], 'x64', job['cwd'] if i else r'C:\swarm']
            runtime += [checkout, m['tree'], job['workflow'], checkout, job['run'], '1',
                        'integration' if i else 'windows-container']
            lines = ['##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
                     '[command]/usr/bin/git checkout --progress --force refs/remotes/pull/1/merge',
                     '[command]/usr/bin/git log -1 --format=%H', checkout, 'BUN_BINDING '+json.dumps(runtime)]
            for a, name in zip(job['archives'], names):
                ident = int(a['id'])
                raw = (self.root / f'{ident}.zip').read_bytes()
                data[f'/actions/artifacts/{ident}/zip'] = raw
                artifacts.append(dict(id=ident, name=name, expired=False, digest='sha256:'+a['sha256'],
                    size_in_bytes=len(raw), workflow_run=dict(id=run, repository_id=123, head_sha=m['head'])))
                lines += ['##[group]Run actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9', '  name: '+name,
                          'SHA256 digest of uploaded artifact is '+a['sha256'],
                          f'Artifact {name} successfully finalized. Artifact ID {ident}',
                          f'Artifact download URL: https://github.com/{c.REPO}/actions/runs/{run}/artifacts/{ident}']
            data[f'/actions/jobs/{i+1}/logs'] = ''.join('2026-01-01T00:00:00.0000000Z '+l+'\n' for l in lines).encode()

        def collect():
            with tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp) / 'out'
                try:
                    c.collect(m, out, data.__getitem__)
                except Exception:
                    self.assertFalse(out.exists())
                    raise
                return json.loads((out/'round.json').read_bytes())

        self.assertEqual([j['jobId'] for j in collect()['jobs']], ['1','2'])
        page = data[route+'/artifacts?per_page=100&page=1']
        page['total_count'] += 3
        artifacts.extend(dict(id=n, name='flake-annotations-unit-shard-1') for n in (91,92,93))
        self.assertEqual([j['jobId'] for j in collect()['jobs']], ['1','2'])
        artifacts[-1]['id'] = 91
        with self.assertRaises(ValueError):
            collect()
        artifacts[-1].update(id=93, name=names[0])
        with self.assertRaises(ValueError):
            collect()
        del artifacts[-3:]
        page['total_count'] -= 3
        log = '/actions/jobs/2/logs'
        mutations: list[tuple[dict, str, Any]] = [(row, 'run_attempt', 2), (row['steps'][-1], 'conclusion', 'skipped'),
                (data[route+'/attempts/1'], 'run_attempt', 2), (repo, 'private', True),
                (data[route+'/attempts/1'], 'status', 'queued'), (pr, 'number', 2),
                (row, 'steps', row['steps'][:1]+row['steps'][3:]+row['steps'][1:3]),
                (row, 'steps', row['steps']*2), (m['cases'], FILE, m['cases'][FILE]*2),
                (artifacts[0]['workflow_run'], 'id', 11), (artifacts[0], 'size_in_bytes', 5),
                (commit, 'parents', commit['parents'][::-1]), (data, log, data[log]*2),
                (data, log, data[log].replace(b'SHA256 digest', b'SHA256 digest of uploaded artifact is bad\nSHA256 digest')),
                (data, log, data[log].replace(b'actions/checkout@3', b'actions/checkout@4')),
                (data, log, data[log].replace(b'actions/upload-artifact@c', b'actions/upload-artifact@a')),
                (data, log, data[log].replace(m['bunRevision'].encode(), b'unknown')),
                (data, log, data[log].replace(checkout.encode(), m['head'].encode())),
                (data, log, data[log].replace(b'Artifact ID 2', b'Artifact ID 3')),
                (data, '/actions/artifacts/2/zip', b'bad'), (artifacts[0], 'expired', True),
                (artifacts[0], 'digest', 'sha256:'+'0'*64), (artifacts[0], 'name', artifacts[1]['name']),
                (data[route+'/attempts/1/jobs?per_page=100&page=1'], 'jobs', [])]
        for obj, key, bad in mutations:
            with self.subTest(field=key), self.assertRaises(ValueError):
                old, obj[key] = obj[key], bad
                try:
                    collect()
                finally:
                    obj[key] = old

    def test_lossy_producer(self):
        marker = 'sk-' + 'X' * 28  # inert redactor fixture, never log the stream
        path = self.root / FILE
        original = path.read_bytes()
        try:
            for scope, title in [(marker, 'ok'), ('ok', marker), ('ok', '\ufffd')]:
                path.write_text("import {describe,test} from 'bun:test'; "
                                f"describe({json.dumps(scope)},()=>test({json.dumps(title)},()=>{{}}));")
                result = self.run_fixture('bun', 'fixture.ts', 'integration', check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b'Lossy Bun identity', result.stderr)
                self.assertNotIn(marker.encode(), result.stdout + result.stderr)
                self.assertNotIn(b'bunTestIdentity', result.stdout)
                self.assertNotIn(b'"lane":', result.stdout)
        finally:
            path.write_bytes(original)

    def test_lossy_file_name(self):
        for name in ['sk-' + 'X' * 28, 'bad\ufffd']:
            other = f'tests/integration/{name}.test.ts'
            self.run_fixture('git', 'mv', FILE, other)
            try:
                result = self.run_fixture('bun', 'fixture.ts', 'integration', check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b'Lossy Bun identity', result.stderr)
                self.assertNotIn(name.encode(), result.stdout + result.stderr)
                self.assertNotIn(b'"lane":', result.stdout)
            finally:
                self.run_fixture('git', 'mv', other, FILE)

    def test_receipt_proof(self):
        receipt = json.loads(self.stream.splitlines()[2])
        self.assertIs(receipt.get('lossless'), True)
        self.stream_change(lambda r: r[2].pop('lossless'))
        self.check(1)
        for invalid in [False, None, 1, 'true']:
            self.stream_change(lambda r: r[2].update(lossless=invalid))
            self.check(1)

    def test_powershell_artifact(self):
        # Run the workflow verbatim with only the Docker executable replaced by
        # a local native pipeline source. Test receipt validation independently
        # of the outer digest by recomputing it for each malformed proof.
        workflow = ROOT / '.github/workflows/windows-container-ci.yml'
        extract = "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))"
        steps = json.loads(self.run_fixture('bun', '-e', extract, workflow))['jobs']['windows-container']['steps']
        step, = [s['run'] for s in steps if s.get('id') == 'suite']
        driver = self.root / 'capture.ps1'
        driver.write_text(step.replace('docker run ', 'bun replay.js '))
        (self.root / 'replay.js').write_text(
            "process.stdout.write(await Bun.file('input.jsonl').text()); process.exitCode=+process.env.REPLAY_EXIT;")
        artifact = self.root / 'bun-evidence.jsonl'

        def capture(stream, exit_code=0):
            artifact.unlink(missing_ok=True)
            (self.root / 'input.jsonl').write_bytes(stream)
            env = dict(os.environ, RUNNER_TEMP=str(self.root), CI_LANE='integration',
                       SWARM_CI_SHA=self.plan['checkout'], REPLAY_EXIT=str(exit_code))
            return subprocess.run(['pwsh', '-NoProfile', '-NonInteractive', '-File', driver],
                                  cwd=self.root, capture_output=True, env=env)

        result = capture(self.stream)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(b'bunTestIdentity', result.stdout)
        self.assertEqual(artifact.read_bytes(), self.stream)
        self.data[0]['bun-evidence.jsonl'] = artifact.read_bytes()
        self.assertEqual(self.check(0)['direct'], 2)
        for change in [lambda r: r[2].pop('lossless'), lambda r: r[2].update(lossless=False),
                       lambda r: r[2].update(lossless='true'), lambda r: r[2].update(lossless=1)]:
            self.stream_change(change)
            result = capture(self.data[0]['bun-evidence.jsonl'])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b'Invalid Bun losslessness proof', result.stderr)
            self.assertNotIn(b'"lane":', artifact.read_bytes())
        body, footer, _ = self.stream.rsplit(b'\n', 2)
        body = body.replace(b'"lossless":true', br'"loss\u006cess":false,"lossless":true') + b'\n'
        duplicate = body + compact(dict(json.loads(footer), evidenceSha256=sha(body))) + b'\n'
        self.assertIn(b'Invalid Bun losslessness proof', capture(duplicate).stderr)
        self.assertNotEqual(capture(self.stream.replace(b'a > b', b'a > c')).returncode, 0)
        self.assertEqual(capture(self.stream, 17).returncode, 17)
        self.assertNotIn(b'"lane":', artifact.read_bytes())

        path = self.root / FILE
        original = path.read_bytes()
        try:
            title = 'λ & <🌊>\nsecond line'
            path.write_text("import {test} from 'bun:test'; "
                            f"test({json.dumps(title)},()=>{{}}); test.skip('later',()=>{{}}); test.todo('later');")
            stream = self.run_fixture('bun', 'fixture.ts', 'integration')
            self.assertEqual(capture(stream).returncode, 0)
            self.assertEqual(artifact.read_bytes(), stream)
            rows = [json.loads(line) for line in stream.splitlines()]
            self.assertEqual(rows[0]['title'], [title])
            self.assertEqual([r['status'] for r in rows[:3]], ['pass', 'skip', 'todo'])
            self.assertEqual(rows[2]['occurrence'], 2)
            self.assertIs(rows[3]['lossless'], True)
        finally:
            path.write_bytes(original)

    def test_real_pair(self):
        self.assertEqual(self.check(0)['direct'], 2)

    def stream_change(self, change, index=0):
        rows = [json.loads(line) for line in self.stream.splitlines()]
        change(rows)
        body = b''.join(compact(row) + b'\n' for row in rows[:-1])
        rows[-1]['evidenceSha256'] = sha(body)
        self.data[index]['bun-evidence.jsonl'] = body + compact(rows[-1]) + b'\n'

    def side_change(self, **updates):
        payload = json.loads(self.side)['payload']
        payload.update(updates)
        self.data[1]['integration-0.json.identity'] = compact(dict(payload=payload, sha256=sha(compact(payload))))

    def test_equal_count_substitution(self):
        self.stream_change(lambda r: r[0].update(title=['a > b ']))
        result = self.check(2)
        self.assertTrue(result['missing'] and result['extra'])

    def test_ambiguous(self):
        self.stream_change(lambda r: r[1].update(title=r[0]['title'], occurrence=2))
        self.assertTrue(self.check(2)['ambiguous'])

    def test_wrong_binding(self):
        for change in [dict(checkout='a'*40), dict(sha='a'*40), dict(tree='b'*40), dict(attempt='2'),
                       dict(platform='win32'), dict(end=False), dict(lossless=False), dict(retry=True),
                       dict(reportSha256='f'*64), dict(owner='other'), dict(schemaVersion=True), dict(blockers=['skip'])]:
            with self.subTest(change=change):
                self.side_change(**change)
                self.check(1)

    def test_skip_todo(self):
        for status in ['skip', 'todo']:
            self.stream_change(lambda r: (r[0].update(status=status),
                               r[2].update(passed=1, skipped=int(status=='skip'), todo=int(status=='todo'))))
            self.assertTrue(self.check(2)['nonpass'])

    def test_incomplete_stream(self):
        for change in [lambda r: r.pop(2), lambda r: r.pop(3), lambda r: r[0].pop('bunTestIdentity'),
                       lambda r: r[0].update(occurrence=2), lambda r: r[2].update(total=3),
                       lambda r: r[3].update(skipped=1), lambda r: r[-1].update(commit='a'*40)]:
            self.stream_change(change)
            self.check(1)

    def test_no_fallback(self):
        for i in range(3):
            self.setUp()
            self.data[i].clear()
            self.check(1)
        self.setUp()
        self.m['jobs'].pop()
        self.data = self.data[:1]
        self.check(1)

    def test_cross_workflow_attempt_mismatch(self):
        self.m['jobs'][0]['attempt'] = '2'
        self.check(1)

    def test_no_implicit_allowances(self):
        self.m['allowSkips'] = True
        self.check(1)

    def test_no_unknown_proof_fields(self):
        self.side_change(skipped=True)
        self.check(1)

    def test_no_loss_or_empty_inventory(self):
        for change in [dict(discovered=[]), dict(cases={}), dict(lanes=['integration', 'unit']),
                       dict(tracked=[FILE, FILE.upper()]), dict(nativePlatforms=['linux', 'darwin'])]:
            self.setUp()
            self.m.update(change)
            self.check(1)
        self.setUp()
        del self.m['jobs'][0]['lossless']
        self.check(1)

    def test_malformed_zip_member_or_sidecar(self):
        for raw in [self.side[:-1], self.side.replace(b'"end":true', b'"end":false,"end":true'),
                    self.side.replace(b'"occurrence":1', b'"occurrence":3')]:
            self.data[1]['integration-0.json.identity'] = raw
            self.check(1)
        self.setUp()
        self.data[1]['../other.identity'] = self.side
        self.check(1)

    def test_reordered_duplicate_and_redaction(self):
        rows = json.loads(self.side)['payload']['rows']
        rows[1].update(title=rows[0]['title'], occurrence=2)
        self.side_change(rows=rows, blockers=['duplicate'])
        self.assertTrue(self.check(2)['ambiguous'])
        self.side_change(rows=rows[::-1], blockers=['duplicate'])
        self.check(1)
        self.setUp()
        self.stream_change(lambda r: r[0].update(title=['[REDACTED:key]']))
        self.assertTrue(self.check(2)['ambiguous'])

    def test_native_smoke_does_not_credit_guidance(self):
        import runpy
        native = runpy.run_path(str(CLI))['native']
        job = dict(self.m['jobs'][1], surface='smoke')
        self.m['tracked'] += [self.guidance, 'tests/smoke/demo.test.ts']
        owner = 'surface:smoke/smoke-tests'
        specs = {owner: ('smoke', ['tests/smoke/demo.test.ts'])}
        rows = list(native(self.m, job, self.checks.copy(), [owner], [owner], specs))
        self.assertEqual(rows, [(('smoke', owner, 'tests/smoke/demo.test.ts', ('check',)), 'pass')])

    def test_ambiguous_guidance_cannot_clear_smoke(self):
        import runpy
        native = runpy.run_path(str(CLI))['native']
        job = dict(self.m['jobs'][1], surface='smoke')
        self.m['tracked'] += [self.guidance, 'tests/smoke/demo.test.ts']
        owner = 'surface:smoke/smoke-tests'
        specs = {owner: ('smoke', ['tests/smoke/demo.test.ts'])}
        name = 'guidance-tests.identity'
        for marker in ('[REDACTED:key]', '\ufffd'):
            with self.subTest(marker=marker):
                members = self.checks.copy()
                payload = json.loads(members[name])['payload']
                payload['rows'][0]['title'] = [marker, 'check']
                members[name] = compact(dict(payload=payload, sha256=sha(compact(payload))))
                with self.assertRaisesRegex(ValueError, 'guidance blockers'):
                    list(native(self.m, job, members, [owner], [owner], specs))

    def unit_shards(self, titles=(FIRST, SECOND)):
        run = self.run_fixture
        container, native = self.m['jobs']
        self.m.update(lanes=['unit'], jobs=[], tracked=self.units, discovered=self.units,
                      cases={file: [[file, ['check']]] for file in self.units})
        self.m['cases'][ANCHOR] = [[ANCHOR, [title]] for title in titles]
        (self.root / ANCHOR).write_text("import {test} from 'bun:test';" + ''.join(
            f'test({json.dumps(title)},()=>{{}});' for title in titles))
        self.data = []
        indices = []
        for shard in range(1, 7):
            self.m['jobs'].append(dict(container, surface='unit', shard=shard, jobId=str(shard)))
            self.data.append({'bun-evidence.jsonl': run('bun', 'fixture.ts', 'unit', str(shard))})
            indices.append(shard-1)
        for shard in range(1, 11):
            self.m['jobs'].append(dict(native, surface='unit', shard=shard, jobId=str(shard+6)))
            selected = self.units[shard-1::10]
            files = {'unit-inventory.txt': ('\n'.join(self.units)+'\n').encode(),
                     f'unit-shard-{shard}-expected-files.txt': ('\n'.join(selected)+'\n').encode()}
            identities = {}
            for i, file in enumerate(selected):
                name = f'unit-shard-{shard}-{i}.json'
                report = '.swarm/repository-validation/' + name
                run('bun', CI / 'repository-validation.ts', '--native-identities', '--surface', 'unit',
                    '--report', report, '--timeout', '120000', '--kill-timeout', '180000', '--suite-timeout',
                    '900000', '--max-output-bytes', '65536', '--', file)
                files[name] = (self.root / report).read_bytes()
                sidecar = self.root / 'native-bun' / (name+'.identity')
                identities[name+'.identity'] = sidecar.read_bytes()
                # Producers create exclusive files in the shared temp fixture.
                self.addCleanup(sidecar.unlink)
                self.addCleanup((self.root / report).unlink)
            self.data.extend([files, identities])
            indices.extend([shard+5]*2)
        self.m['nativePlatforms'].append('darwin')
        # Local fixture only: rebind the Linux reports to model a second OS.
        for shard in range(10):
            self.m['jobs'].append(dict(self.m['jobs'][6+shard], platform='darwin', jobId=str(17+shard)))
            files = dict(self.data[6+2*shard])
            identities = {}
            for name, raw in self.data[7+2*shard].items():
                payload = json.loads(raw)['payload']
                report = json.loads(files[name[:-9]])
                report['runtime']['platform'] = 'darwin'
                files[name[:-9]] = compact(report)
                payload.update(platform='darwin', reportSha256=sha(files[name[:-9]]))
                identities[name] = compact(dict(payload=payload, sha256=sha(compact(payload))))
            self.data.extend([files, identities])
            indices.extend([16+shard]*2)
        return indices

    def test_mac_automount_evidence(self):
        indices = self.unit_shards()
        name = 'automount-tests.identity'
        # Local fixture only: rebind the Linux run to model the Mac runner.
        payload = dict(json.loads(self.automount)['payload'], platform='darwin')
        # The real files hold one Windows-only case, which a Mac reports as a skip.
        title = 'runBoundedBunChild kills descendants holding inherited pipes on timeout (B)'
        source = (ROOT/AUTOMOUNT[0]).read_text(encoding='utf-8')
        self.assertIn(f"test.skipIf(process.platform !== 'win32')(\n\t'{title}'", source)
        payload['rows'].append(dict(file=AUTOMOUNT[0][2:], title=[title], occurrence=1, status='skip'))
        payload['counts'].update(skipped=1, total=3)
        payload['blockers'] = ['skip']
        def seal():
            return compact(dict(payload=payload, sha256=sha(compact(payload))))
        self.data[27][name] = seal()
        result = self.check(0, indices)
        self.assertEqual((result['direct'], result['paired']), (len(self.units)+1, 0))
        self.assertFalse([key for key, _ in result['provenance'] if key[0] == 'automount'])
        del self.data[27][name]
        for index, raw in [(29, seal()), (7, self.automount)]:  # Mac shard 2, Linux shard 1
            self.data[index][name] = raw
            self.assertEqual(self.check(1, indices)['detail'], 'unexpected native members')
            del self.data[index][name]
        payload['rows'][0]['status'] = 'skip'  # any other skip, such as a missing mount
        payload['counts'].update(passed=1, skipped=2)
        self.data[27][name] = seal()
        self.assertEqual(self.check(1, indices)['detail'], 'automount blockers')
        workflow = (ROOT/'.github/workflows/ci.yml').read_text(encoding='utf-8')
        self.assertIn(' '.join(['native-bun.ts automount bun --smol test', *AUTOMOUNT, '--timeout 30000']), workflow)

    def test_unit_sibling_omitted_everywhere(self):
        indices = self.unit_shards((FIRST,))
        self.assertEqual(len(self.m['discovered']), 11)
        self.assertEqual(self.check(1, indices)['detail'], 'stable unit baseline')

        self.m['cases'][ANCHOR].append([ANCHOR, [SECOND]])
        key = ['unit', ANCHOR, ANCHOR, [SECOND]]
        self.assertCountEqual(self.check(2, indices)['missing'],
                              [[key, leg] for leg in ('container:win32', 'native:linux', 'native:darwin')])

    def test_unit_sibling_substituted_everywhere(self):
        indices = self.unit_shards((FIRST, SECOND + ' changed'))
        self.assertEqual(self.check(1, indices)['detail'], 'stable unit baseline')
        self.m['cases'][ANCHOR][1] = [ANCHOR, [SECOND]]
        result = self.check(2, indices)
        self.assertEqual((len(result['missing']), len(result['extra'])), (3, 1))

    def test_unit_anchor_plan(self):
        indices = self.unit_shards()
        cases = self.m['cases'][ANCHOR]
        cases.append(cases[0])
        self.assertEqual(self.check(1, indices)['detail'], 'stable unit baseline')
        del self.m['cases'][ANCHOR]
        for field in ('tracked', 'discovered'):
            self.m[field] = [file for file in self.units if file != ANCHOR]
        self.assertEqual(self.check(1, indices)['detail'], 'stable unit baseline')

    def test_unit_anchor_cannot_pair(self):
        indices = self.unit_shards()
        index = self.units.index(ANCHOR) % 6
        self.stream = self.data[index]['bun-evidence.jsonl']
        for title in (FIRST, SECOND):
            def skip(rows):
                next(row for row in rows if row.get('title') == [title])['status'] = 'skip'
                next(row for row in rows if row.get('bunTestReceipt') == ANCHOR).update(passed=1, skipped=1)
            self.stream_change(skip, index)
            self.assertTrue(self.check(2, indices)['nonpass'])
            self.m['osPairs'] = [dict(file=ANCHOR, title=[title], skip=['container:win32'],
                                      requirePass='native:linux', reason='fixture')]
            self.assertEqual(self.check(1, indices)['detail'], 'stable unit OS pair')
            del self.m['osPairs']

    def test_unit_requires_full_scope(self):
        indices = self.unit_shards()
        self.m['nativePlatforms'].append('win32')
        self.assertEqual(self.check(1, indices)['detail'], 'missing job')
        self.m['nativePlatforms'] = ['linux']
        del self.m['jobs'][16:], self.data[26:]
        self.assertEqual(self.check(1, indices[:26])['detail'], 'stable unit scope')
        self.m['nativePlatforms'] = ['darwin']
        self.assertEqual(self.check(1, indices[:26])['detail'], 'stable unit scope')

    def test_reviewed_unit_pair(self):
        indices = self.unit_shards()
        self.stream = self.data[0]['bun-evidence.jsonl']
        owner = json.loads(self.stream.splitlines()[0])['bunTestIdentity']
        def skip(rows):
            rows[0].update(status='skip')
            rows[1].update(passed=0, skipped=1)
        self.stream_change(skip)
        self.check(2, indices)
        rule = dict(file=owner, title=['check'], skip=['container:win32'],
                    requirePass='native:linux', reason='fixture requires Linux')
        self.m['osPairs'] = [rule]
        result = self.check(0, indices)
        self.assertEqual((result['direct'], result['paired']), (len(self.units), 1))
        self.assertEqual(result['pairedCases'], [rule])
        for bad in ([], [rule, rule], [dict(rule, reason=' ')], [dict(rule, title=['*'])],
                    [dict(rule, skip=['*'])], [dict(rule, requirePass='container:win32')],
                    [dict(rule, requirePass='native:win32')], [dict(rule, allowTodo=True)]):
            with self.subTest(bad=bad):
                self.m['osPairs'] = bad
                self.check(1, indices)
        self.m['osPairs'] = [rule]
        self.m['nativePlatforms'].remove('darwin')
        mac_jobs = self.m['jobs'][16:]
        mac_data = self.data[26:]
        del self.m['jobs'][16:], self.data[26:]
        self.check(1, indices[:26])
        self.m['nativePlatforms'].append('darwin')
        self.m['jobs'].extend(mac_jobs)
        self.data.extend(mac_data)

        def todo(rows):
            rows[0].update(status='todo')
            rows[1].update(passed=0, todo=1)
        def duplicate(rows):
            skip(rows)
            rows[1].update(total=2, skipped=2)
            rows.insert(1, dict(rows[0], occurrence=2))
        self.stream_change(duplicate)
        result = self.check(2, indices)
        self.assertTrue(result['ambiguous'])
        self.assertEqual(result['paired'], 0)
        self.stream_change(todo)
        self.assertEqual(self.check(2, indices)['paired'], 0)
        self.stream_change(lambda rows: rows[0].update(title=['substituted']))
        self.assertTrue(self.check(2, indices)['missing'])
        self.stream_change(lambda rows: None)
        self.assertEqual(self.check(2, indices)['paired'], 0)  # stale split
        self.stream_change(skip)
        self.m['cases'][owner].append([owner, ['absent on every leg']])
        self.assertEqual(len(self.check(2, indices)['missing']), 3)
        self.m['cases'][owner].pop()

        # Linux cannot be replaced by a passing Darwin job.
        shard, index = self.units.index(owner) % 10, self.units.index(owner) // 10
        name = f'unit-shard-{shard+1}-{index}.json'
        files, identities = self.data[6+2*shard:8+2*shard]
        payload = json.loads(identities[name+'.identity'])['payload']
        def rebind():
            identities[name+'.identity'] = compact(dict(payload=payload, sha256=sha(compact(payload))))
        payload['retry'] = True
        rebind()
        self.check(1, indices)
        payload['retry'] = False
        report = json.loads(files[name])
        row = report['results'][0]
        lines = '0 pass\n1 skip\n0 fail\nRan 1 test across 1 file. [1ms]'
        row.update(stderr=lines, nativeTerminalSha256=sha(compact([lines, len(lines), lines])))
        files[name] = compact(report)
        payload.update(terminal=dict(bytes=len(lines), lines=lines), blockers=['skip'],
                       reportSha256=sha(files[name]))
        payload['counts'].update(passed=0, skipped=1)
        payload['rows'][0]['status'] = 'skip'
        rebind()
        self.assertEqual(self.check(2, indices)['paired'], 0)
        self.m['osPairs'] = [dict(rule, skip=['container:win32', 'native:linux'],
                                  requirePass='native:darwin', reason='Darwin fixture')]
        self.assertEqual(self.check(0, indices)['paired'], 1)

    def test_integration_cannot_pair(self):
        self.m['osPairs'] = [dict(file=FILE, title=['a', 'b'], skip=['container:win32'],
                                  requirePass='native:linux', reason='fixture')]
        self.check(1)

    def test_six_to_ten_shards(self):
        indices = self.unit_shards()
        result = self.check(0, indices)
        self.assertEqual((result['direct'], result['paired']), (len(self.units)+1, 0))
        anchors = [(key, proof) for key, proof in result['provenance'] if key[1] == ANCHOR]
        self.assertCountEqual([key for key, _ in anchors],
                              [['unit', ANCHOR, ANCHOR, [title]] for title in (FIRST, SECOND)])
        for _, proof in anchors:
            self.assertCountEqual(proof, ['container:win32', 'native:linux', 'native:darwin'])
            for rows in proof.values():
                self.assertEqual([status for _, status in rows], ['pass'])
        name = 'unit-shard-1-0.json'
        raw = self.data[6][name]
        side = self.data[7][name+'.identity']
        self.assertNotIn(b'TAIL_CANARY', raw + side)
        prefix = json.loads(raw)['results'][0]['stderr']
        self.assertEqual(len(prefix.encode()), 65536)
        self.assertNotIn('Ran 1 test', prefix)
        proof = json.loads(side)['payload']['terminal']
        self.assertGreater(proof['bytes'], 80000)
        lines = proof['lines']
        self.assertIn('1 pass\n', lines)
        self.assertIn('Ran 1 test across 1 file.', lines)

        def reject(terminal=proof, stderr=prefix, rebind=True, **changes):
            report = json.loads(raw)
            row = report['results'][0]
            row.update(stderr=stderr, **changes)
            if rebind:
                row['nativeTerminalSha256'] = sha(compact([stderr, terminal['bytes'], terminal['lines']]))
            diagnostic = compact(report)
            payload = json.loads(side)['payload']
            payload.update(terminal=terminal, reportSha256=sha(diagnostic))
            self.data[6][name] = diagnostic
            self.data[7][name+'.identity'] = compact(dict(payload=payload, sha256=sha(compact(payload))))
            self.check(1, indices)

        # Same count, different capture; recomputing the envelope is insufficient.
        other = json.loads(self.data[7]['unit-shard-1-1.json.identity'])['payload']
        self.assertEqual(other['counts'], json.loads(side)['payload']['counts'])
        reject(other['terminal'], rebind=False)
        reject(dict(proof, bytes=proof['bytes'] + 1), rebind=False)
        reject(stderr='y' + prefix[1:], rebind=False)
        reject(stderr='short', stdout=lines)
        reject(stderr=('x' * (65535 - len(lines))) + '\n' + lines.replace('1 pass', '9 pass'))
        reject(attempts=[])
        reject(dict(proof, bytes=65536))
        reject(dict(proof, bytes=True))
        reject(dict(proof, bytes=65537))  # too few omitted bytes to contain the footer
        for invalid in ['', lines.split('Ran')[0], lines + '\nextra', ' ' * 257 + lines,
                        lines.replace('1 pass', '01 pass'), lines.replace('1 pass', '2 pass'),
                        lines.replace('0 fail', '1 fail'), lines.replace('1 file', '2 files'),
                        lines.split('[')[0] + '[free text]']:
            with self.subTest(invalid=invalid):
                reject(dict(proof, lines=invalid))
        self.data[6][name], self.data[7][name+'.identity'] = raw, side
        self.data[6]['unit-shard-1-expected-files.txt'] = b'other\n'
        self.check(1, indices)

    def test_stale_pr_or_workflow(self):
        self.m['pr'] = 2
        self.check(1)
        self.setUp()
        self.m['jobs'][0]['workflowSha'] = 'a' * 40
        self.check(1)

    def test_bounded_report_needs_terminal_proof(self):
        report = json.loads(self.report)
        report['results'][0]['stderr'] = 'no terminal summary'
        proof = json.loads(self.side)['payload']['terminal']
        row = report['results'][0]
        row['nativeTerminalSha256'] = sha(compact([row['stderr'], proof['bytes'], proof['lines']]))
        raw = compact(report)
        self.side_change(reportSha256=sha(raw))
        self.data[2]['integration-0.json'] = raw
        self.check(1)

if __name__ == '__main__':
    unittest.main()
