import {execFile, spawn, type ChildProcess} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import type {ToolConfig} from './config.js';
import {loadToolConfig} from './config-lifecycle.js';
import {readWorktrees, sortWorktrees, toShortPath, type WorktreeRow} from './git-worktrees.js';
import {readGitStatusSummary, readBranchCreatedAtMs, readHeadCommitInfo, resolveRepoContext, type UpstreamInfo, type WorkingTreeInfo, type HeadCommitInfo} from './git-metadata.js';
import {readGitHubRepository, readPullRequestInfo, type GitHubRepository, type PullRequestInfo} from './github-metadata.js';
import {readLogs, type LogEntry} from './log-reader.js';
import {getInvalidReason} from './validation.js';
import {getSessionPaths, readSessionRecord, writeSessionRecord, clearSessionRecord, type SessionPaths, type SessionRecord} from './session-store.js';
import {runCommandToLog, startDetachedCommand} from './command-runner.js';
import {stopSessionWithFallback} from './process-control.js';
import {isProcessGroupAlive, isRecordedSessionAlive, killProcessGroup, killPortOwner, killOrphans, readProcessStartTime} from './posix-process.js';
import {createRuntimeStateActions} from './runtime-state.js';

const execFileAsync = promisify(execFile);
const SHORT_SHA_LENGTH = 8;
const METADATA_CONCURRENCY = 4;
const PR_CACHE_TTL_MS = 30_000;

type PullRequestCache = Map<string, {info: PullRequestInfo; expiresAt: number}>;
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

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) {
		return [];
	}
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.max(1, Math.min(concurrency, items.length));
	await Promise.all(
		Array.from({length: workerCount}, async () => {
			while (nextIndex < items.length) {
				const currentIndex = nextIndex;
				nextIndex += 1;
				results[currentIndex] = await worker(items[currentIndex]!);
			}
		}),
	);
	return results;
}

async function readCachedPullRequestInfo(
	worktreePath: string,
	branch: string,
	repository: GitHubRepository | null,
	cache: PullRequestCache,
	bypassCache: boolean,
): Promise<PullRequestInfo> {
	if (branch.startsWith('(')) {
		return {kind: 'none'};
	}
	const now = Date.now();
	if (!bypassCache) {
		const cached = cache.get(branch);
		if (cached !== undefined && cached.expiresAt > now) {
			return cached.info;
		}
	}
	const info = await readPullRequestInfo(worktreePath, branch, repository);
	if (info.kind !== 'unavailable') {
		cache.set(branch, {info, expiresAt: now + PR_CACHE_TTL_MS});
	}
	return info;
}

async function readRowMetadata(
	worktreePath: string,
	branch: string,
	repository: GitHubRepository | null,
	prCache: PullRequestCache,
	bypassPrCache: boolean,
): Promise<Pick<AppRow, 'upstream' | 'upstreamUnavailable' | 'workingTree' | 'pullRequest' | 'branchCreatedAtMs' | 'headCommit'>> {
	const [statusSummary, pullRequest, branchCreatedAtMs, headCommit] = await Promise.all([
		readGitStatusSummary(worktreePath),
		readCachedPullRequestInfo(worktreePath, branch, repository, prCache, bypassPrCache),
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
	activePath: string | null,
	requiredFiles: string[],
	prCache: PullRequestCache,
	bypassPrCache: boolean,
): Promise<AppRow[]> {
	const [rawWorktrees, repository] = await Promise.all([
		readWorktrees(mainWorktreePath, mainWorktreePath),
		readGitHubRepository(mainWorktreePath),
	]);
	const worktrees = sortWorktrees(rawWorktrees, activePath);
	return mapWithConcurrency(worktrees, METADATA_CONCURRENCY, async worktree => {
		const [invalidReason, metadata] = await Promise.all([
			getInvalidReason(worktree.path, requiredFiles),
			readRowMetadata(worktree.path, worktree.branch, repository, prCache, bypassPrCache),
		]);

		return toAppRow(mainWorktreePath, worktree, activePath, invalidReason, metadata);
	});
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
	mainWorktreePath: string,
	worktreePath: string,
): Promise<WorktreeRow | null> {
	const rows = await readWorktrees(mainWorktreePath, mainWorktreePath);
	return rows.find(row => row.path === worktreePath) ?? null;
}

function readLiveSession(paths: SessionPaths): Promise<SessionRecord | null> {
	return readSessionRecord(paths, {
		isSessionAlive: (pgid, record) => isRecordedSessionAlive(pgid, {pid: record?.pid, expectedStartTime: record?.processStartedAt}),
	});
}

async function buildModelFromState(input: {
	mainWorktreePath: string;
	config: ToolConfig;
	paths: SessionPaths;
	prCache: PullRequestCache;
	bypassPrCache: boolean;
}): Promise<AppModel> {
	const {mainWorktreePath, config, paths, prCache, bypassPrCache} = input;
	const active = await readLiveSession(paths);
	const [rows, logs] = await Promise.all([
		buildRows(mainWorktreePath, active?.worktreePath ?? null, config.requiredFiles, prCache, bypassPrCache),
		readLogs(paths.logsDir, active?.logPath ?? null),
	]);
	return {
		repoName: path.basename(mainWorktreePath),
		namespace: config.namespace,
		rows,
		activePath: active?.worktreePath ?? null,
		activeBranch: active?.branch ?? null,
		status: active ? {kind: 'running', message: `Active: ${active.branch}`} : {kind: 'idle', message: 'ready'},
		setupAvailable: config.setupCommand !== undefined,
		editorAvailable: config.editorCommand !== undefined,
		logs,
	};
}

export async function buildInitialModel(cwd: string): Promise<AppModel> {
	const {workspaceRoot, mainWorktreePath, gitCommonDir} = await resolveRepoContext(cwd);
	const config = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
	const paths = getSessionPaths(gitCommonDir, config.namespace);
	return buildModelFromState({
		mainWorktreePath,
		config,
		paths,
		prCache: new Map(),
		bypassPrCache: true,
	});
}

function createActionsFromContext(input: {
	workspaceRoot: string;
	mainWorktreePath: string;
	gitCommonDir: string;
	initialConfig: ToolConfig;
	prCache: PullRequestCache;
}): AppActions {
	const {workspaceRoot, mainWorktreePath, gitCommonDir, prCache} = input;
	let config = input.initialConfig;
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
			refresh: async options => {
				const force = options?.force ?? false;
				await reloadConfig();
				if (force) {
					prCache.clear();
				}
				return buildModelFromState({
					mainWorktreePath,
					config,
					paths,
					prCache,
					bypassPrCache: force,
				});
			},
			readActive: async () => readLiveSession(paths),
			readLogs: async logPath => readLogs(paths.logsDir, logPath),
			readWorktreeBranch: async worktreePath => {
				const selected = await readSelectedWorktree(mainWorktreePath, worktreePath);
				if (!selected) {
					throw new Error(`Worktree disappeared: ${worktreePath}`);
				}
				return selected.branch;
			},
			getInvalidReason: async worktreePath => getInvalidReason(worktreePath, config.requiredFiles),
			runSetup: async runInput => runCommandToLog({...runInput, workspaceRoot: mainWorktreePath}),
			startCommand: async startInput => {
				const started = await startDetachedCommand(startInput);
				const processStartedAt = await readProcessStartTime(started.pid);
				return processStartedAt === null ? started : {...started, processStartedAt};
			},
			stopSession: async active => stopRecordedSession(active.pgid, sessionCleanupPorts(active, config.ports), config.orphanMatchers),
			clearSession: async () => clearSessionRecord(paths),
			writeSession: async record => writeSessionRecord(paths, record),
			openEditor: async worktreePath => {
				const selected = await readSelectedWorktree(mainWorktreePath, worktreePath);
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
				const selected = await readSelectedWorktree(mainWorktreePath, worktreePath);
				if (!selected) {
					return {kind: 'idle', message: 'worktree no longer exists'};
				}
				const repository = await readGitHubRepository(mainWorktreePath);
				const pullRequest = await readCachedPullRequestInfo(worktreePath, selected.branch, repository, prCache, false);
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
				const selected = await readSelectedWorktree(mainWorktreePath, worktreePath);
				if (!selected) {
					return {kind: 'idle', message: 'worktree no longer exists'};
				}
				if (selected.isMain) {
					return {kind: 'idle', message: 'cannot delete the main worktree'};
				}
				const active = await readLiveSession(paths);
				if (active?.worktreePath === worktreePath) {
					await stopRecordedSession(active.pgid, sessionCleanupPorts(active, config.ports), config.orphanMatchers);
					await clearSessionRecord(paths);
				}
				await execFileAsync('git', ['worktree', 'remove', worktreePath], {cwd: mainWorktreePath});
				return {kind: 'idle', message: `deleted ${selected.branch}`};
			},
			nowIso: () => new Date().toISOString(),
		},
	});
}

export async function buildActions(cwd: string): Promise<AppActions> {
	const {workspaceRoot, gitCommonDir, mainWorktreePath} = await resolveRepoContext(cwd);
	const initialConfig = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
	return createActionsFromContext({
		workspaceRoot,
		mainWorktreePath,
		gitCommonDir,
		initialConfig,
		prCache: new Map(),
	});
}

export async function buildRuntime(cwd: string): Promise<{initialModel: AppModel; actions: AppActions}> {
	const {workspaceRoot, gitCommonDir, mainWorktreePath} = await resolveRepoContext(cwd);
	const initialConfig = await loadToolConfig({repoRoot: workspaceRoot, fallbackRepoRoot: mainWorktreePath});
	const prCache: PullRequestCache = new Map();
	const paths = getSessionPaths(gitCommonDir, initialConfig.namespace);
	const initialModel = await buildModelFromState({
		mainWorktreePath,
		config: initialConfig,
		paths,
		prCache,
		bypassPrCache: true,
	});
	const actions = createActionsFromContext({
		workspaceRoot,
		mainWorktreePath,
		gitCommonDir,
		initialConfig,
		prCache,
	});
	return {initialModel, actions};
}
