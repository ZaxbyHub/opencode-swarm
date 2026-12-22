"""Run with Python 3 and pwsh on PATH. No external downloads."""
import hashlib
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest


SCRIPT = Path(__file__).resolve().parents[3] / 'scripts/ci/windows-container/prepare-bun.ps1'
DATA = b'complete payload'
PIN = hashlib.sha256(DATA).hexdigest()


class DownloadTest(unittest.TestCase):
    def check_download(self, replies, error=None):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                reply = replies[min(len(requests), len(replies) - 1)]
                requests.append(self.path)
                if isinstance(reply, int) and reply >= 400:
                    self.send_error(reply)
                    return
                self.send_response(200)
                self.send_header('Content-Length', str(len(DATA)))
                self.end_headers()
                self.wfile.write({'cut': DATA[:4], 'bad': b'x' * len(DATA)}.get(reply, DATA))

        # Run the actual preparation preamble and functions, not the tool list.
        preamble, marker, _ = SCRIPT.read_text().partition('$bun = Get-PinnedFile')
        self.assertTrue(marker)
        with tempfile.TemporaryDirectory() as tmp, HTTPServer(('127.0.0.1', 0), Handler) as server:
            url = f'http://127.0.0.1:{server.server_port}/tool'
            probe = Path(tmp) / 'probe.ps1'
            probe.write_text(preamble + f"Get-PinnedFile '{url}' 'tool.zip' '{PIN}'\n")
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                result = subprocess.run(
                    ['pwsh', '-NoProfile', '-NonInteractive', '-File', str(probe),
                     '-Source', tmp, '-Context', str(Path(tmp) / 'context')],
                    env=dict(os.environ, RUNNER_TEMP=tmp, NO_PROXY='127.0.0.1'),
                    capture_output=True, text=True, timeout=30,
                )
            finally:
                server.shutdown()
            output = result.stdout + result.stderr
            self.assertEqual(requests, ['/tool'] * len(replies), output)
            folder = Path(tmp) / 'swarm-tools-download'
            if error:
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn(error, output)
                self.assertEqual(list(folder.iterdir()), [])
            else:
                self.assertEqual(result.returncode, 0, output)
                self.assertEqual(list(folder.iterdir()), [folder / 'tool.zip'])
                self.assertEqual((folder / 'tool.zip').read_bytes(), DATA)
                self.assertIn(f'tool.zip sha256={PIN}', output)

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
