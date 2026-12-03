/**
 * The Markdown machinery behind the guidance text pin.
 *
 * The pin must find the ONE paragraph that carries a guidance statement, and
 * that paragraph must be prose a reader actually sees. This module owns that
 * machinery:
 *
 *  - the SPLITTER: a paragraph is a run of consecutive prose lines, broken at a
 *    blank line, a heading, a list item or a code fence. A heading is its own
 *    paragraph, and a list item is its own paragraph, so consecutive bullets
 *    are never merged. Reading a whole paragraph (not just the line the marker
 *    sits on) is what makes the pin tolerant of an ordinary rewrap while still
 *    refusing a paragraph that has been split in two;
 *  - the CONTEXT TRACKING: CommonMark accepts both backtick and tilde code
 *    fences, and an HTML comment may open on one line and close paragraphs
 *    later - so the fence and comment state is tracked ACROSS lines, and the
 *    delimiters on a line are processed IN ORDER (a line can close one comment
 *    and open another);
 *  - the OPERATIVE-PROSE test: a heading is a title, a block quotation is
 *    quoted material, and a paragraph inside a comment or a hidden container is
 *    invisible to a reader. A LIST ITEM is operative, because `AGENTS.md`
 *    states the rule as a bullet.
 *
 * Every context transition is decided on the line with its COMMENT REGIONS
 * BLANKED OUT. A fence or an HTML tag inside a comment is not a fence and not
 * a tag - the comment's content is not rendered at all - so a comment must not
 * open a code block, and a `<div hidden>` inside a comment must not hide the
 * prose that follows it. The paragraph TEXT keeps the original line, so a
 * guidance paragraph that is commented out is still found and still rejected.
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
 *
 * A BACKTICK fence's info string may not contain a backtick, so a line reading
 * "```code```" is not a fence opener at all - it is an inline code span, and
 * the prose after it is ordinary prose. A TILDE fence's info string may contain
 * backticks, so "~~~code```" does open one.
 */
function opensFence(line: string): [string, number] | null {
	const m = /^(`{3,}|~{3,})/.exec(line);
	if (!m) return null;
	const char = m[1][0] as string;
	const info = line.slice(m[1].length);
	if (char === '`' && info.includes('`')) return null;
	return [char, m[1].length];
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
/**
 * An HTML tag or an inline-code span, matched together.
 *
 * The two are matched in ONE scan because a tag's attribute value may carry
 * backticks: splitting the line at the code spans first would break such a
 * tag in half. The code span is the first alternative, so a tag inside an
 * inline code span is consumed as part of that span.
 */
const TAG_OR_INLINE_CODE =
	/(`[^`]*`)|(<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>)/g;

/** An HTML tag in a line: the closing slash, the name, and the attributes. */
const HTML_TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;

/**
 * One HTML attribute: its NAME and its VALUE (null when it has none).
 *
 * The NAME is what decides whether a container hides its contents: `hidden`
 * is a boolean ATTRIBUTE, and `display:none` is only meaningful inside a
 * `style` ATTRIBUTE. A `title="display:none"` or a `title="keep hidden text"`
 * mentions the words without hiding anything, so the words must be looked for
 * in the right place.
 */
type HtmlAttr = { name: string; value: string | null };

/** The attributes of an HTML tag, parsed. */
function parseAttributes(attrs: string): HtmlAttr[] {
	const out: HtmlAttr[] = [];
	const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
	let m: RegExpExecArray | null = re.exec(attrs);
	while (m !== null) {
		out.push({
			name: (m[1] as string).toLowerCase(),
			value: m[2] ?? m[3] ?? m[4] ?? null,
		});
		m = re.exec(attrs);
	}
	return out;
}

/**
 * Whether a container's attributes make its contents INVISIBLE to a reader.
 *
 * Two attributes do that: the boolean `hidden`, and a `style` whose value sets
 * `display: none`. Both are matched by NAME - and HTML attribute names are
 * case-insensitive - so a `title` that quotes the word "hidden" hides nothing.
 */
function hidesContent(attrs: HtmlAttr[]): boolean {
	for (const attr of attrs) {
		if (attr.name === 'hidden') return true;
		if (
			attr.name === 'style' &&
			attr.value !== null &&
			/display\s*:\s*none/i.test(attr.value)
		) {
			return true;
		}
	}
	return false;
}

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
	 *
	 * A trailing slash does NOT self-close a container that HTML does not treat
	 * as void - HTML ignores the slash on a `<div>`, so `<div hidden />` still
	 * opens a hidden `<div>`.
	 */
	scan(line: string): boolean {
		const bare = line.replace(/`[^`]*`/g, '');
		HTML_TAG.lastIndex = 0;
		let m: RegExpExecArray | null = HTML_TAG.exec(bare);
		let cursor = 0;
		// Whether any TEXT ON THIS LINE was inside a hiding container. The
		// stack alone cannot say so: a container opened and closed on the SAME
		// line is popped before the scan ends, yet the text between its tags
		// is hidden from a reader.
		let hidesText = false;
		while (m !== null) {
			// The text BEFORE this tag sits in whatever container is open now.
			if (
				bare.slice(cursor, m.index).trim() !== '' &&
				this.stack.some((entry) => entry.hides)
			) {
				hidesText = true;
			}
			const [, slash, rawName, attrs] = m;
			const name = (rawName as string).toLowerCase();
			if (HTML_CONTAINER_TAGS.has(name)) {
				if (slash === '/') {
					// Close the topmost open with this name, and anything
					// nested inside it. A close that matches NO open closes
					// nothing.
					for (let i = this.stack.length - 1; i >= 0; i--) {
						if (this.stack[i]?.name === name) {
							this.stack.length = i;
							break;
						}
					}
				} else if (!HTML_VOID_TAGS.has(name)) {
					this.stack.push({
						name,
						hides: hidesContent(parseAttributes(attrs)),
					});
				}
			}
			cursor = m.index + m[0].length;
			m = HTML_TAG.exec(bare);
		}
		// The text AFTER the last tag.
		if (
			bare.slice(cursor).trim() !== '' &&
			this.stack.some((entry) => entry.hides)
		) {
			hidesText = true;
		}
		// The line is hidden if the text ON it is hidden, or if the container it
		// leaves open is hidden - the latter is what carries the hiding to the
		// lines that follow.
		return hidesText || this.stack.some((entry) => entry.hides);
	}
}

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
 * A line with its HTML COMMENT regions blanked out, and whether the line ends
 * inside a comment.
 *
 * The regions are replaced with spaces, so the line's LENGTH - and therefore
 * its indentation - is unchanged. A fence or an HTML tag inside a comment is
 * not a fence and not a tag, so every context transition is decided on the
 * masked line.
 */
function commentRegions(
	line: string,
	inComment: boolean,
): { masked: string; endsInComment: boolean; hadComment: boolean } {
	const chars = line.split('');
	let state = inComment;
	let i = 0;
	let hadComment = false;
	while (i < chars.length) {
		if (state) {
			const close = line.indexOf('-->', i);
			if (close === -1) {
				// The comment continues past the end of this line.
				for (let k = i; k < chars.length; k++) chars[k] = ' ';
				return {
					masked: chars.join(''),
					endsInComment: true,
					hadComment: true,
				};
			}
			for (let k = i; k < close + 3; k++) chars[k] = ' ';
			state = false;
			hadComment = true;
			i = close + 3;
		} else {
			const open = line.indexOf('<!--', i);
			if (open === -1) break;
			const close = line.indexOf('-->', open + 4);
			const end = close === -1 ? chars.length : close + 3;
			for (let k = open; k < end; k++) chars[k] = ' ';
			state = close === -1;
			hadComment = true;
			i = end;
		}
	}
	return { masked: chars.join(''), endsInComment: state, hadComment };
}

/**
 * One paragraph of the Markdown, its KIND, and what hides it from a reader.
 *
 * The KIND is decided by the SPLITTER, not guessed from the paragraph's text:
 * a setext heading is only a heading because of the underline that follows it,
 * and a block quotation is only a quotation because of the `>` that starts it.
 */
type Paragraph = {
	text: string;
	kind: 'prose' | 'heading' | 'quotation';
	/** What hides the paragraph from a reader, or null when nothing does. */
	hiddenBy: 'comment' | 'container' | null;
};

/**
 * Whether the paragraph must be OPERATIVE guidance: prose a reader sees as
 * guidance.
 *
 * The KIND is the splitter's judgement, because two of the three cases are not
 * decidable from the paragraph's own text:
 *
 *  - a SETEXT heading (`text` underlined with `=` or `-`) is a heading because
 *    of the underline, and CommonMark allows that underline to be ONE
 *    character long - but it must be a run of ONE character, so "=-" is not an
 *    underline at all;
 *  - a BLOCK QUOTATION is quoted material, and it may INTERRUPT a preceding
 *    paragraph — so the quotation's own paragraph starts with `>` even when it
 *    follows ordinary prose;
 *  - a paragraph inside an HTML COMMENT is invisible to a reader entirely: the
 *    guidance could be commented out and every assertion would still pass.
 *    That case is not decidable from the paragraph alone either — a comment may
 *    open on one line and close two paragraphs later — so the splitter tracks
 *    the comment state and marks the paragraphs inside it.
 *
 * A LIST ITEM is operative — `AGENTS.md` states the rule as a bullet — so it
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
 * Why a line of the source was not read as prose: the region that swallowed
 * it.
 */
type SkippedReason =
	| 'fence-backtick'
	| 'fence-tilde'
	| 'indented-code'
	| 'raw-html'
	| 'comment'
	| 'container';

/**
 * The paragraphs of a Markdown document, and the lines that were SKIPPED with
 * the region that swallowed each one.
 */
type Scan = {
	paragraphs: Paragraph[];
	skipped: { text: string; reason: SkippedReason }[];
};

/**
 * Split Markdown into paragraphs: runs of consecutive prose lines, broken at a
 * blank line, a heading, a list item, or a code fence. A list item starts its
 * own paragraph, so consecutive bullets are never merged.
 *
 * The HTML-comment state is tracked ACROSS paragraph boundaries: a comment may
 * open on one line, span a blank line, and close several paragraphs later, and
 * every paragraph inside it is hidden from a reader.
 *
 * The SKIPPED lines are recorded too, with the region that swallowed them, so
 * a marker that is present in the source but absent from the paragraphs can
 * be reported by CAUSE rather than only as "not found".
 */
/**
 * Strip real HTML TAG TOKENS from a line of prose.
 *
 * A tag's ATTRIBUTES are markup, not text a reader sees: a guidance
 * paragraph moved verbatim into `<span data-note="...">` is invisible to a
 * reader while a text search over the raw markup still finds it. The tag
 * tokens are therefore removed.
 *
 * INLINE CODE is left alone: the guidance quotes `<div hidden>` in backticks,
 * and that quoted text IS prose a reader sees.
 *
 * The helper is at the MODULE level: `flush` assembles the paragraph and
 * strips it, and a helper declared inside the per-line loop would not be
 * in scope there.
 */
/**
 * Strip real HTML TAG TOKENS from a line of prose.
 *
 * A tag's ATTRIBUTES are markup, not text a reader sees: a guidance
 * paragraph moved verbatim into `<span data-note="...">` is invisible to a
 * reader while a text search over the raw markup still finds it. The tag
 * tokens are therefore removed.
 *
 * INLINE CODE is left alone: the guidance quotes `<div hidden>` in backticks,
 * and that quoted text IS prose a reader sees.
 */
function stripHtmlTags(line: string): string {
	// The line is scanned ONCE: a tag and an inline-code span are matched as
	// alternatives, and only the TAG is removed. Splitting the line at the
	// code spans FIRST would break a tag whose ATTRIBUTE VALUE carries
	// backticks - `<span data-note="... `mock.restore()` ...">` - in half, and
	// the tag would then never be recognised and its attribute text would
	// survive as prose. Because the code span is the FIRST alternative, a tag
	// inside an inline code span is matched as part of that span and left
	// alone.
	return line.replace(TAG_OR_INLINE_CODE, (match, code) => (code ? match : ''));
}

/**
 * Join an HTML tag whose opening SPANS lines.
 *
 * A tag split across lines - `<div` then ` hidden>` - is not a tag the
 * per-line scan can see, so the container it opens never opens and the
 * guidance inside it stays operative. The tag is joined here, before the
 * scan, so the container is recognised. Only a tag that opens on one line
 * and closes on the next is joined, and the line break becomes a space, so
 * the prose around it is untouched.
 */
function joinSplitTags(text: string): string {
	return text.replace(/<[A-Za-z][^>\n]*(?:\n[^>\n]*){1,3}>/g, (match) =>
		match.replace(/\n/g, ' '),
	);
}

function scan(text: string): Scan {
	const out: Paragraph[] = [];
	const skipped: { text: string; reason: SkippedReason }[] = [];
	let current: string[] = [];
	let currentHiddenBy: 'comment' | 'container' | null = null;
	let currentKind: Paragraph['kind'] = 'prose';
	let inFence = false;
	let fenceChar = '`';
	let fenceLen = 3;
	let inComment = false;
	let inIndentedCode = false;
	let inRawHtml = false;
	// The content indentation of the list item the scan is inside, or 0.
	let listContentIndent = 0;
	let rawHtmlClose: RegExp = /$/;
	const hiddenHtml = new HiddenHtml();

	const flush = (): void => {
		if (current.length > 0) {
			out.push({
				// The strip runs on the ASSEMBLED paragraph as well as on
				// each line: a tag whose opening SPANS two lines completes
				// only there, so a per-line strip left the whole attribute -
				// and the paragraph inside it - searchable.
				text: stripHtmlTags(current.join(' ')),
				kind: currentKind,
				hiddenBy: currentHiddenBy,
			});
			current = [];
			currentHiddenBy = null;
			currentKind = 'prose';
		}
	};

	for (const raw of joinSplitTags(text).split(/\r?\n/)) {
		// The comment regions are found FIRST: a fence or an HTML tag inside a
		// comment is not a fence and not a tag, so every context transition
		// below is decided on the masked line.
		const { masked, endsInComment, hadComment } = commentRegions(
			raw,
			inComment,
		);

		const visible = masked.trim();
		const indent = leadingWidth(masked);
		// The list item's CONTENT indentation is known BEFORE the fence
		// is read: inside a list item the four spaces are the item's
		// content, so a delimiter indented by four spaces there is a
		// delimiter.
		const itemMarker = /^([-*+]|\d+[.)])\s/.exec(visible);
		if (itemMarker) {
			const marker = itemMarker[0];
			listContentIndent =
				indent + marker.length - 1 + (marker.length - marker.trimEnd().length);
		} else if (listContentIndent > 0 && indent < listContentIndent) {
			// The list ended: an unindented line closes it.
			listContentIndent = 0;
		}
		const relativeIndent = indent - listContentIndent;
		const trimmed = raw.trim();
		// A line whose comment region carried the text is SKIPPED: the comment's
		// content is not rendered at all, so a marker inside it is not prose.
		if (hadComment) {
			skipped.push({ text: trimmed, reason: 'comment' });
		}
		// CommonMark accepts THREE-BACKTICK and TILDE fences, and a fence is
		// closed by a run of the SAME character at least as long as the one
		// that opened it. Only the backtick form was recognised, so a guidance
		// paragraph wrapped in a `~~~` fence read as prose while rendering as
		// example code.
		if (inFence) {
			skipped.push({
				text: trimmed,
				reason: fenceChar === '`' ? 'fence-backtick' : 'fence-tilde',
			});
			// A closing fence may be indented by at most three spaces: a
			// delimiter indented by four or more is CODE in CommonMark and
			// does NOT close the fence. Trimming the line first would end a
			// fence that CommonMark keeps open, and expose the guidance
			// inside it as prose.
			// The CLOSER is measured against the container too: inside a list
			// item the four spaces are the item content, so a closer indented by
			// four spaces there does close the fence.
			if (relativeIndent < 4 && closesFence(trimmed, fenceChar, fenceLen))
				inFence = false;
			continue;
		}
		// A RAW HTML BLOCK: `<script>`, `<pre>`, `<style>` or `<textarea>` and
		// everything up to its closing tag. Its content is NOT rendered as
		// Markdown, so guidance inside one is not guidance — but the helper
		// tracked HTML COMMENTS only, so a `<script>` block left its contents
		// looking like ordinary prose. The block's lines are skipped, exactly
		// as a fenced block's are, so guidance inside one is simply not found.
		//
		// The raw-HTML state is checked BEFORE the fence, because a raw HTML
		// block's content is NOT Markdown: a fence token inside a `<script>`
		// block opens nothing, and treating it as a fence swallowed the prose
		// after the block.
		if (inRawHtml) {
			skipped.push({ text: trimmed, reason: 'raw-html' });
			if (rawHtmlClose.test(visible)) inRawHtml = false;
			continue;
		}
		// A raw-HTML OPENER indented by four or more spaces is an indented
		// code block, not a block opener: opening one there swallowed the
		// VISIBLE guidance after it.
		const rawHtmlOpen =
			relativeIndent < 4
				? RAW_HTML_BLOCKS.find(([open]) => open.test(visible))
				: undefined;
		if (rawHtmlOpen) {
			flush();
			rawHtmlClose = rawHtmlOpen[1];
			// The block ENDS on the line that contains the closing tag, and
			// that line may be the OPENING line: `<pre></pre>` is a complete
			// one-line block, and the prose after it is prose again.
			inRawHtml = !rawHtmlClose.test(visible);
			continue;
		}
		// CommonMark accepts THREE-BACKTICK and TILDE fences, and a fence is
		// closed by a run of the SAME character at least as long as the one
		// that opened it. Only the backtick form was recognised, so a guidance
		// paragraph wrapped in a `~~~` fence read as prose while rendering as
		// example code.
		// A fence OPENER indented by four or more spaces is an indented code
		// block, not a delimiter.
		const opened = relativeIndent < 4 ? opensFence(visible) : null;
		if (opened) {
			flush();
			inFence = true;
			fenceChar = opened[0];
			fenceLen = opened[1];
			continue;
		}
		// An INDENTED code block: four spaces of indentation, relative to the
		// container. The indentation was discarded, so a guidance paragraph
		// indented under a blank line rendered as CODE while arriving here as
		// ordinary prose. CommonMark's rule that an indented code block cannot
		// INTERRUPT a paragraph is honoured: an indented line that continues an
		// open paragraph is a lazy continuation, not code.
		if (inIndentedCode) {
			if (visible.length === 0) continue;
			if (indent >= 4) {
				skipped.push({ text: trimmed, reason: 'indented-code' });
				continue;
			}
			inIndentedCode = false;
		} else if (indent >= 4 && current.length === 0 && visible.length > 0) {
			flush();
			inIndentedCode = true;
			skipped.push({ text: trimmed, reason: 'indented-code' });
			continue;
		}
		// The container stack is updated from the MASKED line, so a tag inside
		// a comment is not seen - but a tag on a line that ALSO carries a
		// comment IS seen. The scan therefore runs on EVERY line: skipping it
		// for a line that carries a comment meant `<div hidden><!-- note -->`
		// never opened its container, and the guidance after it was treated as
		// visible prose.
		const insideHiddenContainer = hiddenHtml.scan(masked);
		// What hides this line from a reader. A COMMENT hides it when the line
		// opens or closes one, or when the line is already inside one; a
		// HIDING HTML container hides it when the container stack says so.
		let lineHiddenBy: 'comment' | 'container' | null = null;
		if (inComment || trimmed.includes('<!--') || trimmed.includes('-->')) {
			lineHiddenBy = 'comment';
		} else if (insideHiddenContainer) {
			lineHiddenBy = 'container';
		}
		inComment = endsInComment;
		if (visible.length === 0) {
			flush();
			continue;
		}
		// A heading is its OWN paragraph: it must not be merged with the prose
		// that follows it, or a marker in that prose would resolve to a
		// paragraph that also carries the heading.
		if (/^#{1,6}\s/.test(visible)) {
			flush();
			out.push({
				text: stripHtmlTags(visible),
				kind: 'heading',
				hiddenBy: lineHiddenBy,
			});
			continue;
		}
		// A SETEXT heading: a line of only `=` or only `-` UNDERLINES the
		// paragraph above it, and that paragraph is a heading. CommonMark
		// allows the underline to be ONE character long, so the length cannot
		// be used to recognise it - but the underline must be a run of ONE
		// character, so "=-" is not an underline and the paragraph stays prose.
		if (/^(=+|-+)$/.test(visible) && current.length > 0) {
			currentKind = 'heading';
			flush();
			continue;
		}
		// A THEMATIC BREAK (`***` or `___` on a line of its own) ends the
		// paragraph above it and is NOT prose itself: CommonMark renders it
		// as a horizontal rule, so the text after it starts a NEW paragraph.
		// Without this, a break inserted between a marker's paragraph and the
		// claims it carries leaves the claims in the marker's paragraph, and a
		// paragraph-scoped search still finds them.
		//
		// Four spaces of indentation make the line CODE, and code cannot
		// interrupt a paragraph, so the rule does not apply there.
		if (
			indent < 4 &&
			(/^(\*\s*){3,}$/.test(visible) || /^(_\s*){3,}$/.test(visible))
		) {
			flush();
			continue;
		}
		// A BLOCK QUOTATION interrupts a preceding paragraph: the quotation is
		// its own block, and it may start right after ordinary prose.
		if (visible.startsWith('>')) {
			flush();
			currentKind = 'quotation';
			current.push(stripHtmlTags(visible));
			continue;
		}
		// A plain line after a quotation CONTINUES it. CommonMark allows a
		// paragraph's continuation inside a block quote to omit the `>`, so
		// `> Introductory quotation` followed by an unmarked line renders that
		// line as part of the quotation - and treating it as fresh prose would
		// accept guidance that is quoted material.
		//
		// A list item starts its own paragraph, so consecutive bullets are never
		// merged. But an ORDERED list item can interrupt a paragraph ONLY if
		// it starts at 1, so "2. text" after an open paragraph continues that
		// paragraph - and, inside a quotation, it stays quoted material.
		const listMarker = /^([-*+]|\d+[.)])\s/.exec(visible);
		if (listMarker) {
			const ordered = /^(\d+)[.)]\s/.exec(visible);
			const canInterrupt = !ordered || ordered[1] === '1';
			if (canInterrupt) flush();
			// The item's CONTENT indentation: the marker plus the spaces
			// after it. Indentation inside the item is measured from here,
			// so four spaces inside a list item are the item's content and
			// not an indented code block.
			const marker = listMarker[0];
			listContentIndent =
				indent + marker.length - 1 + (marker.length - marker.trimEnd().length);
		} else if (listContentIndent > 0 && indent < listContentIndent) {
			// The list ended: an unindented line closes it.
			listContentIndent = 0;
		}
		currentHiddenBy = currentHiddenBy ?? lineHiddenBy;
		current.push(stripHtmlTags(visible));
	}
	flush();
	return { paragraphs: out, skipped };
}

/**
 * Split Markdown into paragraphs: runs of consecutive prose lines, broken at a
 * blank line, a heading, a list item, or a code fence.
 */
function paragraphs(text: string): Paragraph[] {
	return scan(text).paragraphs;
}

/** A human-readable name for each region that can swallow a marker. */
const SKIPPED_REASON_NAMES: Record<SkippedReason, string> = {
	'fence-backtick': 'a ``` fenced code block',
	'fence-tilde': 'a ~~~ fenced code block',
	'indented-code': 'an indented code block',
	'raw-html': 'a raw HTML block',
	comment: 'an HTML comment',
	container: 'a hidden HTML container',
};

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
	const { paragraphs: found, skipped } = scan(text);
	const hits = found.filter((p) => normalize(p.text).includes(needle));
	// When the marker is in the SOURCE but not among the paragraphs, a region
	// swallowed it - a code block, a comment, a hidden container. The cause is
	// named, so a battery leg can tell WHICH placement it exercised rather
	// than only that the pin failed.
	const swallowed = swallowedReason(skipped, marker);
	expect(
		hits.length,
		`swarm-guidance-pin: expected exactly one paragraph containing ${JSON.stringify(marker)}, found ${hits.length}${
			swallowed
				? ` (the marker is inside ${SKIPPED_REASON_NAMES[swallowed]})`
				: ''
		}`,
	).toBe(1);
	const hit = hits[0] as Paragraph;
	// Nothing may HIDE the paragraph from a reader. The causes are checked
	// FIRST and named separately, because they are different defects: a
	// comment is invisible because the markup is not rendered at all, and a
	// hidden container is invisible because the container says so. One
	// message per cause, so the failure names exactly one cause.
	const hiddenBy = hit.hiddenBy;
	expect(
		hiddenBy !== 'comment',
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is inside an HTML comment: ${hit.text.slice(0, 120)}`,
	).toBe(true);
	expect(
		hiddenBy !== 'container',
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is inside a hidden HTML container: ${hit.text.slice(0, 120)}`,
	).toBe(true);
	// The statement must live in OPERATIVE prose. The splitter gives a heading
	// its own paragraph, so a heading carrying the marker AND every fragment
	// would satisfy the assertions with the guidance reduced to a title; a
	// block quotation is quoted material.
	expect(
		isOperativeGuidance(hit),
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is not operative prose (it is a ${hit.kind}): ${hit.text.slice(0, 120)}`,
	).toBe(true);
	return hit.text;
}

/**
 * Why a marker that IS in the source is not among the paragraphs: the region
 * that swallowed it, or null when no region did.
 *
 * The pin's own message names the cause, so a battery leg can tell WHICH
 * placement it exercised rather than only that the pin failed.
 */
export function swallowedReason(
	skipped: { text: string; reason: SkippedReason }[],
	marker: string,
): SkippedReason | null {
	const needle = normalize(marker);
	for (const line of skipped) {
		if (normalize(line.text).includes(needle)) return line.reason;
	}
	return null;
}

/**
 * The OPERATIVE PROSE of a document: the paragraphs a reader can SEE.
 *
 * A statement that is present only inside an HTML comment, a hidden
 * container, a fenced block or an indented code block is NOT in it — so a
 * document whose guidance is hidden does not satisfy a requirement that the
 * guidance be READABLE. The scanner already knows which paragraphs are
 * hidden and why; this is the one accessor a caller needs to ask for the
 * visible text.
 */
export function operativeText(text: string): string {
	return scan(text)
		.paragraphs.filter((p) => p.hiddenBy === null && isOperativeGuidance(p))
		.map((p) => p.text)
		.join('\n');
}

export {
	normalize,
	paragraphs,
	isHeading,
	isOperativeGuidance,
	paragraphContaining,
};
export type { Paragraph, SkippedReason };
