/**
 * The mutation batteries' file-binding control, shared by both battery files.
 *
 * The runner's file-binding check is what keeps a leg honest: a leg that
 * edits a file it does not declare must be REJECTED, and the child pin must
 * not be launched for it. This helper exercises that check through the runner
 * itself, in TWELVE cases — and each of them exists because the case before it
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
 *   3. a leg that declares TWO files and edits ONE is rejected: the binding
 *      is EQUALITY of the two sets, so an unused declaration is as wrong as
 *      an undeclared edit;
 *
 *   4. a leg that declares TWO files and edits two DIFFERENT ones — with the
 *      SAME sorted first path — is rejected. Case 2 has one path on each
 *      side, so a runner that compared the first sorted path and nothing else
 *      would accept it;
 *
 *   4b. a leg whose two sets share their LAST sorted path, and differ in the
 *      first, is rejected too: a comparator that looked at either end of the
 *      sorted sets would accept it;
 *
 *   4c. a leg whose declaration differs from the edited path only in CASE is
 *      rejected: the binding is EXACT, so a comparator that lowercased both
 *      sides would accept it;
 *
 *   4d. a leg that DECLARES a path that does not exist, while another file is
 *      edited, is rejected: the two sets differ, and no child starts;
 *
 *   4e. a leg whose changed path did not exist BEFORE the edit, against a
 *      declaration of a different file, is rejected: the two sets differ, and
 *      no child starts;
 *
 *   5. a leg that changes a file and then RESTORES its exact original content
 *      is rejected, and its changed set is EMPTY: the binding is against the
 *      FINAL content, so a change that leaves nothing behind changes
 *      nothing;
 *
 *   6. a leg that edits exactly what it declares IS accepted and IS launched
 *      — without it, a runner that never launches anything would satisfy
 *      case 1. Its CHANGED set and its SCRATCH tree are asserted as well: a
 *      runner that dropped the changed set, or that handed back an empty
 *      scratch tree, would still accept the leg and still launch it;
 *
 *   7. a SECOND accepted leg, declaring a different file, is accepted and
 *      launched too, so the launch count is observed across two accepted
 *      legs rather than one;
 *
 *   8. and a THIRD accepted leg that declares TWO files in the REVERSE of the
 *      order the runner produces them. The order is incidental on both sides
 *      — the contract is about SETS — so this leg is accepted, and a runner
 *      that compared positions would reject it.
 *
 * The launches are counted through the launch seam AND at the seam below it,
 * so a runner that reaches the child through either is seen. A runner that
 * calls the imported spawn DIRECTLY reaches the child without passing either
 * counter, and is NOT observed: that is the limit of this observation, and it
 * is stated rather than papered over.
 */
import { expect } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	_internals,
	AGENTS_REL,
	FRAGMENT_REL,
	runMutationLeg,
	SKILL_REL,
} from './mock-restore-kill-criterion';
import { removeTreeWithRetry } from './tmpdir';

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
	let childStarts = 0;
	// Every scratch tree THIS control builds is removed at the end, even when
	// an assertion above throws: the trees live in the OS temp root, and the
	// batteries' own cleanup removes THEIR tree, not these.
	const scratchTrees: string[] = [];
	const realLaunch = _internals.launch;
	const realSpawn = _internals.spawn;
	// The root the child was launched in, per launch. A runner that launched
	// the child in one tree and REPORTED another would still accept the leg,
	// still launch it, and still report the right changed set — so the
	// reported scratch is checked against the root the child really ran in.
	const launchRoots: string[] = [];
	const launchStatuses: (number | null)[] = [];
	_internals.launch = (root: string) => {
		launches += 1;
		launchRoots.push(root);
		const run = realLaunch(root);
		launchStatuses.push(run.status);
		// Each launch returns a DISTINCT sentinel, so a leg that is accepted
		// but whose RESULT is discarded can be told apart from a leg that
		// was never launched at all.
		return { ...run, output: `sentinel-${launches}` };
	};
	const spawnCwds: (string | undefined)[] = [];
	_internals.spawn = (command, args, spawnOptions) => {
		childStarts += 1;
		spawnCwds.push(spawnOptions.cwd);
		return realSpawn(command, args, spawnOptions);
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
		expect(childStarts).toBe(0);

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
		expect(childStarts).toBe(0);

		// 3 — an UNUSED declaration: the binding is equality, not containment.
		const declaredSuper = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL, AGENTS_REL],
				apply: (files) => {
					applySkillEdit(files);
				},
			},
			repo,
		);
		expect(declaredSuper.rejected).not.toBeNull();
		expect([...declaredSuper.changed]).toEqual([SKILL_REL]);
		expect(declaredSuper.run).toBeUndefined();
		expect(declaredSuper.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 4 — two paths on each side, with the SAME sorted first path: only a
		// comparison of the whole SET can reject it.
		const firstPathOnly = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL, AGENTS_REL],
				apply: (files) => {
					applySkillEdit(files);
					files.set(FRAGMENT_REL, `${files.get(FRAGMENT_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(firstPathOnly.rejected).not.toBeNull();
		expect([...firstPathOnly.changed].sort()).toEqual(
			[FRAGMENT_REL, SKILL_REL].sort(),
		);
		expect(firstPathOnly.run).toBeUndefined();
		expect(firstPathOnly.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 4b — the SAME last path, a different first path: a comparator that
		// looked at the first sorted path and one that looked at the last would
		// both accept this leg, so only a comparison of the whole set rejects it.
		const lastPathOnly = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL, FRAGMENT_REL],
				apply: (files) => {
					// AGENTS and the FRAGMENT are edited; the leg DECLARES the
					// SKILL and the FRAGMENT - so the two sets share their LAST
					// sorted path and differ in the first.
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
					files.set(FRAGMENT_REL, `${files.get(FRAGMENT_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(lastPathOnly.rejected).not.toBeNull();
		expect([...lastPathOnly.changed].sort()).toEqual(
			[AGENTS_REL, FRAGMENT_REL].sort(),
		);
		expect(lastPathOnly.run).toBeUndefined();
		expect(lastPathOnly.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 4c — a declaration that differs only in CASE. The binding is EXACT:
		// 'agents.md' is not the path the leg edited, and a comparator that
		// lowercased both sides would accept it.
		const wrongCase = runMutationLeg(
			{
				expectChangedFiles: [AGENTS_REL.toLowerCase()],
				apply: (files) => {
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(wrongCase.rejected).not.toBeNull();
		expect([...wrongCase.changed]).toEqual([AGENTS_REL]);
		expect(wrongCase.run).toBeUndefined();
		expect(wrongCase.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 4d — a declaration naming a path that DOES NOT EXIST, while
		// another file is edited. The declared set and the changed set differ,
		// so the leg is rejected and no child starts.
		const missingDeclared = runMutationLeg(
			{
				expectChangedFiles: ['docs/pending/a-file-that-does-not-exist.md'],
				apply: (files) => {
					files.set(AGENTS_REL, `${files.get(AGENTS_REL) ?? ''} `);
				},
			},
			repo,
		);
		expect(missingDeclared.rejected).not.toBeNull();
		expect(missingDeclared.run).toBeUndefined();
		expect(missingDeclared.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 4e — a changed path that did NOT EXIST before the edit, against a
		// declaration of a different file. Again the two sets differ, so the
		// leg is rejected and no child starts.
		const missingChanged = runMutationLeg(
			{
				expectChangedFiles: [AGENTS_REL],
				apply: (files) => {
					files.set('docs/pending/a-file-that-does-not-exist.md', 'new');
				},
			},
			repo,
		);
		expect(missingChanged.rejected).not.toBeNull();
		expect(missingChanged.run).toBeUndefined();
		expect(missingChanged.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 5 — a change that leaves nothing behind changes nothing.
		const reverted = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL],
				apply: (files) => {
					const original = files.get(SKILL_REL) ?? '';
					files.set(SKILL_REL, `${original} `);
					files.set(SKILL_REL, original);
				},
			},
			repo,
		);
		expect(reverted.rejected).not.toBeNull();
		expect([...reverted.changed]).toEqual([]);
		expect(reverted.run).toBeUndefined();
		expect(reverted.scratch).toBe('');
		expect(launches).toBe(0);
		expect(childStarts).toBe(0);

		// 6 — the positive control: a leg that edits exactly what it declares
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
		// The accepted leg's CHANGED set is asserted too: a runner that
		// dropped it would still accept the leg and still launch it.
		expect([...accepted.changed].sort()).toEqual([SKILL_REL]);
		// And its SCRATCH TREE: a runner that handed back an empty scratch
		// would still accept the leg, still launch it, and still report the
		// changed set.
		expect(accepted.scratch).not.toBe('');
		// And it is the tree the child really ran in.
		expect(accepted.scratch).toBe(launchRoots[launches - 1]);
		// The child's EXIT STATUS is reported, not discarded: the control
		// does not own what the mutation broke, so it checks that the status
		// came back at all.
		expect(accepted.run?.status).toBe(launchStatuses[launches - 1]);
		scratchTrees.push(accepted.scratch);
		expect(launches).toBe(1);
		expect(childStarts).toBe(1);
		expect(accepted.run?.output).toBe('sentinel-1');

		// 7 — a SECOND accepted leg, declaring a different file.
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
		// The accepted leg's CHANGED set is asserted too: a runner that
		// dropped it would still accept the leg and still launch it.
		expect([...acceptedAgain.changed].sort()).toEqual([AGENTS_REL]);
		expect(acceptedAgain.scratch).not.toBe('');
		expect(acceptedAgain.scratch).toBe(launchRoots[launches - 1]);
		expect(acceptedAgain.run?.status).toBe(launchStatuses[launches - 1]);
		scratchTrees.push(acceptedAgain.scratch);
		expect(launches).toBe(2);
		expect(childStarts).toBe(2);
		expect(acceptedAgain.run?.output).toBe('sentinel-2');

		// 8 — a THIRD accepted leg that declares TWO files in the REVERSE of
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
		// The accepted leg's CHANGED set is asserted too: a runner that
		// dropped it would still accept the leg and still launch it.
		expect([...acceptedReversed.changed].sort()).toEqual(
			[AGENTS_REL, SKILL_REL].sort(),
		);
		// The accepted leg's SCRATCH TREE is asserted too: a runner that
		// returned an empty scratch would still have launched the child, and
		// the changed set and the sentinel would both look right.
		expect(acceptedReversed.scratch).not.toBe('');
		expect(acceptedReversed.scratch).toBe(launchRoots[launches - 1]);
		expect(acceptedReversed.run?.status).toBe(launchStatuses[launches - 1]);
		scratchTrees.push(acceptedReversed.scratch);
		expect(launches).toBe(3);
		expect(childStarts).toBe(3);
		expect(acceptedReversed.run?.output).toBe('sentinel-3');
	} finally {
		_internals.launch = realLaunch;
		_internals.spawn = realSpawn;
		for (const tree of scratchTrees) {
			removeTreeWithRetry(tree);
		}
		// Every tree this control built is GONE, and every child was spawned
		// in the root it was launched in. A runner that left the last tree
		// behind, or spawned the child somewhere else, would satisfy every
		// other assertion here.
		for (const tree of scratchTrees) {
			expect(existsSync(tree)).toBe(false);
		}
		spawnCwds.forEach((cwd, index) => {
			expect(cwd).toBe(launchRoots[index]);
		});
	}
}
