import {createHash} from 'node:crypto';
import path from 'node:path';
import type {ToolConfig} from './config.js';
import type {AppActions, AppLogEntry, AppLogRefresh, AppModel, AppStatus} from './runtime.js';
import type {SessionPaths, SessionRecord} from './session-store.js';

export interface StartedCommand {
	pid: number;
	pgid: number;
	logPath: string;
	processStartedAt?: string;
}
export interface RuntimeStateAdapter {
	refresh: (options?: {force?: boolean}) => Promise<AppModel>;
	readActive: () => Promise<SessionRecord | null>;
	readLogs: (logPath: string | null) => Promise<AppLogEntry[]>;
	readWorktreeBranch: (worktreePath: string) => Promise<string>;
	getInvalidReason: (worktreePath: string) => Promise<string | null>;
	runSetup: (input: {
		command: string[];
		cwd: string;
		logsDir: string;
		logFileBase: string;
		workspaceRoot: string | undefined;
	}) => Promise<{logPath: string}>;
	startCommand: (input: {command: string[]; cwd: string; logsDir: string; logFileBase: string}) => Promise<StartedCommand>;
	stopSession: (active: SessionRecord) => Promise<void>;
	clearSession: () => Promise<void>;
	writeSession: (record: SessionRecord) => Promise<void>;
	openEditor: (worktreePath: string) => Promise<AppStatus>;
	openPullRequest: (worktreePath: string) => Promise<AppStatus>;
	deleteWorktree: (worktreePath: string) => Promise<AppStatus>;
	nowIso: () => string;
}

export interface RuntimeStateOptions {
	config: ToolConfig;
	paths: SessionPaths;
	getConfig?: () => ToolConfig;
	getPaths?: () => SessionPaths;
	workspaceRoot?: string;
	adapter: RuntimeStateAdapter;
}
function toLogFileBase(branch: string, worktreePath: string): string {
	const sanitized = branch
		.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
		.replace(/\.{2,}/g, '-')
		.replace(/^\.+/, '');
	if (branch.startsWith('(') || sanitized.length === 0) {
		const hash = createHash('sha256').update(worktreePath).digest('hex').slice(0, 8);
		const prefix = sanitized.replace(/[^A-Za-z0-9._-]/g, '') || 'worktree';
		return `${prefix}-${hash}`;
	}
	return sanitized;
}

export function createRuntimeStateActions({config, paths, getConfig, getPaths, workspaceRoot, adapter}: RuntimeStateOptions): AppActions {
	const currentConfig = () => getConfig?.() ?? config;
	const currentPaths = () => getPaths?.() ?? paths;
	const refreshLogs = async (): Promise<AppLogRefresh> => {
		const active = await adapter.readActive();
		return {
			logs: await adapter.readLogs(active?.logPath ?? null),
			activePath: active?.worktreePath ?? null,
			activeBranch: active?.branch ?? null,
		};
	};
	const refreshWithStatus = async (
		run: () => Promise<AppStatus>,
		preserveRunningStatus: boolean,
	): Promise<AppModel> => {
		const status = await run();
		const model = await adapter.refresh();
		if (preserveRunningStatus && model.activePath !== null && status.kind === 'idle') {
			return {
				...model,
				status: {kind: 'running', message: status.message},
			};
		}
		return {
			...model,
			status,
		};
	};

	const stop = async (): Promise<AppModel> => {
		const active = await adapter.readActive();
		if (active) {
			await adapter.stopSession(active);
			await adapter.clearSession();
		}

		const model = await adapter.refresh();
		return {
			...model,
			activePath: null,
			activeBranch: null,
			status: {kind: 'idle', message: active ? 'stopped' : 'already stopped'},
		};
	};

	const setup = async (worktreePath: string): Promise<AppModel> => {
		const activeConfig = currentConfig();
		const activePaths = currentPaths();
		const setupCommands = activeConfig.setupCommand;
		if (setupCommands === undefined) {
			const model = await adapter.refresh();
			return {
				...model,
				status: {kind: 'idle', message: 'setup command is not configured'},
			};
		}

		const branch = await adapter.readWorktreeBranch(worktreePath);
		const logFileBase = `${toLogFileBase(branch, worktreePath)}.setup`;
		const setupLogPath = path.join(activePaths.logsDir, `${logFileBase}.log`);
		for (let index = 0; index < setupCommands.length; index += 1) {
			const setupCommand = setupCommands[index];
			if (setupCommand === undefined) {
				const model = await adapter.refresh();
				return {
					...model,
					status: {kind: 'error', message: `setup command ${index + 1} is not configured`},
					logs: await adapter.readLogs(setupLogPath),
				};
			}

			try {
				await adapter.runSetup({
					command: setupCommand,
					cwd: worktreePath,
					logsDir: activePaths.logsDir,
					logFileBase,
					workspaceRoot,
				});
			} catch (error) {
				const model = await adapter.refresh();
				const commandLabel = setupCommands.length > 1 ? `setup command ${index + 1}/${setupCommands.length} ` : '';
				return {
					...model,
					status: {kind: 'error', message: `${commandLabel}${error instanceof Error ? error.message : String(error)}`.trim()},
					logs: await adapter.readLogs(setupLogPath),
				};
			}
		}

		const model = await adapter.refresh();
		return {
			...model,
			status: {kind: model.activePath === null ? 'idle' : 'running', message: `setup complete for ${branch}`},
			logs: await adapter.readLogs(setupLogPath),
		};
	};

	const start = async (worktreePath: string): Promise<AppModel> => {
		const current = await adapter.readActive();
		const invalidReason = await adapter.getInvalidReason(worktreePath);
		if (invalidReason) {
			throw new Error(invalidReason);
		}

		const isRestart = current?.worktreePath === worktreePath;
		if (current) {
			await adapter.stopSession(current);
			await adapter.clearSession();
		}

		const activeConfig = currentConfig();
		const activePaths = currentPaths();
		const branch = await adapter.readWorktreeBranch(worktreePath);
		const started = await adapter.startCommand({
			command: activeConfig.command,
			cwd: worktreePath,
			logsDir: activePaths.logsDir,
			logFileBase: toLogFileBase(branch, worktreePath),
		});
		await adapter.writeSession({
			namespace: activeConfig.namespace,
			worktreePath,
			branch,
			pid: started.pid,
			pgid: started.pgid,
			port: activeConfig.port,
			ports: activeConfig.ports,
			logPath: started.logPath,
			startedAt: adapter.nowIso(),
			...(started.processStartedAt !== undefined ? {processStartedAt: started.processStartedAt} : {}),
		});

		const model = await adapter.refresh();
		return {
			...model,
			activePath: worktreePath,
			activeBranch: branch,
			status: {kind: 'running', message: `${isRestart ? 'restarted' : 'started'} ${branch}`},
		};
	};

	const openEditor = async (worktreePath: string): Promise<AppModel> => refreshWithStatus(() => adapter.openEditor(worktreePath), true);
	const openPullRequest = async (worktreePath: string): Promise<AppModel> => refreshWithStatus(() => adapter.openPullRequest(worktreePath), true);
	const deleteWorktree = async (worktreePath: string): Promise<AppModel> => refreshWithStatus(() => adapter.deleteWorktree(worktreePath), false);

	return {setup, start, stop, refresh: () => adapter.refresh({force: true}), refreshLogs, openEditor, openPullRequest, deleteWorktree};
}
