const headings = {
	activity: '## Agent Activity',
	skills: '## Available Skills',
} as const;

type Section = keyof typeof headings;
type LineEnding = '\n' | '\r\n';
type Line = {
	text: string;
	start: number;
	end: number;
	ending: LineEnding | undefined;
	fenced: boolean;
};

type Span = {
	start: Line;
	end: Line;
	bodyStart: number;
	bodyEnd: number;
	headingGap: string;
};

type Fence = {
	token: string;
	start: number;
	listIndent: number | undefined;
};

const markerPrefix = '<!-- opencode-swarm:context:';
const activityEmpty = 'No tool activity recorded yet.';
const tableHeader = '| Tool | Calls | Success | Failed | Avg Duration |';
const tableSeparator = '|------|-------|---------|--------|--------------|';
const activityRow = /^\| .+ \| \d+ \| \d+ \| \d+ \| \d+ms \|$/;
const skillFilePrefix = '  - file:';
const skillStatsSuffix = / \(used: \d+, compliance: \d+%\)(?: → [^\r\n]+)?$/;
const skillCoverage =
	/^ {2}NOTE: skill-usage history has been compacted(?: \([^)]*\))?;(?: at least the most recent \d+ use\(s\) of each surviving skill are retained, so)? the usage counts and compliance rates above are a lower bound, not the full history\.$/;

function marker(section: Section, edge: 'start' | 'end'): string {
	return `${markerPrefix}${section}:${edge} -->`;
}

function normalizedLine(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
	return text.slice(0, end);
}

function isMarkerLike(text: string): boolean {
	return normalizedLine(text).startsWith(markerPrefix);
}

export function isGeneratedContextMarker(line: string): boolean {
	const normalized = normalizedLine(line);
	return (
		normalized === marker('activity', 'start') ||
		normalized === marker('activity', 'end') ||
		normalized === marker('skills', 'start') ||
		normalized === marker('skills', 'end')
	);
}

function indentWidth(text: string): number {
	let width = 0;
	for (const character of text) {
		if (character === ' ') width++;
		else if (character === '\t') width += 4 - (width % 4);
		else break;
	}
	return width;
}

function skipIndentColumns(text: string, target: number): number | undefined {
	let width = 0;
	let offset = 0;
	while (width < target && offset < text.length) {
		const character = text[offset];
		if (character === ' ') width++;
		else if (character === '\t') width += 4 - (width % 4);
		else return undefined;
		offset++;
	}
	return width >= target ? offset : undefined;
}

function listFencePrefix(
	text: string,
): { offset: number; indent: number } | undefined {
	const leading = /^ {0,3}/.exec(text)?.[0] ?? '';
	let offset = leading.length;
	let indent = leading.length;

	while (true) {
		const item = /^(?:[-+*]|\d{1,9}[.)])/.exec(text.slice(offset));
		if (!item) return undefined;
		offset += item[0].length;
		indent += item[0].length;

		const whitespaceStart = offset;
		while (text[offset] === ' ' || text[offset] === '\t') {
			if (text[offset] === ' ') indent++;
			else indent += 4 - (indent % 4);
			offset++;
		}
		if (offset === whitespaceStart) return undefined;

		if (/^(?:[-+*]|\d{1,9}[.)])/.test(text.slice(offset))) continue;
		const delimiter = /^(`{3,}|~{3,})(.*)$/.exec(text.slice(offset));
		if (!delimiter) return undefined;
		if (delimiter[1]![0] === '`' && delimiter[2]!.includes('`')) {
			return undefined;
		}
		return { offset, indent };
	}
}

function scanLines(content: string): {
	lines: Line[];
	openFenceStart: number | undefined;
} {
	const lines: Line[] = [];
	let fence: Fence | undefined;

	for (let start = 0; start < content.length; ) {
		const lf = content.indexOf('\n', start);
		const ending: LineEnding | undefined =
			lf < 0 ? undefined : content[lf - 1] === '\r' ? '\r\n' : '\n';
		const next = lf < 0 ? content.length : lf + 1;
		const end = next - (ending?.length ?? 0);
		const text = content.slice(start, end);
		let fenced = fence !== undefined;

		if (fence) {
			if (fence.listIndent !== undefined && text.trim() !== '') {
				if (indentWidth(text) < fence.listIndent) {
					fence = undefined;
					fenced = false;
				}
			}

			if (fence) {
				const offset =
					fence.listIndent === undefined
						? 0
						: (skipIndentColumns(text, fence.listIndent) ?? text.length);
				const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text.slice(offset));
				const token = delimiter?.[1];
				const info = delimiter?.[2] ?? '';
				if (
					token &&
					token[0] === fence.token[0] &&
					token.length >= fence.token.length &&
					info.trim() === ''
				) {
					fence = undefined;
				}
			}
		}

		if (!fence && !fenced) {
			const list = listFencePrefix(text);
			const listDelimiter = list
				? /^(`{3,}|~{3,})(.*)$/.exec(text.slice(list.offset))
				: undefined;
			const delimiter = listDelimiter ?? /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
			const token = delimiter?.[1];
			const info = delimiter?.[2] ?? '';
			if (token && (token[0] !== '`' || !info.includes('`'))) {
				fence = {
					token,
					start,
					listIndent: listDelimiter ? list!.indent : undefined,
				};
				fenced = true;
			}
		}

		lines.push({ text, start, end, ending, fenced });
		start = next;
	}

	return {
		lines,
		openFenceStart: fence?.listIndent === undefined ? fence?.start : undefined,
	};
}

function isHeadingBoundary(text: string): boolean {
	return /^ {0,3}#{1,6}(?:[ \t]|$)/.test(normalizedLine(text));
}

function isSkillFileRow(text: string): boolean {
	if (!text.startsWith(skillFilePrefix)) return false;
	const nameBoundary = text.lastIndexOf(': ');
	if (
		nameBoundary <= skillFilePrefix.length + 2 ||
		nameBoundary + 2 >= text.length
	) {
		return false;
	}
	const fileNameBoundary = text.lastIndexOf(' - ', nameBoundary);
	return (
		fileNameBoundary > skillFilePrefix.length &&
		fileNameBoundary + 3 < nameBoundary &&
		text.slice(nameBoundary + 2).trim().length > 0
	);
}

function isSkillStatsRow(text: string): boolean {
	if (!text.startsWith('  ')) return false;
	const suffix = skillStatsSuffix.exec(text);
	if (!suffix || suffix.index === undefined) return false;
	const nameBoundary = text.lastIndexOf(': ', suffix.index);
	return (
		nameBoundary > 2 &&
		text.slice(nameBoundary + 2, suffix.index).trim().length > 0
	);
}

function isSkillRow(text: string): boolean {
	return isSkillFileRow(text) || isSkillStatsRow(text);
}

function legacyEnd(
	lines: Line[],
	index: number,
	section: Section,
): Line | undefined {
	let cursor = index + 1;
	if (section === 'activity') {
		if (lines[cursor]?.text === '') cursor++;
		if (normalizedLine(lines[cursor]?.text ?? '') === activityEmpty) {
			return lines[cursor];
		}
		if (
			normalizedLine(lines[cursor]?.text ?? '') !== tableHeader ||
			normalizedLine(lines[cursor + 1]?.text ?? '') !== tableSeparator
		) {
			return undefined;
		}
		cursor += 2;
		while (activityRow.test(lines[cursor]?.text ?? '')) cursor++;
		return lines[cursor - 1];
	}

	if (lines[cursor]?.text === '' && isSkillRow(lines[cursor + 1]?.text ?? '')) {
		cursor++;
	}
	while (isSkillRow(lines[cursor]?.text ?? '')) cursor++;
	if (skillCoverage.test(lines[cursor]?.text ?? '')) cursor++;
	return cursor > index + 1 ? lines[cursor - 1] : undefined;
}

function findMarkedSpan(
	content: string,
	lines: Line[],
	index: number,
	section: Section,
): Span | undefined {
	const start = lines[index]!;
	const startMarker = marker(section, 'start');
	const endMarker = marker(section, 'end');
	if (normalizedLine(start.text) !== startMarker || start.fenced)
		return undefined;

	let headingIndex: number | undefined;
	for (let cursor = index + 1; cursor < lines.length; cursor++) {
		const line = lines[cursor]!;
		const text = normalizedLine(line.text);
		if (line.fenced) break;
		if (text === headings[section]) {
			headingIndex = cursor;
			break;
		}
		if (isMarkerLike(text) || isHeadingBoundary(text)) break;
	}
	if (headingIndex === undefined) return undefined;

	for (let cursor = headingIndex + 1; cursor < lines.length; cursor++) {
		const line = lines[cursor]!;
		const text = normalizedLine(line.text);
		if (line.fenced) break;
		if (text === endMarker) {
			const heading = lines[headingIndex]!;
			const headingGap = content.slice(lines[index + 1]!.start, heading.start);
			return {
				start,
				end: line,
				bodyStart: lines[headingIndex + 1]?.start ?? line.start,
				bodyEnd: line.start,
				headingGap,
			};
		}
		if (isMarkerLike(text) || isHeadingBoundary(text)) break;
	}
	return undefined;
}

function hasPendingStartMarker(lines: Line[], index: number): boolean {
	for (let cursor = index - 1; cursor >= 0; cursor--) {
		const line = lines[cursor]!;
		if (line.fenced || isHeadingBoundary(line.text)) return false;
		const text = normalizedLine(line.text);
		if (!isMarkerLike(text)) continue;
		return (
			text !== marker('activity', 'end') && text !== marker('skills', 'end')
		);
	}
	return false;
}

function findSpan(
	content: string,
	lines: Line[],
	section: Section,
): Span | undefined {
	for (const [index, line] of lines.entries()) {
		if (line.fenced) continue;
		const span = findMarkedSpan(content, lines, index, section);
		if (span) return span;
	}

	for (const [index, line] of lines.entries()) {
		if (line.fenced || normalizedLine(line.text) !== headings[section]) {
			continue;
		}
		if (hasPendingStartMarker(lines, index)) continue;
		const end = legacyEnd(lines, index, section);
		if (!end) continue;
		return {
			start: line,
			end,
			bodyStart: lines[index + 1]?.start ?? end.start,
			bodyEnd: end.end,
			headingGap: '',
		};
	}

	return undefined;
}

export function refreshGeneratedContextSection(
	content: string,
	section: Section,
	body: string,
): string {
	const { lines, openFenceStart } = scanLines(content);
	const span = findSpan(content, lines, section);
	const ending = span?.start.ending ?? lines[0]?.ending ?? '\n';
	const heading = span?.headingGap
		? `${span.headingGap}${headings[section]}`
		: headings[section];
	const generated = [
		marker(section, 'start'),
		heading,
		...(section === 'activity' ? [''] : []),
		body.replace(/\r?\n/g, ending),
		marker(section, 'end'),
	].join(ending);

	if (span) {
		return (
			content.slice(0, span.start.start) +
			generated +
			content.slice(span.end.end)
		);
	}

	// Insert before an unfinished fence so the next refresh can see this span.
	const insertion = openFenceStart ?? content.length;
	const before = content.slice(0, insertion);
	const separator = before && !before.endsWith('\n') ? ending + ending : '';
	return before + separator + generated + ending + content.slice(insertion);
}

export function readContextActivity(content: string): string | null {
	const lines = scanLines(content).lines;
	const span = findSpan(content, lines, 'activity');
	const body = span
		? content.slice(span.bodyStart, span.bodyEnd)
		: content.match(
				/## Agent Activity\n([\s\S]*?)(?=\n## |\n<!-- opencode-swarm:context:|$)/,
			)?.[1];
	const activity = body?.trim();
	return activity && activity !== activityEmpty
		? activity.replace(/\r\n/g, '\n')
		: null;
}
