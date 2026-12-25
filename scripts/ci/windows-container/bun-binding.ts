// Independent job log record; do not read the suite reports or dump the environment.
import { execFileSync } from 'node:child_process';

const [checkout, tree] = execFileSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], {
	encoding: 'utf8',
})
	.trim()
	.split(/\r?\n/);
const binding = [
	Bun.version,
	Bun.revision,
	process.platform,
	process.arch,
	process.cwd(),
	checkout,
	tree,
	process.env.GITHUB_WORKFLOW_REF,
	process.env.GITHUB_WORKFLOW_SHA,
	process.env.GITHUB_RUN_ID,
	process.env.GITHUB_RUN_ATTEMPT,
	process.env.GITHUB_JOB,
];
if (!binding.every(Boolean) || checkout !== process.env.GITHUB_SHA) {
	throw new Error('Incomplete Bun job binding or wrong checkout');
}
console.log(`BUN_BINDING ${JSON.stringify(binding)}`);
