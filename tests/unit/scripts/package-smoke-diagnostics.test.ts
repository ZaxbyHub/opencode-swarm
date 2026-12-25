import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';

describe('package-smoke generated evaluation probe subprocess safety', () => {
	test('incomplete runs report bounded first-pass stages without raw diagnostics', () => {
		const script = fs.readFileSync('scripts/package-smoke.mjs', 'utf8');
		const probe = script
			.split("path.join(installDir, 'evaluation-api-probe.mjs')")[1]
			.split("runCommand(process.execPath, ['evaluation-api-probe.mjs']")[0];
		expect(probe).not.toContain('JSON.stringify(result.run)');
		expect(probe).toContain('package evaluation run did not complete');
		expect(probe).toContain('const result =');
		expect(probe.indexOf('unsubscribe')).toBeGreaterThan(
			probe.indexOf('const result ='),
		);
		expect(probe.indexOf('unsubscribe')).toBeLessThan(
			probe.indexOf('const replay ='),
		);
		expect(probe).toContain('executorReached');
		expect(probe).toContain('gitExits.length >= 32');
		expect(probe).toContain('gitExits.push([op, code])');
		expect(probe).toContain('/^[a-f0-9]{32}$/.test(row?.failureCode)');
		expect(probe).not.toContain('child.stderr');
	});
});
