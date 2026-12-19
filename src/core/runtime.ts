import {execFile, spawn, type ChildProcess} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {loadToolConfig} from './config-lifecycle.js';
import {readWorktrees, sortWorktrees, toShortPath, type WorktreeRow} from './git-worktrees.js';
import {readGitStatusSummary, readBranchCreatedAtMs, readHeadCommitInfo, resolveRepoContext, type UpstreamInfo, type WorkingTreeInfo, type HeadCommitInfo} from './git-metadata.js';
import {readPullRequestInfo, type PullRequestInfo} from './github-metadata.js';
import {readLogs, type LogEntry} from './log-reader.js';
import {getInvalidReason} from './validation.js';
import {getSessionPaths, readSessionRecord, writeSessionRecord, clearSessionRecord, type SessionRecord} from './session-store.js';
import {runCommandToLog, startDetachedCommand} from './command-runner.js';
import {stopSessionWithFallback} from './process-control.js';
import {isProcessGroupAlive, isRecordedSessionAlive, killProcessGroup, killPortOwner, killOrphans, readProcessStartTime} from './posix-process.js';
import {createRuntimeStateActions} from './runtime-state.js';

const execFileAsync = promisify(execFile);
const SHORT_SHA_LENGTH = 8;

export type RowTag = 'main' | 'active' | 'invalid' | 'external' | 'legacy';

export interface AppRow {
	path: string;
	shortPath: string;
	branch: string;
	headSha?: string;
	headCommit?: HeadCommitInfo;
	tags: RowTag[];
	upstream?: UpstreamInfo;
	upstreamUnavailable?: boolean;
	workingTree?: WorkingTreeInfo;
	pullRequest?: PullRequestInfo;
	branchCreatedAtMs?: number;
	invalidReason?: string;
}

export interface AppStatus {
	kind: 'idle' | 'setting-up' | 'starting' | 'running' | 'stopping' | 'error';
	message: string;
}

export type AppLogEntry = LogEntry;

export interface AppModel {
	repoName: string;
	namespace: string;
	rows: AppRow[];
	activePath: string | null;
	activeBranch: string | null;
	status: AppStatus;
	setupAvailable: boolean;
	editorAvailable: boolean;
	logs: AppLogEntry[];
}

export interface AppLogRefresh {
	logs: AppLogEntry[];
	activePath: string | null;
	activeBranch: string | null;
}


export interface AppActions {
	setup: (worktreePath: string) => Promise<AppModel>;
	start: (worktreePath: string) => Promise<AppModel>;
	stop: () => Promise<AppModel>;
	refresh: () => Promise<AppModel>;
	refreshLogs: () => Promise<AppLogRefresh>;
	openEditor: (worktreePath: string) => Promise<AppModel>;
	openPullRequest: (worktreePath: string) => Promise<AppModel>;
	deleteWorktree: (worktreePath: string) => Promise<AppModel>;
}


function shortenSha(headSha: string): string {
	return headSha.slice(0, SHORT_SHA_LENGTH);
}

async function readRowMetadata(
	worktreePath: string,
	branch: string,
): Promise<Pick<AppRow, 'upstream' | 'upstreamUnavailable' | 'workingTree' | 'pullRequest' | 'branchCreatedAtMs' | 'headCommit'>> {
	const [statusSummary, pullRequest, branchCreatedAtMs, headCommit] = await Promise.all([
		readGitStatusSummary(worktreePath),
		readPullRequestInfo(worktreePath, branch),
		readBranchCreatedAtMs(worktreePath, branch),
		readHeadCommitInfo(worktreePath),
	]);
	return {
		upstream: statusSummary.upstream,
		upstreamUnavailable: statusSummary.upstreamUnavailable,
		workingTree: statusSummary.workingTree,
		pullRequest,
		branchCreatedAtMs: branchCreatedAtMs ?? undefined,
		headCommit: headCommit ?? undefined,
	};
}

export function toAppRow(
	mainWorktreePath: string,
	worktree: WorktreeRow,
	activePath: string | null,
	invalidReason: string | null,
	metadata: Pick<AppRow, 'upstream' | 'upstreamUnavailable' | 'workingTree' | 'pullRequest' | 'branchCreatedAtMs' | 'headCommit'>,
): AppRow {
	const tags: RowTag[] = [];
	if (worktree.isMain) {
		tags.push('main');
	}
	if (activePath === worktree.path) {
		tags.push('active');
	}
	if (worktree.isExternal) {
		tags.push('external');
	}
	if (invalidReason) {
		tags.push('invalid');
	}

	return {
		path: worktree.path,
		shortPath: toShortPath(mainWorktreePath, worktree.path),
		branch: worktree.branch,
		headSha: shortenSha(worktree.headSha),
		tags,
		upstream: metadata.upstream,
		upstreamUnavailable: metadata.upstreamUnavailable,
		workingTree: metadata.workingTree,
		pullRequest: metadata.pullRequest,
		branchCreatedAtMs: metadata.branchCreatedAtMs,
		headCommit: metadata.headCommit,
		invalidReason: invalidReason ?? undefined,
	};
}

async function buildRows(
	mainWorktreePath: string,
	workspaceRoot: string,
	activePath: string | null,
	requiredFiles: string[],
): Promise<AppRow[]> {
	const worktrees = sortWorktrees(await readWorktrees(workspaceRoot, mainWorktreePath), activePath);
	const rows = await Promise.all(
		worktrees.map(async worktree => {
			const [invalidReason, metadata] = await Promise.all([
				getInvalidReason(worktree.path, requiredFiles),
				readRowMetadata(worktree.path, worktree.branch),
			]);

			return toAppRow(mainWorktreePath, worktree, activePath, invalidReason, metadata);
		}),
	);
	return rows;
}

async function stopRecordedSession(
	pgid: number,
	ports: number[],
	orphanMatchers: string[],
): Promise<void> {
	const stopped = await stopSessionWithFallback(
		{pgid, ports, orphanMatchers},
		{
			killProcessGroup,
			killPortOwner,
			killOrphans,
			isSessionAlive: isProcessGroupAlive,
		},
	);
	if (!stopped) {
		throw new Error(`Failed to stop existing session pgid=${pgid}`);
	}
}

function sessionCleanupPorts(active: SessionRecord, configuredPorts: number[]): number[] {
	const recordedPorts = active.ports ?? (active.port > 0 ? [active.port] : []);
	return [...new Set([...recordedPorts, ...configuredPorts])].filter(port => port > 0);
}
async function launchDetachedCommand(command: string[], cwd: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const finalize = (callback: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			callback();
		};
		let child: ChildProcess;
		try {
			child = spawn(command[0]!, command.slice(1), {cwd, detached: true, stdio: 'ignore'});
		} catch (error) {
			finalize(() => reject(error));
			return;
		}
		child.once('error', error => {
			finalize(() => reject(error));
		});
		child.once('spawn', () => {
			finalize(() => {
				child.unref();
				resolve();
			});
		});
	});
}

function getBrowserOpenCommand(url: string): string[] {
	switch (process.platform) {
		case 'darwin':
			return ['open', url];
		case 'win32':
			return ['cmd', '/c', 'start', '', url];
		default:
			return ['xdg-open', url];
	}
}

async function readSelectedWorktree(
	workspaceRoot: string,
	mainWorktreePath: string,
	worktreePath: string,
): Promise<WorktreeRow | null> {
	const rows = await readWorktrees(workspaceRoot, mainWorktreePath);
	return rows.find(row => row.path === worktreePath) ?? null;
}

export async function buildInitialModel(cwd: string): Promise<AppModel> {
	const {workspaceRoot, mainWorktreePath, gitCommonDir} = await resolveRepoContext(cwd);
	const config = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
	const paths = getSessionPaths(gitCommonDir, config.namespace);
	const active = await readSessionRecord(paths, {
		isSessionAlive: (pgid, record) => isRecordedSessionAlive(pgid, {pid: record?.pid, expectedStartTime: record?.processStartedAt}),
	});
	return {
		repoName: path.basename(mainWorktreePath),
		namespace: config.namespace,
		rows: await buildRows(mainWorktreePath, workspaceRoot, active?.worktreePath ?? null, config.requiredFiles),
		activePath: active?.worktreePath ?? null,
		activeBranch: active?.branch ?? null,
		status: active ? {kind: 'running', message: `Active: ${active.branch}`} : {kind: 'idle', message: 'ready'},
		setupAvailable: config.setupCommand !== undefined,
		editorAvailable: config.editorCommand !== undefined,
		logs: await readLogs(paths.logsDir, active?.logPath ?? null),
	};
}

export async function buildActions(cwd: string): Promise<AppActions> {
	const {workspaceRoot, gitCommonDir, mainWorktreePath} = await resolveRepoContext(cwd);
	let config = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
	let paths = getSessionPaths(gitCommonDir, config.namespace);
	const reloadConfig = async () => {
		config = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
		paths = getSessionPaths(gitCommonDir, config.namespace);
	};
	return createRuntimeStateActions({
		config,
		paths,
		getConfig: () => config,
		getPaths: () => paths,
		workspaceRoot: mainWorktreePath,
		adapter: {
			refresh: async () => {
				await reloadConfig();
				return buildInitialModel(cwd);
			},
			readActive: async () => readSessionRecord(paths, {
				isSessionAlive: (pgid, record) => isRecordedSessionAlive(pgid, {pid: record?.pid, expectedStartTime: record?.processStartedAt}),
			}),
			readLogs: async logPath => readLogs(paths.logsDir, logPath),
			readWorktreeBranch: async worktreePath => {
				const selected = await readSelectedWorktree(workspaceRoot, mainWorktreePath, worktreePath);
				if (!selected) {
					throw new Error(`Worktree disappeared: ${worktreePath}`);
				}
				return selected.branch;
			},
			getInvalidReason: async worktreePath => getInvalidReason(worktreePath, config.requiredFiles),
			runSetup: async input => runCommandToLog({...input, workspaceRoot: mainWorktreePath}),
			startCommand: async input => {
				const started = await startDetachedCommand(input);
				const processStartedAt = await readProcessStartTime(started.pid);
				return processStartedAt === null ? started : {...started, processStartedAt};
			},
			stopSession: async active => stopRecordedSession(active.pgid, sessionCleanupPorts(active, config.ports), config.orphanMatchers),
			clearSession: async () => clearSessionRecord(paths),
			writeSession: async record => writeSessionRecord(paths, record),
			openEditor: async worktreePath => {
				const selected = await readSelectedWorktree(workspaceRoot, mainWorktreePath, worktreePath);
				if (!selected) {
					return {kind: 'idle', message: 'worktree no longer exists'};
				}
				if (config.editorCommand === undefined) {
					return {kind: 'idle', message: 'editor command is not configured'};
				}
				await launchDetachedCommand([...config.editorCommand, worktreePath], worktreePath);
				return {kind: 'idle', message: `opened editor for ${selected.branch}`};
			},
			openPullRequest: async worktreePath => {
				const selected = await readSelectedWorktree(workspaceRoot, mainWorktreePath, worktreePath);
				if (!selected) {
					return {kind: 'idle', message: 'worktree no longer exists'};
				}
				const pullRequest = await readPullRequestInfo(worktreePath, selected.branch);
				if (pullRequest.kind === 'none') {
					return {kind: 'idle', message: `no pull request found for ${selected.branch}`};
				}
				if (pullRequest.kind === 'unavailable') {
					return {kind: 'idle', message: `pull request metadata unavailable for ${selected.branch}`};
				}
				await launchDetachedCommand(getBrowserOpenCommand(pullRequest.url), worktreePath);
				return {kind: 'idle', message: `opened pull request #${pullRequest.number} for ${selected.branch}`};
			},
			deleteWorktree: async worktreePath => {
				const selected = await readSelectedWorktree(workspaceRoot, mainWorktreePath, worktreePath);
				if (!selected) {
					return {kind: 'idle', message: 'worktree no longer exists'};
				}
				if (selected.isMain) {
					return {kind: 'idle', message: 'cannot delete the main worktree'};
				}
				const active = await readSessionRecord(paths, {
					isSessionAlive: (pgid, record) => isRecordedSessionAlive(pgid, {pid: record?.pid, expectedStartTime: record?.processStartedAt}),
				});
				if (active?.worktreePath === worktreePath) {
					await stopRecordedSession(active.pgid, sessionCleanupPorts(active, config.ports), config.orphanMatchers);
					await clearSessionRecord(paths);
				}
				await execFileAsync('git', ['worktree', 'remove', worktreePath], {cwd: workspaceRoot});
				return {kind: 'idle', message: `deleted ${selected.branch}`};
			},
			nowIso: () => new Date().toISOString(),
		},
	});
}
