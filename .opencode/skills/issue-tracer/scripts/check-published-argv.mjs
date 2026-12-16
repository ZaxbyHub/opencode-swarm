import { lstatSync, readFileSync, readSync } from 'node:fs';

const sha = /^[0-9a-f]{40}$/;
const classes = new Set(['DISCRIMINATING', 'PRESERVING', 'NEW-SURFACE', 'NON-EXECUTABLE']);
// Multi-issue mode joins the bound bodies on stdin with this exact marker line
// (see the "Published acceptance commands" section of references/acceptance-checks.md).
const BODY_SEPARATOR = '<<<published-issue-body-separator>>>';

function read(file) {
	if (file === '-') {
		const buffer = Buffer.alloc(1024 * 1024 + 1);
		let size = 0;
		while (size < buffer.length) {
			const count = readSync(0, buffer, size, buffer.length - size, null);
			if (!count) break;
			size += count;
		}
		if (size === buffer.length) throw new Error('published issue body exceeds 1 MiB');
		return buffer.subarray(0, size).toString('utf8').split(/\r?\n/);
	}
	const info = lstatSync(file);
	if (!info.isFile() || info.size > 1024 * 1024) {
		throw new Error('expected a regular input file of at most 1 MiB');
	}
	return readFileSync(file, 'utf8').split(/\r?\n/);
}

function section(lines, heading) {
	const start = lines.indexOf(heading);
	if (start < 0 || lines.lastIndexOf(heading) !== start) {
		throw new Error(`expected exactly one ${heading} section`);
	}
	const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
	return lines.slice(start + 1, end === -1 ? lines.length : end);
}

function publishedCriteria(lines) {
	const criteria = new Map();
	let current;
	for (const line of section(lines, '## Acceptance criteria')) {
		const criterion = /^- \[[ xX]\] (AC\d+):/.exec(line);
		if (criterion) {
			if (criteria.has(criterion[1])) throw new Error(`duplicate published ${criterion[1]}`);
			current = {};
			criteria.set(criterion[1], current);
		}
		const field = /^\s+- (class|argv):\s*(.*)$/.exec(line);
		if (field && current) {
			if (Object.hasOwn(current, field[1])) throw new Error(`duplicate published ${field[1]}`);
			current[field[1]] = field[2].trim();
		}
	}
	return criteria;
}

// Split the joined stdin payload into per-issue bodies. In single-issue (legacy)
// mode there is no --searched-issues option: the payload is one body exactly as
// before, and a marker line inside it is ordinary body text. In multi-issue mode
// the body count must equal the number of bound issues, so a marker line inside
// a body cannot create a phantom split without failing closed.
function splitBodies(payloadLines, searchedIssues) {
	if (!searchedIssues) return [payloadLines];
	const parts = [];
	let current = [];
	for (const line of payloadLines) {
		if (line.trim() === BODY_SEPARATOR) {
			parts.push(current);
			current = [];
		} else {
			current.push(line);
		}
	}
	parts.push(current);
	if (parts.length !== searchedIssues.length) {
		throw new Error(`expected ${searchedIssues.length} published issue bodies, found ${parts.length}`);
	}
	return parts;
}

function acNumericOrder(a, b) {
	return Number(a.slice(2)) - Number(b.slice(2));
}

// Parse the raw `published-ac-map` value: comma-separated AC<trace>=<issue>#<source> pairs.
// Fail closed on malformed grammar, duplicate trace ids, and double-consumed sources.
function parseAcMap(raw) {
	const map = new Map();
	const consumed = new Set();
	if (!raw) return map;
	for (const pieceRaw of raw.split(',')) {
		const piece = pieceRaw.trim();
		if (!piece) continue;
		const pair = /^(AC\d+)=(\d+)#(AC\d+)$/.exec(piece);
		if (!pair) throw new Error(`malformed published-ac-map pair: ${piece}`);
		const [, traceId, issue, source] = pair;
		if (map.has(traceId)) throw new Error(`trace ${traceId} mapped more than once`);
		const consumeKey = `${issue}#${source}`;
		if (consumed.has(consumeKey)) throw new Error(`source ${consumeKey} consumed by more than one mapping`);
		consumed.add(consumeKey);
		map.set(traceId, { issue, source });
	}
	return map;
}

// Build the union of published criteria across bound bodies. Mapping applies
// PER BODY, BEFORE the cross-body literal merge: a mapped source is consumed
// inside its own body and contributes nothing to the literal union; the merge
// then applies only to unmapped ids (identical duplicates accepted, differing
// duplicates fail closed); a mapped trace id that also exists literally fails
// closed; the union is built in canonical numeric AC order so diagnostics are
// deterministic regardless of pair order.
function resolveUnion(bodiesByNumber, acMapRaw, canonicalOrder) {
	const acMap = parseAcMap(acMapRaw);
	// Binding + conflict checks first, so a mapped-and-literal id fails closed
	// even when its source would also be missing (order-independent diagnostics).
	for (const [traceId, { issue }] of acMap) {
		if (!bodiesByNumber.has(issue)) throw new Error(`mapped issue ${issue} is not a bound issue`);
		for (const criteria of bodiesByNumber.values()) {
			if (criteria.has(traceId)) throw new Error(`trace ${traceId} is both mapped and literally present`);
		}
	}
	const mapped = new Map();
	for (const [traceId, { issue, source }] of acMap) {
		const criteria = bodiesByNumber.get(issue);
		const sourceCriterion = criteria.get(source);
		if (!sourceCriterion) throw new Error(`mapped source ${issue}#${source} not found`);
		mapped.set(traceId, { class: sourceCriterion.class, argv: sourceCriterion.argv });
	}
	const literals = new Map();
	for (const [issue, criteria] of bodiesByNumber) {
		for (const [id, criterion] of criteria) {
			if ([...acMap.values()].some((entry) => entry.issue === issue && entry.source === id)) continue;
			if (literals.has(id)) {
				const previous = literals.get(id);
				if (previous.class !== criterion.class || previous.argv !== criterion.argv) {
					throw new Error(`duplicate published ${id} across bound issues differ`);
				}
			} else {
				literals.set(id, { class: criterion.class, argv: criterion.argv });
			}
		}
	}
	for (const traceId of acMap.keys()) {
		if (literals.has(traceId)) throw new Error(`trace ${traceId} is both mapped and literally present`);
	}
	// Canonical numeric ordering applies only in multi-issue/mapped mode (it is
	// what makes mapping diagnostics order-independent). The legacy single-issue
	// path keeps the published body's own insertion order byte-for-byte.
	const union = new Map();
	const ids = [...literals.keys(), ...mapped.keys()];
	if (canonicalOrder) ids.sort(acNumericOrder);
	for (const id of ids) {
		union.set(id, literals.get(id) ?? mapped.get(id));
	}
	return union;
}

function traceChecks(lines) {
	const rows = new Map();
	for (const line of section(lines, '## Acceptance checks')) {
		if (!/^\|\s*AC\d+\s*\|/.test(line)) continue;
		const fields = line.trim().slice(1, -1).split(/(?<!\\)\|/).map((field) => field.trim());
		if (fields.length !== 8 || rows.has(fields[0])) throw new Error(`malformed or duplicate trace row ${fields[0]}`);
		const [id, classification, checkId, argv] = fields;
		rows.set(id, { classification, checkId, argv });
	}
	return rows;
}

try {
	const options = new Map();
	const argv = process.argv.slice(2);
	for (let i = 0; i < argv.length; i += 2) {
		const name = argv[i];
		if (!['--reproduction', '--published-issue-body', '--published-replay', '--expected-head', '--checkpoint-manifest', '--searched-issues', '--ac-map'].includes(name) ||
			options.has(name) || !argv[i + 1]) throw new Error('invalid arguments');
		options.set(name, argv[i + 1]);
	}
	const payloadLines = read(options.get('--published-issue-body'));
	const searchedIssues = options.has('--searched-issues')
		? options.get('--searched-issues').split(',').map((entry) => entry.trim()).filter(Boolean)
		: null;
	if (searchedIssues && searchedIssues.length < 2) {
		throw new Error('--searched-issues requires at least two bound issues');
	}
	const bodies = splitBodies(payloadLines, searchedIssues);
	const bodiesByNumber = new Map();
	for (const [index, lines] of bodies.entries()) {
		const number = searchedIssues ? String(searchedIssues[index]) : null;
		if (number && bodiesByNumber.has(number)) throw new Error(`bound issue ${number} listed more than once`);
		bodiesByNumber.set(number ?? 'single', publishedCriteria(lines));
	}
	const acMapRaw = options.get('--ac-map') ?? '';
	const published = resolveUnion(bodiesByNumber, acMapRaw, searchedIssues !== null || acMapRaw !== '');
	const traced = traceChecks(read(options.get('--reproduction')));
	if (!published.size || !traced.size) throw new Error('acceptance criteria or checks are empty');
	const evidence = new Map();
	if (options.has('--published-replay')) {
		const expectedHead = options.get('--expected-head');
		if (!sha.test(expectedHead ?? '') || !options.has('--checkpoint-manifest')) {
			throw new Error('published replay requires expected head and checkpoint manifest');
		}
		const manifest = read(options.get('--checkpoint-manifest'));
		if (manifest.at(-1) === '') manifest.pop();
		const [manifestHeader, ...baseLines] = manifest;
		if (![1, 2, 3].some((version) => manifestHeader === `# issue-tracer checkpoint manifest v${version} rows=${baseLines.length}`)) {
			throw new Error('invalid checkpoint manifest header');
		}
		const pairs = new Map();
		for (const [index, line] of baseLines.entries()) {
			const fields = line.split('\t');
			const [seq, kind, file, , , id, , , base] = fields;
			if (fields.length !== 10 || seq !== String(index + 1) || !file ||
				!/^C[0-9]+$/.test(id) || !sha.test(base)) throw new Error('invalid checkpoint row');
			const key = JSON.stringify([file, id]);
			if (kind !== (pairs.has(key) ? 'AMEND' : 'CHECKPOINT')) throw new Error('invalid checkpoint history');
			pairs.set(key, { id, base });
		}
		const bases = new Map();
		for (const { id, base } of pairs.values()) {
			if (bases.has(id) && bases.get(id) !== base) throw new Error('divergent checkpoint base identities');
			bases.set(id, base);
		}
		const [header, ...lines] = read(options.get('--published-replay'));
		if (header !== 'ac_id\targv\tbase_sha\tbase_exit\thead_sha\thead_exit') throw new Error('invalid replay header');
		for (const line of lines.filter(Boolean)) {
			const fields = line.split('\t');
			const [id, replayArgv, base, baseExit, head, headExit] = fields;
			const check = traced.get(id);
			const criterion = published.get(id);
			if (fields.length !== 6 || evidence.has(id) || base === head ||
				!check || check.classification === 'NON-EXECUTABLE' ||
				base !== bases.get(check.checkId) || head !== expectedHead ||
				!replayArgv || replayArgv !== criterion?.argv || ![baseExit, headExit].every((code) =>
					/^(0|[1-9][0-9]{0,2})$/.test(code) && Number(code) <= 255)) {
				throw new Error('invalid or stale published replay row');
			}
			evidence.set(id, fields);
		}
	}
	for (const [id, criterion] of published) {
		const check = traced.get(id);
		const nonExecutable = /^NON-EXECUTABLE\(([A-Z_]+)\)$/.exec(criterion.class ?? '');
		const classification = nonExecutable ? 'NON-EXECUTABLE' : criterion.class;
		if (!classes.has(classification) || !check || check.classification !== classification ||
			(nonExecutable && nonExecutable[1] !== check.checkId)) {
			console.error(`${id} published classification differs from trace or is invalid`);
			process.exitCode = 1;
			continue;
		}
		if (classification === 'NON-EXECUTABLE') continue;
		const replay = evidence.get(id);
		if (classification === 'DISCRIMINATING' && replay && replay[1] === criterion.argv &&
			replay[3] === '0' && replay[5] === '0') {
			console.error(`${id} published argv was green at both ends in the supplied replay and cannot witness the fix`);
			process.exitCode = 1;
		}
		if (!criterion.argv || check.argv !== criterion.argv) {
			console.error(`${id} published argv: ${JSON.stringify(criterion.argv ?? '(missing)')} | trace argv: ${JSON.stringify(check.argv)}`);
			process.exitCode = 1;
		} else {
			console.log(`${id} published argv matches trace`);
		}
	}
	for (const [id, check] of traced) {
		if (!published.has(id)) {
			if (searchedIssues) {
				console.error(`${id} published argv: (missing) | trace argv: ${check.argv} | searched issues: ${searchedIssues.join(',')}`);
			} else {
				// Legacy single-issue diagnostic, byte-identical to the pre-multi-issue behavior.
				console.error(`${id} published argv: (missing) | trace argv: ${check.argv}`);
			}
			process.exitCode = 1;
		}
	}
} catch (error) {
	console.error(`check-published-argv: ${error.message}`);
	process.exitCode = 1;
}
