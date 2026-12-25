/**
 * #4220 AC6, critic round 6 (PC-20, PC-25, PC-26): rare spellings of a force
 * push are refused, their ordinary neighbours and here-document text stay
 * allowed, and built slow inputs are classified within a bound. Commands are
 * only passed as text to `classifyCommand`.
 */
import { describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';

const FORCE = /Force push detected/;

const label = (command: string): string => {
	const message = getSharedClassifierGuardrailBlock(
		classifyCommand(command),
	)?.message;
	if (message === undefined) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

const REFUSED: [id: string, command: string][] = [
	['quoted-u', 'git p"ush" origin +main'],
	['single-quoted-u', "git p'u'sh origin +main"],
	['escaped-u', 'git p\\ush origin +main'],
	['env-split-string', "env -S 'git push' origin +main"],
	['env-dash', 'env - A=1 git push origin +main'],
	['trap-dashes', "trap -- 'git push origin +main' EXIT"],
	['ssh-dashes', 'ssh h -- git push origin +main'],
	['heredoc-bash-c', 'cat <<EOF\n$(bash -c "git push origin +main")\nEOF'],
	['after-indented-end', "cat <<'EOF'\n  EOF\nEOF\ngit push origin +main"],
	[
		'after-indented-end-apostrophe',
		"cat <<'EOF'\n  EOF\nit's\nEOF\ngit push origin +main",
	],
];

const ALLOWED: [id: string, command: string][] = [
	// Here-document text.
	['heredoc-echo', 'cat <<EOF\n$(echo "a; git push origin +main")\nEOF'],
	['cat-indented-end', "cat <<'EOF'\n  EOF\ngit push origin +main\nEOF"],
	[
		'gh-indented-end',
		"gh pr create --title x --body-file - <<'EOF'\n  EOF\ngit push origin +main\nEOF",
	],
	[
		'cat-dash-tab-end',
		'cat <<-EOF\n\tgit push origin +main\n\tEOF\ngit push origin main',
	],
	[
		'gh-dash-tab-end',
		"gh pr create --title x --body-file - <<-'EOF'\n\tit's: git push origin +main\n\tEOF\ngit status",
	],
	// Neighbours of the refused rows.
	['quoted-u-plain', 'git p"ush" origin main'],
	['single-quoted-u-plain', "git p'u'sh origin main"],
	['escaped-u-plain', 'git p\\ush origin main'],
	['env-split-string-plain', "env -S 'git push' origin main"],
	['env-dash-plain', 'env - A=1 git push origin main'],
	['trap-dashes-plain', "trap -- 'git push origin main' EXIT"],
	['ssh-dashes-plain', 'ssh h -- git push origin main'],
	['heredoc-bash-c-plain', 'cat <<EOF\n$(bash -c "git push origin main")\nEOF'],
	['after-indented-end-plain', "cat <<'EOF'\n  EOF\nEOF\ngit push origin main"],
	[
		'after-indented-end-apostrophe-plain',
		"cat <<'EOF'\n  EOF\nit's\nEOF\ngit push origin main",
	],
	// A pull that looks alike: `+push-fix` there is a fetch refspec. Without the
	// word push the reader would not look at the statement.
	['pull-quoted-u', 'git p"ull" origin +push-fix'],
	['pull-single-quoted-u', "git p'u'll origin +push-fix"],
];

describe('#4220 AC6 round 6: rare spellings are refused', () => {
	for (const [id, command] of REFUSED) {
		test(`${id} ${JSON.stringify(command)}`, () => {
			expect(`${id}: ${label(command)}`).toBe(`${id}: force`);
		});
	}
});

describe('#4220 AC6 round 6: text and neighbours stay allowed', () => {
	for (const [id, command] of ALLOWED) {
		test(`${id} ${JSON.stringify(command)}`, () => {
			expect(`${id}: ${label(command)}`).toBe(`${id}: allow`);
		});
	}
});

/** Ordinary text just under the 64 KB command cap, with few segments. */
const plainText = (): string => {
	const sentence = 'This line describes an ordinary change. ';
	const body = sentence.repeat(Math.floor(65_000 / sentence.length));
	return `git commit -m "${body}" && git push origin main`;
};

const bigValue = `A="${'a '.repeat(1_900)}";`;
const manyWords = Array.from(
	{ length: 2_600 },
	(_, i) => `git push $A ${i}$A;`,
).join('');

/** `cat <<A0 $( cat <<A1 $( ... x ) A1 ) A0`, `levels` deep. */
const nested = (levels: number): string => {
	const open = Array.from({ length: levels }, (_, i) => `cat <<A${i}\n$(`);
	const close = Array.from(
		{ length: levels },
		(_, i) => `)\nA${levels - 1 - i}\n`,
	);
	return `git push\n${open.join('')}x${close.join('')}`;
};

const heredocs = Array.from(
	{ length: 64 },
	(_, i) => `cat <<A${i}\nx\nA${i}\n`,
).join('');

const SLOW: [id: string, command: string][] = [
	['value-in-many-words', `${bigValue}${manyWords}`],
	// The same, with text that makes all the readings of the command differ.
	[
		'value-in-many-words-all-readings',
		`"c:\\a\\";a \`\nb "\`x";c \\\nd \\&e $$'f';${bigValue}${manyWords}`,
	],
	['nested-heredoc-substitutions', nested(3_000)],
	[
		'open-substitutions-then-heredocs',
		`${'"$('.repeat(14_000)}${heredocs}git push`,
	],
];

describe('#4220 AC6 round 6: the classifier is bounded (PC-20)', () => {
	for (const [id, command] of SLOW) {
		test(`${id} takes at most 1000 ms and long plain text is allowed`, () => {
			const plain = plainText();
			// Both inputs must be under the cap, or the cap answers for them.
			expect(Buffer.byteLength(command)).toBeLessThanOrEqual(64 * 1024);
			expect(Buffer.byteLength(plain)).toBeGreaterThan(64_000);
			expect(Buffer.byteLength(plain)).toBeLessThanOrEqual(64 * 1024);
			classifyCommand('git status');
			const times = [0, 1].map(() => {
				const started = performance.now();
				classifyCommand(command);
				return performance.now() - started;
			});
			// Best of two, so that a busy machine does not decide the row.
			const ms = Math.round(Math.min(...times));
			const time = ms <= 1000 ? 'bounded' : `slow (${ms} ms)`;
			expect(`${id}: ${time}, plain ${label(plain)}`).toBe(
				`${id}: bounded, plain allow`,
			);
		}, 40_000);
	}
});
