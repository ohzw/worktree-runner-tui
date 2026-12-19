import {execFile} from 'node:child_process';
import {realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeRow {
	path: string;
	branch: string;
	headSha: string;
	isMain: boolean;
	isExternal: boolean;
	createdAtMs: number | null;
}

function isExternalWorktree(mainWorktreePath: string, worktreePath: string): boolean {
	const relativePath = path.relative(mainWorktreePath, worktreePath);
	return relativePath !== '' && (relativePath === '..' || relativePath.startsWith(`..${path.sep}`));
}

export function parseWorktreeListPorcelain(input: string, mainWorktreePath: string): WorktreeRow[] {
	const trimmed = input.trim();
	if (trimmed.length === 0) {
		return [];
	}

	const rows: WorktreeRow[] = [];
	for (const block of trimmed.split(/\n\s*\n/).filter(Boolean)) {
		const lines = block.split('\n');
		const isBare = lines.includes('bare');
		const isPrunable = lines.some(line => line === 'prunable' || line.startsWith('prunable '));
		const pathLine = lines.find(line => line.startsWith('worktree '));
		const worktreePath = pathLine?.slice('worktree '.length) ?? '';
		if (isBare || isPrunable || worktreePath.length === 0) {
			continue;
		}
		const headLine = lines.find(line => line.startsWith('HEAD '));
		const branchLine = lines.find(line => line.startsWith('branch '));
		const detached = lines.includes('detached');
		const fullRef = branchLine?.slice('branch '.length) ?? '';

		rows.push({
			path: worktreePath,
			branch: branchLine ? fullRef.replace('refs/heads/', '') : detached ? '(detached)' : '(unknown)',
			headSha: headLine?.slice('HEAD '.length) ?? '',
			isMain: worktreePath === mainWorktreePath,
			isExternal: isExternalWorktree(mainWorktreePath, worktreePath),
			createdAtMs: null,
		});
	}
	return rows;
}


export function sortWorktrees(rows: WorktreeRow[], _activePath: string | null): WorktreeRow[] {
	return [...rows].sort((left, right) => {
		if (left.isMain !== right.isMain) {
			return left.isMain ? -1 : 1;
		}

		const leftCreated = left.createdAtMs;
		const rightCreated = right.createdAtMs;
		if (leftCreated === null || rightCreated === null) {
			if (leftCreated !== rightCreated) {
				return leftCreated === null ? 1 : -1;
			}
		} else if (leftCreated !== rightCreated) {
			return leftCreated - rightCreated;
		}

		const branchCompare = left.branch.localeCompare(right.branch);
		return branchCompare !== 0 ? branchCompare : left.path.localeCompare(right.path);
	});
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
	try {
		return await realpath(targetPath);
	} catch {
		return targetPath;
	}
}

async function readWorktreeCreatedAtMs(worktreePath: string): Promise<number | null> {
	try {
		const stats = await stat(worktreePath);
		if (Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0) {
			return stats.birthtimeMs;
		}
		if (Number.isFinite(stats.ctimeMs) && stats.ctimeMs > 0) {
			return stats.ctimeMs;
		}
		return null;
	} catch {
		return null;
	}
}

export async function readWorktrees(cwd: string, mainWorktreePath: string): Promise<WorktreeRow[]> {
	const [{stdout}, canonicalMainPath] = await Promise.all([
		execFileAsync('git', ['worktree', 'list', '--porcelain'], {cwd}),
		resolveCanonicalPath(mainWorktreePath),
	]);
	const rows = parseWorktreeListPorcelain(stdout, canonicalMainPath);
	return Promise.all(rows.map(async row => {
		const canonicalPath = await resolveCanonicalPath(row.path);
		return {
			...row,
			path: canonicalPath,
			isMain: canonicalPath === canonicalMainPath,
			isExternal: isExternalWorktree(canonicalMainPath, canonicalPath),
			createdAtMs: await readWorktreeCreatedAtMs(canonicalPath),
		};
	}));
}

export function toShortPath(mainWorktreePath: string, worktreePath: string): string {
	if (worktreePath === mainWorktreePath) {
		return '.';
	}
	if (worktreePath.startsWith(`${mainWorktreePath}${path.sep}`)) {
		return path.relative(mainWorktreePath, worktreePath);
	}
	return worktreePath;
}
