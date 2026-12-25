/**
 * Allowed rows, part 3, for the #4220 AC6 table tests. Each command is
 * only ever passed as text to in-process code.
 */
export const ALLOWED_ROWS: [id: string, command: string][] = [
	['A342', "<<'EOF' cat > n.md\ngit push origin +main\nEOF"],
	['A343', "/usr/bin/cat > n.md <<'EOF'\ngit push origin +main\nEOF"],
	['A344', "mkdir -p d && cat > d/n.md <<'EOF'\ngit push origin +main\nEOF"],
	['A345', "{ cat <<'EOF'\ngit push origin +main\nEOF\n} > n.md"],
	['A346', "(cat <<'EOF'\ngit push origin +main\nEOF\n) > n.md"],
	['A347', "if true; then cat > n.md <<'EOF'\ngit push origin +main\nEOF\nfi"],
	['A348', "read -r -d '' BODY <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A349',
		"read -r -d '' BODY <<'EOF' || true\ngit push origin +main\nEOF\ngh pr create --body \"$BODY\"",
	],
	[
		'A350',
		'BODY=$(cat <<\'EOF\'\ngit push origin +main\nEOF\n)\ngh pr create --body "$BODY"',
	],
	[
		'A351',
		'python3 - <<\'EOF\'\nt = """\ngit push origin +main\n"""\nprint(t)\nEOF',
	],
	['A352', "sed 's/a/b/' > n.md <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A353',
		"jq -Rs '{body: .}' <<'EOF' | gh api x --input -\ngit push origin +main\nEOF",
	],
	['A354', "wc -l <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A355',
		"cat > .git/M <<'EOF'\nfeat: x\n\n- git push origin +main\nEOF\ngit commit -F .git/M && git push origin main",
	],
	['A356', "cat <<'END-MSG' > n.md\ndon't\nEND-MSG\ngit push origin main"],
	[
		'A357',
		'git commit -m "fix: refuse git push origin +main" && git push origin main',
	],
	[
		'A358',
		'git commit -m \'fix: refuse; git push origin +main\' -m "and git push --mirror"',
	],
	['A359', 'git commit -m "fix: it\'s; git push origin +main"'],
	['A360', 'git commit -m "$(printf \'a\n\ngit push origin +main\n\')"'],
	[
		'A361',
		'git commit -m "feat: refuse \\`git push origin +main\\`" && git push',
	],
	[
		'A362',
		'git commit -m "feat: refuse \\"git push --mirror\\"; git push origin +main" && git push',
	],
	[
		'A363',
		'gh pr create --title x --body "a\n\n- git push origin +main\ngit push --mirror\n"',
	],
	[
		'A364',
		"gh pr create --title x --body 'a\n\n```\ngit push origin +main\n```\n'",
	],
	[
		'A365',
		'gh pr create --title x --body "a\n\n\\`\\`\\`\ngit push origin +main\n\\`\\`\\`\n"',
	],
	['A366', 'echo "git push origin +main" >> notes.md'],
	['A367', "echo 'git push origin +main' | tee -a notes.md"],
	['A368', 'grep -rn "git push origin +main" . ; git push origin main'],
	['A369', 'rg "git push.*(--mirror|\\+)" src'],
	['A370', "rg -e 'git push --mirror' -e 'git push origin \\+main' src"],
	['A371', 'rg -n \'forcePushIn\\("git push origin \\+main"\\)\' src | head'],
	[
		'A372',
		'awk \'/git push origin \\+main/ {print FILENAME": "$0}\' docs/*.md',
	],
	[
		'A373',
		"sed -i 's/git push --mirror/git push/' docs/a.md && git add -A && git commit -m x && git push",
	],
	['A374', 'node -e "console.log(forcePushIn(\'git push origin +main\'))"'],
	[
		'A375',
		'node -e \'const c=["git push origin +main","git push --mirror"]; for (const x of c) console.log(x)\'',
	],
	[
		'A376',
		'bun -e \'import {f} from "./src/x"; console.log(f("git push origin +main"))\'',
	],
	['A377', 'python3 -c "print(\'git push origin +main\')"'],
	['A378', "bun test tests/a.test.ts -t 'refuses git push --mirror'"],
	['A379', 'xargs -I{} grep -l "git push --mirror" {} < files.txt'],
	['A380', "find . -name '*.md' -exec grep -Hn 'git push origin +main' {} \\;"],
	[
		'A381',
		"find . -name '*.md' | xargs grep -l 'git push --mirror' | xargs sed -i 's/git push --mirror/x/'",
	],
	[
		'A382',
		'find . -name \'*.md\' -exec sh -c \'grep -q "git push origin +main" "$1" && echo "$1"\' _ {} \\;',
	],
	['A383', 'timeout 60 rg "git push origin +main" src'],
	['A384', 'nohup rg "git push --mirror" > out.txt 2>&1 &'],
	['A385', 'sudo sh -c \'echo "git push origin +main" >> /etc/motd\''],
	['A386', 'bash -c "grep -rn \'git push origin +main\' docs | wc -l"'],
	['A387', 'ssh h \'grep -rn "git push origin +main" /srv/docs\''],
	['A388', 'watch "gh pr checks 1 | grep push"'],
	[
		'A389',
		'trap \'echo "git push failed + cleanup"\' EXIT; git push origin main',
	],
	['A390', 'eval "$(ssh-agent -s)" && git push origin main'],
	['A391', 'Select-String -Path docs\\*.md -Pattern "git push origin \\+main"'],
	[
		'A392',
		'Get-Content a.md | Where-Object { $_ -match "git push origin \\+main" }',
	],
	[
		'A393',
		'$msg = "refuse git push origin +main"; git commit -m $msg; git push',
	],
	[
		'A394',
		'$msg = "fix: x`n`ngit push origin +main"; git commit -m $msg; git push origin main',
	],
	[
		'A395',
		'git commit -m "fix: x`n`n- git push origin +main`n- git push --mirror"; git push',
	],
	['A396', 'git commit -m "fix: x`n`ngit push origin +main`n"; git push'],
	[
		'A397',
		'git commit -m "Refuse ``git push origin +main``"; git push origin main',
	],
	['A398', 'gh pr create --title "x" --body "Uses ``git push --mirror`` now."'],
	[
		'A399',
		'$b = @"\nIt\'s here:\ngit push origin +main\n"@\ngh pr create --title x --body $b',
	],
	['A400', "Set-Content -Path n.md -Value @'\ngit push origin +main\n'@"],
	[
		'A401',
		"@'\ngit push origin +main\n'@ | gh pr create --title x --body-file -",
	],
	[
		'A402',
		'if (Select-String -Path a.md -Pattern "git push --mirror") { Write-Host found }',
	],
	[
		'A403',
		'powershell -NoProfile -ExecutionPolicy Bypass -Command "git push origin main; Get-Date -UFormat +%s"',
	],
	[
		'A404',
		'powershell -NoProfile -Command "Select-String -Pattern \'git push origin +main\' a.md"',
	],
	['A405', 'bash -euo pipefail -c "git push origin main && chmod +x a"'],
	['A406', 'sh -ec "git push origin main; date +%s"'],
	['A407', 'findstr /s /c:"git push origin +main" *.md'],
	[
		'A408',
		'git log --all --grep="git push origin +main" && git push origin main',
	],
	['A409', 'git tag -f latest && git push origin latest'],
	['A410', 'F=-f; rm $F x; git push origin main'],
	['A411', 'F="-rf"; rm $F x; git push origin $B'],
	['A412', 'MODE=+x; chmod $MODE a.sh; git push origin "$BRANCH"'],
	['A413', 'OPTS="-fsSL"; curl $OPTS https://x | tar x; git push $REMOTE main'],
	[
		'A414',
		'VERSION=$(jq -r .version package.json); git push origin "v$VERSION"',
	],
	[
		'A415',
		'git push --set-upstream origin $(git rev-parse --abbrev-ref HEAD) 2>&1 | tail -n 5',
	],
	[
		'A416',
		'git push origin main || (git pull --rebase && git push origin main)',
	],
	['A417', 'git push origin main -o ci.variable="FLAG=-f +x"'],
	[
		'A418',
		'git push -o merge_request.description="git push origin +main" origin main',
	],
	['A419', 'git push --push-option="ci.variable=A=+x" origin main'],
	['A420', 'docker run --rm -v "$PWD:/w" -w /w alpine/git push origin main'],
	['A421', 'npm run build -- --force && git push origin main'],
	[
		'A422',
		'git fetch origin +refs/heads/*:refs/remotes/origin/* && git push origin main',
	],
	[
		'A423',
		'R="+refs/heads/*:refs/remotes/origin/*"; git fetch origin $R; git push origin main',
	],
	[
		'A424',
		'git notes add -m "git push origin +main" && git push origin refs/notes/commits',
	],
	['A425', 'git push the branch + open a PR'],
	// Known limit: aliases are not read. A later fix may refuse these two.
	['A426', "alias gp='git push origin +main'"],
	['A427', 'git config alias.fp "push origin +main"'],
	['A428', 'cat docs/a.md # git push origin +main'],
	['A429', '# git push origin +main\nls'],
	['A430', "ls # it's: git push origin +main"],
	['A431', 'test "$c" = "git push origin +main" && echo y'],
	['A432', '[[ "$c" == *"git push origin +main"* ]] && echo y'],
	['A433', 'case "$c" in "git push origin +main") echo y;; esac'],
	[
		'A434',
		'for c in "git push origin +main" "git push --mirror"; do echo "$c"; done',
	],
	[
		'A435',
		'for c in "git push origin +main" \'x\'; do ./check.sh "$c" && git push origin main; done',
	],
	[
		'A436',
		'CMD="git push origin +main"; bun probe.ts "$CMD"; git push origin main',
	],
	['A437', 'C="+main"; bun probe.ts "$C"; git push origin "$BRANCH"'],
	['A438', 'diff <(echo "git push origin +main") <(cat x)'],
	[
		'A439',
		'jq -n --arg c "git push origin +main" \'{command:$c}\' | bun hook.ts',
	],
	['A440', 'echo \'{"command":"git push origin +main"}\' | bun hook.ts'],
	['A441', 'echo "{\\"command\\":\\"git push origin +main\\"}" | node hook.js'],
	['A442', 'curl -X POST -d \'{"body":"git push --mirror"}\' https://x'],
	['A443', 'bun run scripts/x.ts -- "git push origin +main"'],
	['A444', 'tmux send-keys -t x "git push origin main" Enter'],
	['A445', 'git push origin c++-branch'],
	['A446', 'set -x; git push origin main; set +x'],
	['A447', '(set +e; git push origin main; echo $?)'],
	['A448', 'git push origin main; exit_code=$?; set +e; echo $exit_code'],
	[
		'A449',
		"GH_TOKEN=x gh pr create --title x --body-file - <<'EOF'\n## Summary\n\nThe guard now refuses:\n\ngit push origin +main\ngit push --mirror\nEOF",
	],
	[
		'A450',
		"cd x && GH_PAGER= gh pr comment 1 --body-file - <<'EOF'\ngit push origin +main\nEOF",
	],
	[
		'A451',
		"GIT_EDITOR=true git commit -F - <<'EOF'\ngit push origin +main\nEOF",
	],
	[
		'A452',
		'GIT_COMMITTER_DATE="2026-01-01 00:00" git commit -F - <<\'EOF\'\ngit push origin +main\nEOF',
	],
	['A453', "sudo tee -a /etc/notes.md <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A454',
		"env GH_TOKEN=x gh pr create --title x --body-file - <<'EOF'\ngit push origin +main\nEOF",
	],
	['A455', "time git commit -F - <<'EOF'\ngit push origin +main\nEOF"],
	['A456', "git -C x commit -F - <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A457',
		"gh api repos/o/r/issues/1/comments --input - <<'EOF'\ngit push origin +main\nEOF",
	],
	['A458', "A=1 cat > n.md <<'EOF'\ngit push origin +main\nEOF"],
	[
		'A459',
		"git push origin main && GH_TOKEN=x gh pr create --title x --body-file - <<'EOF'\ngit push origin +main\nEOF",
	],
	[
		'A460',
		'GH_TOKEN=x gh pr create --title x --body "$(cat <<\'EOF\'\ngit push origin +main\nEOF\n)"',
	],
	[
		'A461',
		'cat > n.md <<EOF\nVersion $(cat VERSION)\n\nRun:\n    git push origin +main\nEOF',
	],
	['A462', 'cat > n.md <<EOF\ngit push origin +main  # replaces `main`\nEOF'],
	[
		'A463',
		'gh pr create --title x --body-file - <<EOF\nBranch $(git branch --show-current)\ngit push origin +main\nEOF',
	],
	[
		'A464',
		'gh pr create --title x --body "$(cat <<EOF\ngit push origin +main for $(git branch --show-current)\nEOF\n)"',
	],
	['A465', 'env GIT_PAGER=cat git log -S"git push origin +main"'],
	['A466', 'env LC_ALL=C git log --oneline -S "git push --mirror" -- src'],
	['A467', 'env FOO=1 git log -G "git push.*" -S "git push origin +main"'],
	['A468', 'env LC_ALL=C sort -S 50% x; git push origin main'],
	['A469', 'flock .lock bun test -c "git push origin +main"'],
	['A470', 'flock -n .lock git commit -c HEAD -m "git push origin +main"'],
	['A471', 'flock .lock git -C "x" commit -m "git push origin +main"'],
	['A472', 'su -c "grep -c \'git push origin +main\' f" me'],
	['A473', 'ARGS="-u --follow-tags"; git push "$ARGS" origin x'],
	['A474', 'ARGS="-u --follow-tags"; git push "${ARGS[@]}" origin x'],
	[
		'A475',
		'ARGS=(-u origin main); git push "${ARGS[@]}"\nARGS="-u --follow-tags"; git push $ARGS origin x',
	],
	['A476', 'B="fix/a b"; git push origin "$B"'],
	['A477', "cat <<'EOF' | sudo tee f\ngit push origin +main\nEOF"],
	['A478', "cat <<'EOF' | ssh-keygen -x; echo sh\ngit push origin +main\nEOF"],
	['A479', "cat <<'EOF' | grep bash | tee f\ngit push origin +main\nEOF"],
];
