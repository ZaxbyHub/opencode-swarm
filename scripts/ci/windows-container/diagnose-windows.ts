// Diagnostic branch only. Use the same per-file executor and one Windows
// container, not separate containers that clear cross-file state.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from './run-suite';

if (process.platform !== 'win32') throw new Error('Expected Windows');
const root = mkdtempSync(join(tmpdir(), 'ci-metadata-'));
try {
 const dir = join(root, 'workspace');
 mkdirSync(dir);
 const target = join(dir, 'sample.json');
 const meta = (p: string) => {
   const s = statSync(p, { bigint: true });
   return [s.size,s.ino,s.mtimeNs,s.ctimeNs].map(String);
 };
 let sameFile = 0;
 let sameDir = 0;
 let wrongBytes = 0;
 for (let i=0; i<50; i++) {
   writeFileSync(target, '"before"');
   const beforeFile=meta(target).join(':');
   await Bun.write(target, '"after!"');
   if (beforeFile === meta(target).join(':')) sameFile++;
   if (readFileSync(target, 'utf8') !== '"after!"') wrongBytes++;
   const beforeDir=meta(dir).join(':');
   const manifest=join(dir, 'Cargo.toml');
   writeFileSync(manifest, '[package]\n');
   if (beforeDir === meta(dir).join(':')) sameDir++;
   rmSync(manifest);
 }
 console.log(JSON.stringify({runs:50,unchangedSameSizeFile:sameFile,unchangedDirectory:sameDir,wrongBytes}));
} finally {
 rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
}
const files = [
 'src/services/config-doctor.test.ts',
 'tests/unit/tools/save-plan-snapshot-retry.adversarial.test.ts',
 'tests/unit/tools/sast-scan-profiles.test.ts',
 'tests/unit/evidence/archive.test.ts',
 'tests/unit/lang/dispatch-manifest-root-cache-bounded.test.ts',
 'tests/unit/lang/dispatch-manifest-root-invalidation.test.ts',
 'tests/unit/plan/manager.test.ts',
 'tests/unit/turbo/lean/evidence.test.ts',
 'tests/unit/utils/external-tool-runner.test.ts',
 'tests/integration/architect-delegation-injection.test.ts',
];
let failed = 0;
for (const file of files) {
 try { await execute([file.startsWith('tests/integration/') ? 'integration' : 'unit'], [file], [file]); }
 catch (error) { console.error(error); failed++; }
}
if (failed) throw new Error(`${failed} Windows diagnostic files failed`);
