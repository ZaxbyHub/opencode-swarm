import { expect, test } from 'bun:test';
import {
	readContextActivity,
	refreshGeneratedContextSection,
} from '../../../src/hooks/context-generated-sections';

const activityHeader = '## Agent Activity';
const noActivity = 'No tool activity recorded yet.';
const skillsHeading = '## Available Skills';
const previouslyRendered = '  - file:old/SKILL.md - old: Old skill.';
const freshSkills = '  - file:new/SKILL.md - new: New skill.';

test('only the valid marked span changes outside fences and orphan markers', () => {
	const marked = refreshGeneratedContextSection(
		'',
		'skills',
		previouslyRendered,
	);
	const start = marked.slice(0, marked.indexOf('\n'));
	const prefix = [
		'```markdown\n' + marked + '```\n',
		'~~~markdown\n' + marked + '~~~\n',
		`${start}\n${skillsHeading}\nUser prose beneath an unfinished marker.\n`,
		`${skillsHeading}\n${previouslyRendered}\n\n`,
	].join('\n');
	const suffix = '\nKeep this note.';
	const result = refreshGeneratedContextSection(
		prefix + marked + suffix,
		'skills',
		freshSkills,
	);

	expect(result).toBe(
		prefix + refreshGeneratedContextSection('', 'skills', freshSkills) + suffix,
	);
});

test('migrates historical skill stats and current coverage disclosure', () => {
	const suffix = '\nUser note with  two spaces.';
	const disclosure =
		'  NOTE: skill-usage history has been compacted (12 older entries evicted); at least the most recent 1 use(s) of each surviving skill are retained, so the usage counts and compliance rates above are a lower bound, not the full history.';
	for (const row of [
		'  old: old/SKILL.md (used: 9, compliance: 87%) → coder',
		`${previouslyRendered} (used: 9, compliance: 87%) → coder`,
	]) {
		const legacy = `${skillsHeading}\n${row}\n${disclosure}${suffix}`;
		const updated = refreshGeneratedContextSection(
			legacy,
			'skills',
			freshSkills,
		);
		expect(updated).not.toContain(row);
		expect(updated).not.toContain(disclosure);
		expect(updated).toContain(freshSkills);
		expect(updated.endsWith(suffix)).toBe(true);
		expect((updated.match(/^## Available Skills$/gm) ?? []).length).toBe(1);
	}
});

test.each([
	[
		'a fenced end marker',
		(end: string) => ['~~~markdown', end, '~~~'].join('\n'),
	],
	[
		'an unrelated ownership marker',
		(end: string) =>
			['<!-- opencode-swarm:context:skills:end -->', end].join('\n'),
	],
] as const)('an orphan start does not pair across %s', (_label, interrupt) => {
	const generated = refreshGeneratedContextSection('', 'activity', noActivity);
	const lines = generated.trimEnd().split('\n');
	const [start] = lines;
	const end = lines.at(-1)!;
	const original = [
		start,
		activityHeader,
		'User text under the unfinished marker',
		interrupt(end),
		'Keep this note',
		'',
	].join('\n');

	const result = refreshGeneratedContextSection(
		original,
		'activity',
		noActivity,
	);
	expect(result).toBe(original + generated);
	expect(refreshGeneratedContextSection(result, 'activity', noActivity)).toBe(
		result,
	);
});

test('ambiguous name-only lists and trailing user whitespace remain exact', () => {
	for (const content of [
		'User prose.\n\n  \n',
		`${skillsHeading}\n  - old-skill\n\n  \n`,
	]) {
		expect(refreshGeneratedContextSection(content, 'skills', freshSkills)).toBe(
			content + refreshGeneratedContextSection('', 'skills', freshSkills),
		);
	}
});

test('an unfinished user fence does not absorb newly generated content', () => {
	const prefix = '# User text\n\n';
	const fence = `~~~markdown\n${skillsHeading}\n${previouslyRendered}\n`;
	const updated = refreshGeneratedContextSection(
		prefix + fence,
		'skills',
		freshSkills,
	);
	expect(updated).toBe(
		prefix + refreshGeneratedContextSection('', 'skills', freshSkills) + fence,
	);
	expect(refreshGeneratedContextSection(updated, 'skills', freshSkills)).toBe(
		updated,
	);
});

test.each([
	[
		'activity',
		'skills',
		'## Agent Activity\n\nNo tool activity recorded yet.',
		noActivity,
	],
	[
		'skills',
		'activity',
		`${skillsHeading}\n${previouslyRendered}`,
		freshSkills,
	],
] as const)('%s leaves legacy-looking bytes after an orphan %s start marker untouched', (section, otherSection, legacy, body) => {
	const original =
		`<!-- opencode-swarm:context:${otherSection}:start -->\n` +
		`${legacy}\nUser text below the marker.\n`;
	const generated = refreshGeneratedContextSection('', section, body);
	const updated = refreshGeneratedContextSection(original, section, body);
	expect(updated).toBe(original + generated);
	expect(refreshGeneratedContextSection(updated, section, body)).toBe(updated);
});

test('activity reader extracts only the owned body on LF and CRLF', () => {
	const body = '| Tool | Count |\n| shell | 2 |';
	const generated = refreshGeneratedContextSection('', 'activity', body);
	const userText = [
		'~~~markdown',
		activityHeader,
		'Fenced lookalike',
		'~~~',
		'',
		'',
	].join('\n');
	for (const ending of ['\n', '\r\n']) {
		const content = (userText + generated + 'A user note.').replace(
			/\n/g,
			ending,
		);
		expect(readContextActivity(content)).toBe(body);
	}
	expect(
		readContextActivity(
			refreshGeneratedContextSection('', 'activity', noActivity) +
				'A user note after the empty section.',
		),
	).toBeNull();
});

test.each([
	['- ```js', '  ', '```', '\n'],
	['10. ```', '    ', '```', '\r\n'],
	['  - ~~~', '    ', '~~~', '\n'],
	['-\t```', '    ', '```', '\r\n'],
] as const)('migrates after list-item fence %s without changing the code block', (opener, indent, closer, eol) => {
	const code = [
		opener,
		`${indent}${skillsHeading}`,
		`${indent}${previouslyRendered}`,
		`${indent}${closer}`,
		'',
	].join(eol);
	const original = [
		code,
		skillsHeading,
		previouslyRendered,
		'Notes below.',
	].join(eol);
	const generated = refreshGeneratedContextSection(
		'',
		'skills',
		freshSkills,
	).replaceAll('\n', eol);
	const updated = refreshGeneratedContextSection(
		original,
		'skills',
		freshSkills,
	);
	expect(updated).toBe(code + eol + generated + 'Notes below.');
	expect(refreshGeneratedContextSection(updated, 'skills', freshSkills)).toBe(
		updated,
	);
});

test('dedent ends an unclosed list-item fence before the real activity section', () => {
	const prefix = '- ```md\n  ## Agent Activity\n  Quoted example.\n';
	const original = `${prefix}${activityHeader}\n${noActivity}\nTail.\n`;
	const body = '| new |';
	expect(refreshGeneratedContextSection(original, 'activity', body)).toBe(
		prefix + refreshGeneratedContextSection('', 'activity', body) + 'Tail.\n',
	);
});

test('migrates recognizable skills after a blank and keeps colon names inside the old span', () => {
	const legacy = [
		`${skillsHeading} \t`,
		'',
		previouslyRendered,
		'  - file:tools/SKILL.md - Domain: tool: Tool help.',
		'  - file:stale/SKILL.md - stale: Stale row.',
		'User note.',
	].join('\n');
	const generated = refreshGeneratedContextSection('', 'skills', freshSkills);
	expect(refreshGeneratedContextSection(legacy, 'skills', freshSkills)).toBe(
		generated + 'User note.',
	);
});

test('legacy activity stops before a marked skills section and suppresses the empty sentinel', () => {
	const suffix = refreshGeneratedContextSection('', 'skills', freshSkills);
	const body = [
		'| Tool | Calls | Success | Failed | Avg Duration |',
		'|------|-------|---------|--------|--------------|',
		'| shell | 1 | 1 | 0 | 2ms |',
	].join('\n');
	for (const eol of ['\n', '\r\n']) {
		const use = (text: string) => text.replaceAll('\n', eol);
		expect(
			readContextActivity(use(`${activityHeader}\n\n${noActivity}\n${suffix}`)),
		).toBeNull();
		expect(
			readContextActivity(
				use(`${activityHeader}\n\n${body}\nUser note.\n${suffix}`),
			),
		).toBe(body);
	}
});

test('user prose before a marked heading survives and refresh remains idempotent', () => {
	const marked = refreshGeneratedContextSection(
		'',
		'skills',
		previouslyRendered,
	);
	const modified = marked
		.replace(skillsHeading, 'User note with two  spaces.\n' + skillsHeading)
		.replace('skills:end -->', 'skills:end --> \t');
	const result = refreshGeneratedContextSection(
		modified,
		'skills',
		freshSkills,
	);
	expect(result).toContain('User note with two  spaces.\n');
	expect(result).not.toContain(previouslyRendered);
	expect(
		result.match(/<!-- opencode-swarm:context:skills:start -->/g),
	).toHaveLength(1);
	expect(refreshGeneratedContextSection(result, 'skills', freshSkills)).toBe(
		result,
	);
});

test('another heading closes an unfinished span and a missing line break gets a separator', () => {
	const generated = refreshGeneratedContextSection('', 'skills', freshSkills);
	const orphan =
		'<!-- opencode-swarm:context:skills:start -->\n## Other Notes\nUser text.\n<!-- opencode-swarm:context:skills:end -->';
	expect(refreshGeneratedContextSection(orphan, 'skills', freshSkills)).toBe(
		orphan + '\n\n' + generated,
	);
});

test('only an adequate closing fence without info exposes the next legacy section', () => {
	const prefix =
		'   ````md\n```\n````info\n## Agent Activity\nNo tool activity recorded yet.\n   `````\n';
	const original = `${prefix}${activityHeader}\n${noActivity}\nTail.`;
	expect(refreshGeneratedContextSection(original, 'activity', noActivity)).toBe(
		prefix +
			refreshGeneratedContextSection('', 'activity', noActivity) +
			'Tail.',
	);
});

test('normalizes generated body line endings to the span but leaves adjacent bytes exact', () => {
	const original = `${skillsHeading}\r\n${previouslyRendered}\nA user note.\n`;
	const result = refreshGeneratedContextSection(
		original,
		'skills',
		`${freshSkills}\n  new row`,
	);
	expect(result).toContain(`${freshSkills}\r\n  new row\r\n`);
	expect(result.endsWith('\nA user note.\n')).toBe(true);
});

test('dedented fence starts a new block after an unfinished list fence', () => {
	const before = [
		'- ```js',
		'  list example',
		'~~~markdown',
		activityHeader,
		noActivity,
		'~~~',
		'',
	].join('\n');
	const original = `${before}${activityHeader}\n${noActivity}\nTail.`;
	expect(refreshGeneratedContextSection(original, 'activity', noActivity)).toBe(
		before +
			refreshGeneratedContextSection('', 'activity', noActivity) +
			'Tail.',
	);
});

test('dedent places fresh content after an unfinished nested list fence', () => {
	const original = '- Parent\n  - ```text\n    Child example\n';
	const generated = refreshGeneratedContextSection('', 'skills', freshSkills);
	const updated = refreshGeneratedContextSection(
		original,
		'skills',
		freshSkills,
	);
	expect(updated).toBe(original + generated);
	expect(refreshGeneratedContextSection(updated, 'skills', freshSkills)).toBe(
		updated,
	);
});

test('an intervening heading prevents pairing across user content', () => {
	const original = [
		'<!-- opencode-swarm:context:skills:start -->',
		skillsHeading,
		previouslyRendered,
		'## User notes',
		'Keep the separate section.',
		'<!-- opencode-swarm:context:skills:end -->',
		'',
	].join('\n');
	expect(refreshGeneratedContextSection(original, 'skills', freshSkills)).toBe(
		original + refreshGeneratedContextSection('', 'skills', freshSkills),
	);
});

test('legacy matcher leaves malformed file rows and their separators intact', () => {
	const ambiguous = '  - file:' + 'path - '.repeat(512) + 'without metadata';
	const original = `${skillsHeading}\n${ambiguous}\n`;
	expect(refreshGeneratedContextSection(original, 'skills', freshSkills)).toBe(
		original + refreshGeneratedContextSection('', 'skills', freshSkills),
	);
});

test('preserves the historical LF fallback without admitting ambiguous CRLF text', () => {
	const freeform = '## Agent Activity\nA historical free-form entry.\n';
	const suffix = refreshGeneratedContextSection('', 'skills', freshSkills);
	expect(readContextActivity(freeform + suffix)).toBe(
		'A historical free-form entry.',
	);
	expect(readContextActivity(freeform.replaceAll('\n', '\r\n'))).toBeNull();
});
