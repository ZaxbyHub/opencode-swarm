"""Run with Python 3 and pwsh on PATH. No external downloads."""
import hashlib
import io
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
import zipfile


SCRIPT = Path(__file__).resolve().parents[3] / 'scripts/ci/windows-container/prepare-bun.ps1'
RIPGREP = SCRIPT.parents[1] / 'install-ripgrep.ps1'
DATA = b'complete payload'
PIN = hashlib.sha256(DATA).hexdigest()


class DownloadTest(unittest.TestCase):
    def serve(self, replies, data, run):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                reply = replies[min(len(requests), len(replies) - 1)]
                requests.append(self.path)
                if isinstance(reply, int) and reply >= 400:
                    self.send_error(reply)
                    return
                self.send_response(200)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write({'cut': data[:4], 'bad': b'x' * len(data)}.get(reply, data))

        with tempfile.TemporaryDirectory() as tmp, HTTPServer(('127.0.0.1', 0), Handler) as server:
            script, args = run(tmp, f'http://127.0.0.1:{server.server_port}/tool')
            probe = Path(tmp) / 'probe.ps1'
            probe.write_text(script)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                result = subprocess.run(
                    ['pwsh', '-NoProfile', '-NonInteractive', '-File', str(probe), *args],
                    env=dict(os.environ, RUNNER_TEMP=tmp, NO_PROXY='127.0.0.1'),
                    capture_output=True, text=True, timeout=30,
                )
            finally:
                server.shutdown()
            output = result.stdout + result.stderr
            self.assertEqual(requests, ['/tool'] * len(replies), output)
            yield Path(tmp), result, output

    def check_download(self, replies, error=None):
        # Run the actual preparation preamble and helper, not the tool list.
        preamble, marker, _ = SCRIPT.read_text().partition('$bun = Get-PinnedFile')
        self.assertTrue(marker)
        preamble = preamble.replace('$PSScriptRoot', f"'{SCRIPT.parent}'")

        def run(tmp, url):
            return (preamble + f"Get-PinnedFile '{url}' 'tool.zip' '{PIN}'\n",
                    ['-Source', tmp, '-Context', str(Path(tmp) / 'context')])

        for tmp, result, output in self.serve(replies, DATA, run):
            folder = tmp / 'swarm-tools-download'
            if error:
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn(error, output)
                self.assertEqual(list(folder.iterdir()), [])
            else:
                self.assertEqual(result.returncode, 0, output)
                self.assertEqual(list(folder.iterdir()), [folder / 'tool.zip'])
                self.assertEqual((folder / 'tool.zip').read_bytes(), DATA)
                self.assertIn(f'tool.zip sha256={PIN}', output)

    def check_ripgrep(self, replies, error=None):
        exe = b'fixture executable'
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('ripgrep-15.2.0-x86_64-pc-windows-msvc/rg.exe', exe)
        data = archive.getvalue()

        # Run the actual installer with only its URL and digests replaced.
        def run(tmp, url):
            script = RIPGREP.read_text().replace('$PSScriptRoot', f"'{RIPGREP.parent}'")
            for old, new in [
                ('https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/$name.zip', url),
                ('71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5', hashlib.sha256(data).hexdigest()),
                ('14231169855ec5205cf5a1b6f1db358ff4aed4247c86b69ce8aae647c77f6680', hashlib.sha256(exe).hexdigest()),
            ]:
                self.assertEqual(script.count(old), 1)
                script = script.replace(old, new)
            return script, ['-Destination', str(Path(tmp) / 'rg')]

        for tmp, result, output in self.serve(replies, data, run):
            self.assertEqual(sorted(p.name for p in tmp.iterdir()), ['probe.ps1', 'rg'])
            if error:
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn(error, output)
                self.assertEqual(list((tmp / 'rg').iterdir()), [])
            else:
                self.assertEqual(result.returncode, 0, output)
                self.assertEqual((tmp / 'rg/rg.exe').read_bytes(), exe)

    def test_ripgrep_recovery(self):
        self.check_ripgrep(['cut', 503, 200])

    def test_ripgrep_wrong_digest(self):
        self.check_ripgrep(['bad'], 'Unexpected SHA256')

    def test_recovery(self):
        self.check_download(['cut', 503, 200])

    def test_exhaustion(self):
        self.check_download(['cut'] * 3, 'ResponseEnded')

    def test_permanent(self):
        self.check_download([404], '404')

    def test_wrong_digest_after_retry(self):
        self.check_download([429, 'bad'], 'Unexpected SHA256')


if __name__ == '__main__':
    unittest.main()
