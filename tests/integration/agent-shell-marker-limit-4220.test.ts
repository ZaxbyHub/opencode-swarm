/**
 * #4220: pins the exact number of pending agent shell calls (1,024). After
 * 1,100 calls the oldest 76 are forgotten: `bulk-75` is the last one gone.
 */
import { afterEach, expect, test } from 'bun:test';
import {
	type AgentShellHost,
	bootAgentShellHost,
} from '../helpers/agent-shell-host-4220';

let host: AgentShellHost | undefined;

afterEach(() => {
	host?.dispose();
	host = undefined;
});

test('#4220 exactly 1024 pending agent shell calls are remembered', async () => {
	host = await bootAgentShellHost(false);
	const { before, env } = host;
	const call = (i: number) => ({ sessionID: 'limit', callID: `bulk-${i}` });
	// The hook records a call before its first await, so the order is fixed.
	for (let from = 0; from < 1100; from += 100) {
		await Promise.all(
			Array.from({ length: 100 }, (_, i) => before(call(from + i))),
		);
	}
	expect(await env(call(75))).toBe('untouched');
	expect(await env(call(76))).toBe('marked');
}, 120_000);
