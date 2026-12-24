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
