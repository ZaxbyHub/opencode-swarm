import { spawn } from 'node:child_process';

const cases = [
  ['lstat', '/home'],
  ['readlink', '/home'],
  ['lstat', '/home/zaxbygraph-probe-nonexistent'],
  ['lstat', '/System/Volumes/Data/home'],
  ['readlink', '/System/Volumes/Data/home'],
];

for (const [operation, target] of cases) {
  const source = `const fs = require('node:fs'); try { const result = fs[${JSON.stringify(operation + 'Sync')}](${JSON.stringify(target)}); console.log(result?.isSymbolicLink?.() ? 'symlink' : String(result).slice(0, 120)); } catch (error) { console.log(error.code || error.name); }`;
  const child = spawn(process.execPath, ['-e', source], {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  }, 5_000);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      if (output.length < 512) output += chunk.toString('utf8').slice(0, 512 - output.length);
    });
  }
  await new Promise((resolve) => child.once('close', resolve));
  clearTimeout(deadline);
  console.log(JSON.stringify({ operation, target, expired, output: output.trim().slice(0, 160) }));
}
