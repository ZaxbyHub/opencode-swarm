import { expect, test } from 'bun:test';
import {
	ensureAgentSession,
	getReviewerScopeGenerationForCoderCall,
} from '../../../../src/state';
import {
	directory,
	installCoderHarness,
	PARENT,
	seedRepoAndPlan,
	setupV2,
	TASK,
} from './_async-coder-harness';

installCoderHarness();

test.each([
	{ version: '2.6.7', tool: 'tool.sdk.subagent', background: true },
	{ version: '2.4.0', tool: 'subagent', background: true },
	{ version: '2.3.1', tool: 'subagent', background: true },
	{ version: 'unknown', tool: 'subagent', background: false },
])('4313 $tool on $version with default tracking', async ({
	tool,
	version,
	background,
}) => {
	await seedRepoAndPlan();
	const h = await setupV2(version, { auto_review: { enabled: true } });
	const session = ensureAgentSession(PARENT, 'architect', directory);
	session.currentTaskId = TASK;
	session.lastCoderDelegationTaskId = TASK;
	const id = 'coder-call';
	const input = {
		agent: 'coder',
		prompt: `TASK: ${TASK}\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented`,
	};
	await h.before({
		tool,
		sessionID: PARENT,
		agent: 'architect',
		messageID: 'msg-dispatch',
		id,
		input,
	});
	expect(input).not.toHaveProperty('background');
	expect(
		getReviewerScopeGenerationForCoderCall({
			parentSessionID: PARENT,
			taskId: TASK,
			coderCallID: id,
		}),
	).toMatchObject({ status: 'collecting', background });
}, 30000);
