/**
 * #4220: two sessions can hold the same callID. The end or the refusal of a
 * call in one session must not remove the mark of the other session's call.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	type AgentShellHost,
	bootAgentShellHost,
} from '../helpers/agent-shell-host-4220';

let host: AgentShellHost | undefined;

afterEach(() => {
	host?.dispose();
	host = undefined;
});

const A = { sessionID: 'session-a', callID: 'call-1' };
const B = { sessionID: 'session-b', callID: 'call-1' };

describe('#4220 the shell mark is kept per call and session', () => {
	test('the end of a call in one session keeps the mark of the other', async () => {
		host = await bootAgentShellHost(false);
		expect(await host.before(A)).toBe('ran');
		expect(await host.before(B)).toBe('ran');
		await host.after(A);
		expect(await host.env(B)).toBe('marked');
		expect(await host.env({ callID: 'call-1' })).toBe('marked');
		await host.after(B);
		expect(await host.env(B)).toBe('untouched');
	}, 120_000);

	test('a refusal in one session keeps the mark of the other', async () => {
		host = await bootAgentShellHost(true);
		expect(await host.before(B)).toBe('ran');
		expect(await host.before(A, 'git push --force')).toMatch(
			/Force push detected/,
		);
		expect(await host.env(B)).toBe('marked');
		await host.after(B);
		expect(await host.env(A)).toBe('untouched');
	}, 120_000);

	test('an end without a session removes no other entry', async () => {
		host = await bootAgentShellHost(false);
		expect(await host.before(A)).toBe('ran');
		await host.after({ callID: 'call-1' });
		expect(await host.env(A)).toBe('marked');
		await host.after(A);
		expect(await host.env(A)).toBe('untouched');
	}, 120_000);

	test('ids that hold a separator stay apart', async () => {
		host = await bootAgentShellHost(false);
		expect(await host.before({ sessionID: 's', callID: 'c","d' })).toBe('ran');
		expect(await host.before({ sessionID: 'd","s', callID: 'c' })).toBe('ran');
		await host.after({ sessionID: 's', callID: 'c","d' });
		expect(await host.env({ callID: 'c","d' })).toBe('untouched');
		expect(await host.env({ callID: 'c' })).toBe('marked');
	}, 120_000);

	test('a pty and an unknown call stay unmarked while a call is pending', async () => {
		host = await bootAgentShellHost(false);
		expect(await host.before(A)).toBe('ran');
		expect(await host.env({})).toBe('untouched');
		expect(await host.env({ sessionID: A.sessionID })).toBe('untouched');
		expect(await host.env({ sessionID: A.sessionID, callID: 'call-2' })).toBe(
			'untouched',
		);
		expect(await host.env(A)).toBe('marked');
	}, 120_000);
});
