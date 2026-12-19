import {appendFileSync, closeSync, copyFileSync, lstatSync, mkdirSync, openSync, realpathSync} from 'node:fs';
import {spawn, type ChildProcess} from 'node:child_process';
import path from 'node:path';

interface CommandLogOptions {
	command: string[];
	cwd: string;
	logsDir: string;
	logFileBase: string;
	errorLabel?: string;
	workspaceRoot?: string;
}

function writeLogLine(logPath: string, text: string): void {
	appendFileSync(logPath, text, 'utf8');
}

function isContainedPath(root: string, target: string, allowEqual: boolean): boolean {
	const relativePath = path.relative(root, target);
	if (relativePath === '') {
		return allowEqual;
	}
	return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

function resolveSourcePath(root: string, inputPath: string): string {
	const realRoot = realpathSync(root);
	const source = path.resolve(realRoot, inputPath);
	if (!isContainedPath(realRoot, source, false)) {
		throw new Error(`source must stay under ${realRoot}`);
	}
	const realSource = realpathSync(source);
	if (!isContainedPath(realRoot, realSource, false)) {
		throw new Error(`source must stay under ${realRoot}`);
	}
	return realSource;
}

function assertExistingAncestorContained(realRoot: string, targetDir: string): void {
	let current = targetDir;
	while (true) {
		try {
			const realCurrent = realpathSync(current);
			if (!isContainedPath(realRoot, realCurrent, true)) {
				throw new Error(`destination must stay under ${realRoot}`);
			}
			return;
		} catch (error) {
			if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
				const parent = path.dirname(current);
				if (parent === current) {
					throw new Error(`destination must stay under ${realRoot}`);
				}
				current = parent;
				continue;
			}
			throw error;
		}
	}
}

function resolveDestinationPath(root: string, inputPath: string): string {
	const realRoot = realpathSync(root);
	const destination = path.resolve(realRoot, inputPath);
	const basename = path.basename(destination);
	if (basename === '' || basename === '.' || basename === '..' || !isContainedPath(realRoot, destination, false)) {
		throw new Error(`destination must stay under ${realRoot}`);
	}
	const parentDir = path.dirname(destination);
	assertExistingAncestorContained(realRoot, parentDir);
	mkdirSync(parentDir, {recursive: true});
	const realParent = realpathSync(parentDir);
	if (!isContainedPath(realRoot, realParent, true)) {
		throw new Error(`destination must stay under ${realRoot}`);
	}
	const resolvedDestination = path.join(realParent, basename);
	try {
		if (lstatSync(resolvedDestination).isSymbolicLink()) {
			throw new Error(`destination must not be a symlink: ${resolvedDestination}`);
		}
	} catch (error) {
		if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) {
			throw error;
		}
	}
	return resolvedDestination;
}

function runBuiltInCommand(input: {command: string[]; cwd: string; logPath: string; workspaceRoot: string | undefined; errorLabel: string}): boolean {
	if (input.command[0] !== 'copy-root-file') {
		return false;
	}

	if (input.command.length !== 3) {
		throw new Error(`${input.errorLabel} requires arguments: source and destination path`);
	}

	if (input.workspaceRoot === undefined) {
		throw new Error(`${input.errorLabel} copy-root-file requires workspaceRoot`);
	}

	const source = resolveSourcePath(input.workspaceRoot, input.command[1] ?? '');
	const destination = resolveDestinationPath(input.cwd, input.command[2] ?? '');
	copyFileSync(source, destination);
	writeLogLine(input.logPath, `copied ${source} -> ${destination}\n`);
	return true;
}

function getLogEnvironment(): NodeJS.ProcessEnv {
	return {
		...process.env,
		FORCE_COLOR: process.env.FORCE_COLOR ?? '1',
		CLICOLOR_FORCE: process.env.CLICOLOR_FORCE ?? '1',
	};
}

export function runCommandToLog({
	command,
	cwd,
	logsDir,
	logFileBase,
	errorLabel = 'setup command',
	workspaceRoot,
}: CommandLogOptions): Promise<{logPath: string}> {
	return new Promise((resolve, reject) => {
		mkdirSync(logsDir, {recursive: true});
		const logPath = path.join(logsDir, `${logFileBase}.log`);
		const fd = openSync(logPath, 'a');
		let settled = false;

		const finalize = () => {
			if (settled) {
				return false;
			}
			settled = true;
			closeSync(fd);
			return true;
		};

		try {
			if (runBuiltInCommand({command, cwd, logPath, workspaceRoot, errorLabel})) {
				if (finalize()) {
					resolve({logPath});
				}
				return;
			}
		} catch (error) {
			if (finalize()) {
				reject(new Error(`${errorLabel}: ${error instanceof Error ? error.message : String(error)}; see ${logPath}`));
			}
			return;
		}

		let child: ChildProcess;
		try {
			child = spawn(command[0]!, command.slice(1), {
				cwd,
				env: getLogEnvironment(),
				stdio: ['ignore', fd, fd],
			});
		} catch (error) {
			if (finalize()) {
				reject(error);
			}
			return;
		}

		child.once('error', error => {
			if (finalize()) {
				reject(error);
			}
		});
		child.once('exit', (code, signal) => {
			if (!finalize()) {
				return;
			}
			if (code === 0) {
				resolve({logPath});
				return;
			}
			if (code !== null) {
				reject(new Error(`${errorLabel} exited with code ${code}; see ${logPath}`));
				return;
			}
			reject(new Error(`${errorLabel} exited due to signal ${signal ?? 'unknown'}; see ${logPath}`));
		});
	});
}

export function startDetachedCommand({
	command,
	cwd,
	logsDir,
	logFileBase,
}: {
	command: string[];
	cwd: string;
	logsDir: string;
	logFileBase: string;
}): Promise<{pid: number; pgid: number; logPath: string}> {
	return new Promise((resolve, reject) => {
		mkdirSync(logsDir, {recursive: true});
		const logPath = path.join(logsDir, `${logFileBase}.log`);
		const fd = openSync(logPath, 'a');
		let settled = false;

		const finalize = () => {
			if (settled) {
				return false;
			}
			settled = true;
			closeSync(fd);
			return true;
		};

		let child: ChildProcess;
		try {
			child = spawn(command[0]!, command.slice(1), {
				cwd,
				detached: true,
				env: getLogEnvironment(),
				stdio: ['ignore', fd, fd],
			});
		} catch (error) {
			if (finalize()) {
				reject(error);
			}
			return;
		}

		child.once('error', error => {
			if (finalize()) {
				reject(error);
			}
		});
		child.once('spawn', () => {
			const pid = child.pid;
			if (pid === undefined) {
				if (finalize()) {
					reject(new Error('spawn succeeded without pid'));
				}
				return;
			}
			child.unref();
			if (finalize()) {
				resolve({pid, pgid: pid, logPath});
			}
		});
	});
}
