/**
 * Shared helpers for skill-text pin tests: read a repository file with a
 * clear failure when it is missing, and slice one Markdown section by its
 * exact heading line. Heading-like lines inside fenced code blocks (``` or
 * ~~~) never end a section.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

export function readRepoFile(rel: string): string {
	const path = join(REPO_ROOT, rel);
	if (!existsSync(path)) {
		throw new Error(`skill-text: file not found: ${rel} (resolved ${path})`);
	}
	return readFileSync(path, 'utf8');
}

/** Raw section text, from the heading line up to the next heading of the same or higher level outside a fence. */
export function section(text: string, heading: string): string {
	const lines = text.split(/\r?\n/);
	const start = lines.indexOf(heading);
	if (start === -1) throw new Error(`heading not found: ${heading}`);
	const level = heading.match(/^#+/)?.[0].length ?? 0;
	let fence: string | null = null;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		const m = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
		if (m) {
			const [, marker, rest] = m;
			if (fence === null) {
				// A backtick opener's info string may not contain a backtick.
				if (!(marker[0] === '`' && rest.includes('`'))) {
					fence = marker;
					continue;
				}
			} else if (
				marker[0] === fence[0] &&
				marker.length >= fence.length &&
				rest.trim() === ''
			) {
				fence = null;
				continue;
			}
		}
		if (fence !== null) continue;
		const match = lines[i].match(/^(#+) /);
		if (match && match[1].length <= level) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join('\n');
}

/** Section text with all whitespace runs collapsed to one space, so pins survive line wrapping. */
export function sectionFlat(text: string, heading: string): string {
	return section(text, heading).replace(/\s+/g, ' ');
}
