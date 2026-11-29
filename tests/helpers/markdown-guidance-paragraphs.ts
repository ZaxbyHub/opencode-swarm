/**
 * The Markdown machinery behind the guidance text pin.
 *
 * The pin must find the ONE paragraph that carries a guidance statement, and
 * that paragraph must be prose a reader actually sees. This module owns that
 * machinery:
 *
 *  - the SPLITTER: a paragraph is a run of consecutive prose lines, broken at a
 *    blank line, a heading, a list item or a code fence. A heading is its own
 *    paragraph, and a list item is its own paragraph, so consecutive bullets are
 *    never merged. Reading a whole paragraph (not just the line the marker sits
 *    on) is what makes the pin tolerant of an ordinary rewrap while still
 *    refusing a paragraph that has been split in two;
 *  - the CONTEXT TRACKING: CommonMark accepts both backtick and tilde code
 *    fences, and an HTML comment may open on one line and close paragraphs
 *    later - so the fence and comment state is tracked ACROSS lines, and the
 *    delimiters on a line are processed IN ORDER (a line can close one comment
 *    and open another);
 *  - the OPERATIVE-PROSE test: a heading is a title, a block quotation is
 *    quoted material, and a paragraph inside a comment or a code fence is
 *    invisible to a reader. A LIST ITEM is operative, because `AGENTS.md`
 *    states this rule as a bullet.
 *
 * Every CUSTOM assertion message here starts with `swarm-guidance-pin:`. bun
 * prints a custom message INSTEAD of its default `expect(received).toBe(...)`
 * form, so the mutation battery's kill criterion needs a stable way to
 * recognise a pin assertion failure whichever matcher rejected it.
 */

import { expect } from 'bun:test';

/** Collapse all whitespace runs so a rewrap does not break the pin. */
function normalize(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/** A Markdown heading — `#` through `######`. */
function isHeading(paragraph: string): boolean {
	return /^#{1,6}\s/.test(paragraph.trim());
}

/**
 * The width of a line's leading indentation, in columns: a tab counts as four.
 */
function leadingWidth(line: string): number {
	let width = 0;
	for (const ch of line) {
		if (ch === ' ') width += 1;
		else if (ch === '\t') width += 4;
		else break;
	}
	return width;
}

/**
 * The fence run a line opens, as `[character, length]`, or `null` when the
 * line is not a fence opener. CommonMark accepts three or more backticks or
 * three or more tildes.
 */
function opensFence(line: string): [string, number] | null {
	const m = /^(`{3,}|~{3,})/.exec(line);
	if (!m) return null;
	return [m[1][0] as string, m[1].length];
}

/**
 * The HTML CONTAINER elements whose attributes can hide their contents, and
 * the elements that cannot hold any. Only KNOWN names are tracked, so the
 * angle-bracketed words the guidance files use inside code spans - `<file>`,
 * `<directory>` - are not mistaken for tags.
 */
const HTML_CONTAINER_TAGS = new Set([
	'a',
	'article',
	'aside',
	'blockquote',
	'details',
	'dialog',
	'div',
	'fieldset',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'li',
	'main',
	'nav',
	'ol',
	'p',
	'section',
	'span',
	'summary',
	'table',
	'tbody',
	'td',
	'tfoot',
	'th',
	'thead',
	'tr',
	'ul',
]);
const HTML_VOID_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
]);
/** An HTML tag in a line: the closing slash, the name, and the attributes. */
const HTML_TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;

/**
 * The RAW HTML BLOCK elements CommonMark recognises, with the pattern that
 * closes each one. Their content is not rendered as Markdown, so guidance
 * inside one is not guidance.
 */
const RAW_HTML_BLOCKS: [RegExp, RegExp][] = [
	[/^<script[\s>]/i, /<\/script\s*>/i],
	[/^<pre[\s>]/i, /<\/pre\s*>/i],
	[/^<style[\s>]/i, /<\/style\s*>/i],
	[/^<textarea[\s>]/i, /<\/textarea\s*>/i],
];

/**
 * Tracks the HTML containers that are OPEN and HIDE their contents.
 *
 * A `<div hidden>` renders its contents invisible to a reader while CommonMark
 * still renders the Markdown inside it as a prose paragraph - so guidance
 * inside one would otherwise satisfy the pin while being invisible.
 */
class HiddenHtml {
	private readonly stack: { name: string; hides: boolean }[] = [];

	/**
	 * Fold a line into the state and report whether the line is inside a
	 * hiding container. Inline code spans are stripped first, so a `<file>`
	 * mentioned in prose is not mistaken for a tag.
	 *
	 * EVERY known container open is tracked, not only the hiding ones: a close
	 * must match its own open, or an ordinary `</div>` would end an enclosing
	 * `<div hidden>` and the guidance after it would be treated as visible
	 * while it is still inside the hidden container.
	 */
	scan(line: string): boolean {
		const bare = line.replace(/`[^`]*`/g, '');
		HTML_TAG.lastIndex = 0;
		let m: RegExpExecArray | null = HTML_TAG.exec(bare);
		while (m !== null) {
			const [, slash, rawName, attrs] = m;
			const name = (rawName as string).toLowerCase();
			if (HTML_CONTAINER_TAGS.has(name)) {
				if (slash === '/') {
					// Close the topmost open with this name, and anything
					// nested inside it.
					for (let i = this.stack.length - 1; i >= 0; i--) {
						if (this.stack[i]?.name === name) {
							this.stack.length = i;
							break;
						}
					}
				} else if (
					!HTML_VOID_TAGS.has(name) &&
					!attrs.trimEnd().endsWith('/')
				) {
					this.stack.push({
						name,
						hides:
							/(^|\s)hidden(\s|=|$)/i.test(attrs) ||
							/display\s*:\s*none/i.test(attrs),
					});
				}
			}
			m = HTML_TAG.exec(bare);
		}
		return this.stack.some((entry) => entry.hides);
	}
}

/**
 * Whether a line CLOSES an open fence: a run of the SAME character, at least
 * as long as the run that opened it, followed by NOTHING but spaces or tabs.
 *
 * The trailing rule matters: CommonMark's closing fence may carry only
 * whitespace after it, so a line reading "``` not a closing fence" does NOT
 * close the block - and treating it as a closer would expose whatever the
 * fence was hiding.
 */
function closesFence(line: string, char: string, length: number): boolean {
	const m = new RegExp(
		`^(${char === '`' ? '`' : '~'}{${length},})[ \\t]*$`,
	).exec(line);
	return m !== null;
}

/**
 * The paragraph must be OPERATIVE guidance: prose a reader sees as guidance.
 *
 * The KIND is the splitter's judgement, because two of the three cases are not
 * decidable from the paragraph's own text:
 *
 *  - a SETEXT heading (`text` underlined with `=` or `-`) is a heading because
 *    of the underline, and CommonMark allows that underline to be ONE
 *    character long;
 *  - a BLOCK QUOTATION is quoted material, and it may INTERRUPT a preceding
 *    paragraph — so the quotation's own paragraph starts with `>` even when it
 *    follows ordinary prose;
 *  - a paragraph inside an HTML COMMENT is invisible to a reader entirely: the
 *    guidance could be commented out and every assertion would still pass.
 *    That case is not decidable from the paragraph alone either — a comment may
 *    open on one line and close two paragraphs later — so the splitter tracks
 *    the comment state and marks the paragraphs inside it.
 *
 * A LIST ITEM is operative — `AGENTS.md` states this rule as a bullet — so it
 * is deliberately allowed, and the splitter classifies a list item as prose.
 */
function isOperativeGuidance(paragraph: Paragraph): boolean {
	if (paragraph.kind !== 'prose') return false;
	// An HTML comment opened or closed inside this paragraph.
	if (paragraph.text.includes('<!--') || paragraph.text.includes('-->')) {
		return false;
	}
	return true;
}

/**
 * One paragraph of the Markdown, its KIND, and whether it is hidden from a
 * reader.
 *
 * The KIND is decided by the SPLITTER, not guessed from the paragraph's text:
 * a setext heading is only a heading because of the underline that follows it,
 * and a block quotation is only a quotation because of the `>` that starts it.
 */
type Paragraph = {
	text: string;
	kind: 'prose' | 'heading' | 'quotation';
	/** True when any part of this paragraph is inside an HTML comment. */
	hidden: boolean;
};

/**
 * Split Markdown into paragraphs: runs of consecutive prose lines, broken at a
 * blank line, a heading, a list item, or a code fence. A list item starts its
 * own paragraph, so consecutive bullets are never merged.
 *
 * The HTML-comment state is tracked ACROSS paragraph boundaries: a comment may
 * open on one line, span a blank line, and close several paragraphs later, and
 * every paragraph inside it is hidden from a reader.
 */
function paragraphs(text: string): Paragraph[] {
	const out: Paragraph[] = [];
	let current: string[] = [];
	let currentHidden = false;
	let currentKind: Paragraph['kind'] = 'prose';
	let inFence = false;
	let fenceChar = '`';
	let fenceLen = 3;
	let inComment = false;
	let inIndentedCode = false;
	let inRawHtml = false;
	let rawHtmlClose: RegExp = /$/;
	const hiddenHtml = new HiddenHtml();

	const flush = (): void => {
		if (current.length > 0) {
			out.push({
				text: current.join(' '),
				kind: currentKind,
				hidden: currentHidden,
			});
			current = [];
			currentHidden = false;
			currentKind = 'prose';
		}
	};

	for (const raw of text.split(/\r?\n/)) {
		const trimmed = raw.trim();
		const indent = leadingWidth(raw);
		// CommonMark accepts THREE-BACKTICK and TILDE fences, and a fence is
		// closed by a run of the SAME character at least as long as the one
		// that opened it. Only the backtick form was recognised, so a guidance
		// paragraph wrapped in a `~~~` fence read as prose while rendering as
		// example code.
		if (inFence) {
			if (closesFence(trimmed, fenceChar, fenceLen)) inFence = false;
			continue;
		}
		const opened = opensFence(trimmed);
		if (opened) {
			flush();
			inFence = true;
			fenceChar = opened[0];
			fenceLen = opened[1];
			continue;
		}
		// A RAW HTML BLOCK: `<script>`, `<pre>`, `<style>` or `<textarea>` and
		// everything up to its closing tag. Its content is NOT rendered as
		// Markdown, so guidance inside one is not guidance — but the helper
		// tracked HTML COMMENTS only, so a `<script>` block left its contents
		// looking like ordinary prose. The block's lines are skipped, exactly
		// as a fenced block's are, so guidance inside one is simply not found.
		if (inRawHtml) {
			if (rawHtmlClose.test(trimmed)) inRawHtml = false;
			continue;
		}
		const rawHtmlOpen = RAW_HTML_BLOCKS.find(([open]) => open.test(trimmed));
		if (rawHtmlOpen) {
			flush();
			inRawHtml = true;
			rawHtmlClose = rawHtmlOpen[1];
			continue;
		}
		// An INDENTED code block: four spaces of indentation, relative to the
		// container. The indentation was discarded, so a guidance paragraph
		// indented under a blank line rendered as CODE while arriving here as
		// ordinary prose. CommonMark's rule that an indented code block cannot
		// INTERRUPT a paragraph is honoured: an indented line that continues an
		// open paragraph is a lazy continuation, not code.
		if (inIndentedCode) {
			if (trimmed.length === 0) continue;
			if (indent >= 4) continue;
			inIndentedCode = false;
		} else if (indent >= 4 && current.length === 0 && trimmed.length > 0) {
			flush();
			inIndentedCode = true;
			continue;
		}
		// Track the HTML-comment state BEFORE deciding what the line is, so a
		// paragraph that opens or closes a comment is marked either way. The
		// delimiters on a line are processed IN ORDER, because a line can close
		// one comment and open another - `-->` followed by `<!--` - and the
		// text after the second delimiter is inside the SECOND comment.
		let lineHidden = inComment;
		if (trimmed.includes('<!--') || trimmed.includes('-->')) {
			lineHidden = true;
		}
		// A HIDING HTML container: `<div hidden>` and friends. Their contents
		// are invisible to a reader, so a paragraph inside one is not operative
		// prose even though CommonMark renders it as a paragraph.
		if (hiddenHtml.scan(trimmed)) {
			lineHidden = true;
		}
		let pos = 0;
		for (;;) {
			const open = trimmed.indexOf('<!--', pos);
			const close = trimmed.indexOf('-->', pos);
			if (open === -1 && close === -1) break;
			if (open !== -1 && (close === -1 || open < close)) {
				inComment = true;
				pos = open + 4;
			} else {
				inComment = false;
				pos = close + 3;
			}
		}
		if (trimmed.length === 0) {
			flush();
			continue;
		}
		// A heading is its OWN paragraph: it must not be merged with the prose
		// that follows it, or a marker in that prose would resolve to a
		// paragraph that also carries the heading.
		if (/^#{1,6}\s/.test(trimmed)) {
			flush();
			out.push({ text: trimmed, kind: 'heading', hidden: lineHidden });
			continue;
		}
		// A SETEXT heading: a line of only `=` or only `-` UNDERLINES the
		// paragraph above it, and that paragraph is a heading. CommonMark
		// allows the underline to be ONE character long, so the length cannot
		// be used to recognise it.
		if (/^[=-]+$/.test(trimmed) && current.length > 0) {
			currentKind = 'heading';
			flush();
			continue;
		}
		// A BLOCK QUOTATION interrupts a preceding paragraph: the quotation is
		// its own block, and it may start right after ordinary prose.
		if (trimmed.startsWith('>')) {
			flush();
			currentKind = 'quotation';
			current.push(trimmed);
			continue;
		}
		// A plain line after a quotation CONTINUES it. CommonMark allows a
		// paragraph's continuation inside a block quote to omit the `>`, so
		// `> Introductory quotation` followed by an unmarked line renders that
		// line as part of the quotation - and treating it as fresh prose would
		// accept guidance that is quoted material.
		//
		// A list item starts its own paragraph, so consecutive bullets are never
		// merged.
		if (/^([-*+]|\d+[.)])\s/.test(trimmed)) {
			flush();
		}
		currentHidden = currentHidden || lineHidden;
		current.push(trimmed);
	}
	flush();
	return out;
}

/**
 * The single paragraph that contains `marker`. Asserts the marker is
 * unambiguous — exactly one paragraph may carry it — and that the paragraph is
 * operative PROSE a reader can see.
 */
function paragraphContaining(text: string, marker: string): string {
	// Normalize BOTH sides before matching. A rewrap can introduce indentation
	// or multiple spaces INSIDE a marker, so matching the raw paragraph against
	// the raw marker would make an otherwise unchanged paragraph unfindable.
	const needle = normalize(marker);
	const hits = paragraphs(text).filter((p) =>
		normalize(p.text).includes(needle),
	);
	expect(
		hits.length,
		`swarm-guidance-pin: expected exactly one paragraph containing ${JSON.stringify(marker)}, found ${hits.length}`,
	).toBe(1);
	const hit = hits[0] as Paragraph;
	// The statement must live in OPERATIVE prose. The splitter gives a heading
	// its own paragraph, so a heading carrying the marker AND every fragment
	// would satisfy the assertions with the guidance reduced to a title; a
	// block quotation is quoted material; and a paragraph inside an HTML
	// comment is invisible to a reader, so the guidance could be commented out
	// and still pass.
	expect(
		isOperativeGuidance(hit),
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is not operative prose (it is a ${hit.kind}): ${hit.text.slice(0, 120)}`,
	).toBe(true);
	expect(
		!hit.hidden,
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is inside an HTML comment: ${hit.text.slice(0, 120)}`,
	).toBe(true);
	return hit.text;
}

export {
	normalize,
	paragraphs,
	isHeading,
	isOperativeGuidance,
	paragraphContaining,
};
export type { Paragraph };
