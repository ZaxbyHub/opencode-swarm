/**
 * The mutation batteries' file-binding control, shared by both battery files.
 *
 * The runner's file-binding check is what keeps a leg honest: a leg that
 * edits a file it does not declare must be REJECTED, and the child pin must
 * not be launched for it. This helper exercises that check through the runner
 * itself, in FOUR cases — and each of them exists because the case before it
 * could not distinguish a runner that checks the right thing from a runner
 * that checks the wrong thing for the right-looking reason:
 *
 *   1. a leg that declares ONE file and edits TWO is rejected, and the child
 *      pin is never launched for it;
 *
 *   2. a leg that declares ONE file and edits one DIFFERENT file — the same
 *      CARDINALITY, a different PATH — is rejected as well. Without this case
 *      the exact-path comparison is never exercised: case 1 rejects a leg
 *      whose declared set is SHORTER than its changed set, so a runner that
 *      compared only the LENGTHS of the two sets would reject it for the
 *      wrong reason, and dropping the path comparison entirely would still
 *      pass every assertion;
 *
 *   3. a leg that edits exactly what it declares IS accepted and IS launched
 *      — without it, a runner that never launches anything would satisfy
 *      case 1;
 *
 *   4. a SECOND accepted leg, declaring a different file, is accepted and
 *      launched too, so the launch count is observed across two accepted
 *      legs rather than one. A runner that reused its first result, or that
 *      counted its launches wrongly, cannot satisfy a count of one;
 *
 *   5. and a THIRD accepted leg that declares TWO files in the REVERSE of
 *      the order the runner produces them. The order is incidental on both
 *      sides — the contract is about SETS — so this leg is accepted, and a
 *      runner that compared positions would reject it.
 */
import { expect } from 'bun:test';
import {
	_internals,
	AGENTS_REL,
	runMutationLeg,
	SKILL_REL,
} from './mock-restore-kill-criterion';

export interface FileBindingControlOptions {
	/**
	 * The edit an ACCEPTED leg makes to the skill surface. Each battery has
	 * its own: the content battery breaks the mechanism itself, and the
	 * hidden battery hides the limitation paragraph.
	 */
	applySkillEdit: (files: Map<string, string>) => void;
	/** The repo the scratch tree mirrors. */
	repo: string;
}

export function assertFileBindingIsLoadBearing(
	options: FileBindingControlOptions,
): void {
	const { applySkillEdit, repo } = options;
	let launches = 0;
	const realLaunch = _internals.launch;
	_internals.launch = (root: string) => {
		launches += 1;
		return realLaunch(root);
	};
	try {
		// 1 — a leg that declares one file and edits two.
		const twoEdits = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL],
				apply: (files) => {
					applySkillEdit(files);
					// A second, UNDECLARED edit.
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(twoEdits.rejected).not.toBeNull();
		// The ORDER of the changed files is incidental; the SET is not.
		expect([...twoEdits.changed].sort()).toEqual(
			[AGENTS_REL, SKILL_REL].sort(),
		);
		// The pin is never invoked for a rejected leg.
		expect(twoEdits.run).toBeUndefined();
		expect(twoEdits.scratch).toBe('');
		expect(launches).toBe(0);

		// 2 — the same cardinality, a different path.
		const wrongPath = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL],
				apply: (files) => {
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(wrongPath.rejected).not.toBeNull();
		expect([...wrongPath.changed]).toEqual([AGENTS_REL]);
		expect(wrongPath.run).toBeUndefined();
		expect(wrongPath.scratch).toBe('');
		expect(launches).toBe(0);

		// 3 — the positive control: a leg that edits exactly what it declares
		// IS launched. The count is asserted AFTER EVERY accepted leg, so a
		// launcher that stops being observed after the first launch is caught
		// at the second leg rather than going unnoticed.
		const accepted = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL],
				apply: (files) => {
					applySkillEdit(files);
				},
			},
			repo,
		);
		expect(accepted.rejected).toBeNull();
		expect(launches).toBe(1);

		// 4 — a SECOND accepted leg, declaring a different file.
		const acceptedAgain = runMutationLeg(
			{
				expectChangedFiles: [AGENTS_REL],
				apply: (files) => {
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(acceptedAgain.rejected).toBeNull();
		expect(launches).toBe(2);

		// 5 — a THIRD accepted leg that declares TWO files in the REVERSE of
		// the order the runner produces them. The order is incidental on both
		// sides, so this leg is accepted; a runner that compared POSITIONS
		// would reject it.
		const acceptedReversed = runMutationLeg(
			{
				expectChangedFiles: [AGENTS_REL, SKILL_REL],
				apply: (files) => {
					applySkillEdit(files);
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(acceptedReversed.rejected).toBeNull();
		expect(launches).toBe(3);
	} finally {
		_internals.launch = realLaunch;
	}
}
