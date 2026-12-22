import { redactSecrets } from '../../../src/memory/redaction';
import type { parseBunCounts } from './suite-receipts';

type Identity = {
	file: string;
	title: string[];
	occurrence: number;
	status: 'pass' | 'skip' | 'todo';
};

function requireReport(ok: unknown, detail: string): asserts ok {
	if (!ok) throw new Error(`Invalid Bun identity report: ${detail}`);
}

// Bun 1.3.13 writes numeric control references *in addition* to the literal
// bytes (including NUL), so this is not standard XML. Decode only its dialect.
function decode(value: string): string {
	const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
	let controls = '';
	const decoded = value.replace(/&(?:(amp|lt|gt|apos|quot|#\d+);)?/g, (_, key: string) => {
		requireReport(key, 'unknown entity');
		if (!key.startsWith('#')) return entities[key];
		const code = Number(key.slice(1));
		requireReport(code < 32, 'unknown control reference');
		controls += String.fromCharCode(code);
		return '';
	});
	requireReport(controls === decoded.replace(/[^\x00-\x1f]/g, ''), 'control reference mismatch');
	return decoded;
}

/** Read only green, complete reports. File suites and counts are external expectations. */
export function parseBunIdentities(xml: string, counts: ReturnType<typeof parseBunCounts>, files: readonly string[], checkout = '', onLoss?: () => void): Identity[] {
	function titlePart(raw: string) {
		const safe = redactSecrets(raw);
		if (safe !== raw || raw.includes('\uFFFD')) onLoss?.();
		return safe;
	}
	// Bun can emit absolute filenames when a suite changes cwd. Strip only the exact checkout.
	const prefix = `${checkout.replaceAll('\\', '/')}/`;
	function reportFile(value: string): string {
		const file = value?.replaceAll('\\', '/');
		return checkout && file?.startsWith(prefix) ? file.slice(prefix.length) : file;
	}
	const pending = new Set(files);
	requireReport(pending.size === files.length && files.length === counts.files, 'file inventory');
	const cases: Identity[] = [];
	const occurrences = new Map<string, number>();
	const stack: { name: string; tests: string; skipped: string; start: number; nonpass: number }[] = [];
	let skipped = 0;
	let todo = 0;
	let offset = 0;
	function take(pattern: RegExp) {
		pattern.lastIndex = offset;
		const match = pattern.exec(xml);
		requireReport(match, `unexpected content at ${offset}`);
		offset = pattern.lastIndex;
		return match;
	}
	function open(kind: 'testsuites' | 'testsuite' | 'testcase') {
		const [, tag, attributes, closed] = take(/\s*<(testsuites?|testcase)((?: [a-z]+="[^"<>]*")+) *(\/?)>/y);
		requireReport(tag === kind && (!closed || kind === 'testcase'), `expected ${kind}`);
		const attrs: Record<string, string> = Object.create(null);
		for (const [, key, value] of attributes.matchAll(/ ([a-z]+)="([^"]*)"/g)) {
			requireReport(!(key in attrs), `duplicate ${key}`);
			attrs[key] = decode(value);
		}
		requireReport(attrs.name?.length, `missing ${kind} name`);
		return { attrs, closed };
	}
	take(/<\?xml version="1\.0" encoding="UTF-8"\?>/y);
	const { attrs: root } = open('testsuites');
	requireReport(root.name === 'bun test' && root.failures === '0' && root.tests === String(counts.total)
		&& root.skipped === String(counts.skipped + counts.todo), 'root counts');
	for (;;) {
		const next = take(/\s*(?=<(\/testsuites?>|testsuite |testcase ))/y)[1];
		if (next === '/testsuites>') break;
		if (next === '/testsuite>') {
			const suite = stack.pop();
			requireReport(suite && suite.tests === String(cases.length - suite.start)
				&& suite.skipped === String(skipped + todo - suite.nonpass), 'suite counts');
			take(/<\/testsuite>/y);
		} else if (next === 'testsuite ') {
			const { attrs } = open('testsuite');
			const file = reportFile(attrs.file);
			requireReport(attrs.failures === '0', 'non-green suite');
			if (!stack.length) {
				requireReport(pending.delete(file), `unexpected or repeated file ${file}`);
				requireReport(reportFile(attrs.name) === file, 'file name mismatch');
				// Bun embeds GitHub run metadata on each file, never on describe blocks.
				const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_SHA: sha } = process.env;
				const ci = server && repo && run ? `${server}/${repo}/actions/runs/${run}` : undefined;
				if (ci || sha) {
					take(/\s*<properties>/y);
					if (ci) requireReport(take(/\s*<property name="ci" value="([^"<>]+)" \/>/y)[1] === ci, 'CI run mismatch');
					if (sha) requireReport(take(/\s*<property name="commit" value="([0-9a-f]{40})" \/>/y)[1] === sha, 'commit mismatch');
					take(/\s*<\/properties>/y);
				}
			} else {
				requireReport(file === stack[0].name, 'nested file mismatch');
			}
			stack.push({
				name: stack.length ? titlePart(attrs.name) : file,
				tests: attrs.tests, skipped: attrs.skipped, start: cases.length, nonpass: skipped + todo,
			});
		} else {
			const { attrs, closed } = open('testcase');
			const file = stack[0]?.name;
			requireReport(file && reportFile(attrs.file) === file, 'case file mismatch');
			let status: Identity['status'] = 'pass';
			if (!closed) {
				const marker = take(/\s*<skipped( message="TODO")? \/>\s*<\/testcase>/y);
				status = marker[1] ? 'todo' : 'skip';
				if (status === 'skip') skipped++;
				else todo++;
			}
			const title = [...stack.slice(1).map(suite => suite.name), titlePart(attrs.name)];
			const key = JSON.stringify([file, title]);
			const occurrence = (occurrences.get(key) ?? 0) + 1;
			occurrences.set(key, occurrence);
			cases.push({ file, title, occurrence, status });
		}
	}
	take(/\s*<\/testsuites>\s*$/y);
	requireReport(!stack.length && !pending.size && cases.length === counts.total && skipped === counts.skipped
		&& todo === counts.todo && cases.length - skipped - todo === counts.passed, 'case reconciliation');
	return cases;
}