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
	bodyStart?: number;
};

const markerPrefix = '<!-- opencode-swarm:context:';
const activityEmpty = 'No tool activity recorded yet.';
const tableHeader = '| Tool | Calls | Success | Failed | Avg Duration |';
const tableSeparator = '|------|-------|---------|--------|--------------|';
const activityRow = /^\| .+ \| \d+ \| \d+ \| \d+ \| \d+ms \|$/;
const skillFileRow = /^ {2}- file:.+ - [^:]+: .+$/;
const skillStatsRow =
	/^ {2}[^:]+: .+ \(used: \d+, compliance: \d+%\)(?: → .+)?$/;
const skillCoverage =
	/^ {2}NOTE: skill-usage history has been compacted(?: \([^)]*\))?;(?: at least the most recent \d+ use\(s\) of each surviving skill are retained, so)? the usage counts and compliance rates above are a lower bound, not the full history\.$/;

function marker(section: Section, edge: 'start' | 'end'): string {
	return `${markerPrefix}${section}:${edge} -->`;
}

function scanLines(content: string): {
	lines: Line[];
	openFenceStart: number | undefined;
} {
	const lines: Line[] = [];
	let fence: { token: string; start: number } | undefined;

	for (let start = 0; start < content.length; ) {
		const lf = content.indexOf('\n', start);
		const ending: LineEnding | undefined =
			lf < 0 ? undefined : content[lf - 1] === '\r' ? '\r\n' : '\n';
		const next = lf < 0 ? content.length : lf + 1;
		const end = next - (ending?.length ?? 0);
		const text = content.slice(start, end);
		const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
		const token = delimiter?.[1];
		const info = delimiter?.[2] ?? '';
		let fenced = fence !== undefined;
		if (fence) {
			if (
				token &&
				token[0] === fence.token[0] &&
				token.length >= fence.token.length &&
				info.trim() === ''
			) {
				fence = undefined;
			}
		} else if (token && (token[0] !== '`' || !info.includes('`'))) {
			fence = { token, start };
			fenced = true;
		}
		lines.push({ text, start, end, ending, fenced });
		start = next;
	}

	return { lines, openFenceStart: fence?.start };
}

function legacyEnd(
	lines: Line[],
	index: number,
	section: Section,
): Line | undefined {
	let cursor = index + 1;
	if (section === 'activity') {
		if (lines[cursor]?.text === '') cursor++;
		if (lines[cursor]?.text === activityEmpty) return lines[cursor];
		if (
			lines[cursor]?.text !== tableHeader ||
			lines[cursor + 1]?.text !== tableSeparator
		) {
			return undefined;
		}
		cursor += 2;
		while (activityRow.test(lines[cursor]?.text ?? '')) cursor++;
		return lines[cursor - 1];
	}

	while (
		skillFileRow.test(lines[cursor]?.text ?? '') ||
		skillStatsRow.test(lines[cursor]?.text ?? '')
	) {
		cursor++;
	}
	if (skillCoverage.test(lines[cursor]?.text ?? '')) cursor++;
	return cursor > index + 1 ? lines[cursor - 1] : undefined;
}

function findSpan(lines: Line[], section: Section): Span | undefined {
	const startMarker = marker(section, 'start');
	const endMarker = marker(section, 'end');
	const heading = headings[section];
	let legacy: Span | undefined;

	for (const [index, line] of lines.entries()) {
		if (line.fenced) continue;
		if (line.text === startMarker && lines[index + 1]?.text === heading) {
			for (let cursor = index + 2; cursor < lines.length; cursor++) {
				const end = lines[cursor]!;
				if (end.fenced) break;
				if (end.text === endMarker) {
					return { start: line, end, bodyStart: lines[index + 2]!.start };
				}
				if (
					end.text.startsWith(markerPrefix) ||
					/^ {0,3}#{1,6}(?:[ \t]|$)/.test(end.text)
				) {
					break;
				}
			}
		}
		if (!legacy && line.text === heading) {
			const previous = lines[index - 1]?.text;
			if (
				previous?.startsWith(markerPrefix) &&
				previous !== marker('activity', 'end') &&
				previous !== marker('skills', 'end')
			) {
				continue;
			}
			const end = legacyEnd(lines, index, section);
			if (end) legacy = { start: line, end };
		}
	}

	return legacy;
}

export function refreshGeneratedContextSection(
	content: string,
	section: Section,
	body: string,
): string {
	const { lines, openFenceStart } = scanLines(content);
	const span = findSpan(lines, section);
	const ending = span?.start.ending ?? lines[0]?.ending ?? '\n';
	const generated = [
		marker(section, 'start'),
		headings[section],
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
	const span = findSpan(scanLines(content).lines, 'activity');
	const body =
		span?.bodyStart === undefined
			? content.match(/## Agent Activity\n([\s\S]*?)(?=\n## |$)/)?.[1]
			: content.slice(span.bodyStart, span.end.start);
	const activity = body?.trim();
	return activity && activity !== activityEmpty
		? activity.replace(/\r\n/g, '\n')
		: null;
}
