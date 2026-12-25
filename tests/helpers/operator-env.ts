/**
 * The environment of an operator's own terminal, for tests that run a
 * human-only CLI command (#4220). A suite started from an agent shell carries
 * an agent mark, which the CLI refuses whatever the TTY or override says.
 */
const VARS = [
	'SWARM_AGENT_SHELL',
	'OPENCODE_SESSION_ID',
	'SWARM_ALLOW_HUMAN_ONLY_CLI',
] as const;

/**
 * Remove both agent marks and set the operator override, or remove it.
 * Returns a function that puts all three variables back.
 */
export function useOperatorEnv(override?: '1'): () => void {
	const saved = VARS.map((name) => [name, process.env[name]] as const);
	for (const name of VARS) delete process.env[name];
	if (override) process.env.SWARM_ALLOW_HUMAN_ONLY_CLI = override;
	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
}
