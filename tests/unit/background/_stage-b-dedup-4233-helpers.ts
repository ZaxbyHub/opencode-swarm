/**
 * Shared helpers for the #4233/#4202 stage-b dedup and supersession suites
 * (underscore-prefixed so bun does not treat this as a test file). The base
 * fixtures come from ./_stage-b-current-round-4170-helpers.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { swarmState } from '../../../src/state';
import { fixtureDir } from './_stage-b-current-round-4170-helpers';

export interface RawWorkflow {
	generation: number;
	state: string;
	retryCount: number;
	retryHistory: string[];
	retryProvenance?: Array<{
		outcome: string;
		transitionId: string | null;
		count: number;
	}>;
	settledTransitionKeys?: string[];
	supersededCoderDispatchIds?: string[];
	openCoderDispatchId?: string;
	lastOutcome: string;
	lastTransitionId: string;
}

/** The full durable workflow object of task 1.1, read straight from disk. */
export function rawWorkflow(): RawWorkflow {
	return JSON.parse(
		fs.readFileSync(
			path.join(fixtureDir(), '.swarm', 'evidence', '1.1.json'),
			'utf8',
		),
	).workflow;
}

/** The live parent session (throws when the test removed it). */
export function parentSession() {
	const session = swarmState.agentSessions.get('parent');
	if (!session) throw new Error('parent session missing');
	return session;
}
