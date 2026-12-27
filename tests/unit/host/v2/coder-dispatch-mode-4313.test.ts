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
	{ tool: 'task', tracking: true },
	{ tool: 'subagent', tracking: false },
])('4313 foreground classification for $tool with tracking=$tracking', async ({
	tool,
	tracking,
}) => {
	await seedRepoAndPlan();
	const h = await setupV2('2.6.7', {
		auto_review: { enabled: true },
		hooks: { background_subagents: tracking },
	});
	const session = ensureAgentSession(PARENT, 'architect', directory);
	session.currentTaskId = TASK;
	session.lastCoderDelegationTaskId = TASK;
	const id = 'coder-call';
	const input = {
		...(tool === 'task' ? { subagent_type: 'coder' } : { agent: 'coder' }),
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
	).toMatchObject({ status: 'collecting', background: false });
}, 30000);
