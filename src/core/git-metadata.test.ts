import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {readBranchCreatedAtMs, resolveRepoContext} from './git-metadata.js';

function initGitRepo(root: string): void {
	execFileSync('git', ['init'], {cwd: root});
	execFileSync('git', ['config', 'user.email', 'wctui@example.invalid'], {cwd: root});
	execFileSync('git', ['config', 'user.name', 'wctui test'], {cwd: root});
	writeFileSync(path.join(root, 'README.md'), 'test repo\n');
	execFileSync('git', ['add', 'README.md'], {cwd: root});
	execFileSync('git', ['commit', '-m', 'initial'], {cwd: root});
}

describe('resolveRepoContext', () => {
	it('resolves gitCommonDir and mainWorktreePath accurately from nested subdirectories', async () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'wtr-git-meta-subdir-')));
		initGitRepo(root);
		const nested = path.join(root, 'packages', 'app', 'src');
		mkdirSync(nested, {recursive: true});

		const context = await resolveRepoContext(nested);

		expect(context).toEqual({
			workspaceRoot: root,
			mainWorktreePath: root,
			gitCommonDir: path.join(root, '.git'),
		});
	});

	it('resolves mainWorktreePath and gitCommonDir from a linked worktree subdirectory', async () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'wtr-git-meta-linked-')));
		initGitRepo(root);
		const worktreePath = path.join(root, '.worktrees', 'feat-sub');
		execFileSync('git', ['worktree', 'add', '-b', 'feat/sub', worktreePath], {cwd: root});
		const nestedWorktreeDir = path.join(worktreePath, 'a', 'b');
		mkdirSync(nestedWorktreeDir, {recursive: true});

		const context = await resolveRepoContext(nestedWorktreeDir);

		expect(context).toEqual({
			workspaceRoot: realpathSync(worktreePath),
			mainWorktreePath: root,
			gitCommonDir: path.join(root, '.git'),
		});
	});
});

describe('readBranchCreatedAtMs', () => {
	it('returns branch creation timestamp and null for detached pseudo-branch names', async () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'wtr-git-meta-reflog-')));
		initGitRepo(root);
		const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();

		const timestamp = await readBranchCreatedAtMs(root, branch);
		expect(typeof timestamp).toBe('number');
		expect(Number.isFinite(timestamp)).toBe(true);
		await expect(readBranchCreatedAtMs(root, '(detached)')).resolves.toBeNull();
	});
});
