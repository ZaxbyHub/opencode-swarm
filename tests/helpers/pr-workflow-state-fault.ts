import { getProjectDb } from '../../src/db/project-db.js';

/**
 * Make SQLite refuse every PR workflow state write in `directory`. The write
 * fails BEFORE its commit; a shadow-file fault only happens after it and does
 * not reject the write. Returns a function that removes the fault.
 */
export function failPrWorkflowStateCommits(
	directory: string,
	message: string,
): () => void {
	const operations = ['INSERT', 'UPDATE'];
	for (const operation of operations) {
		getProjectDb(directory).run(
			`CREATE TRIGGER test_fail_pr_state_${operation}
			 BEFORE ${operation} ON coordination_state
			 WHEN NEW.namespace LIKE 'pr-workflow.state:%'
			 BEGIN SELECT RAISE(ABORT, '${message}'); END`,
		);
	}
	return () => {
		for (const operation of operations) {
			getProjectDb(directory).run(
				`DROP TRIGGER test_fail_pr_state_${operation}`,
			);
		}
	};
}
