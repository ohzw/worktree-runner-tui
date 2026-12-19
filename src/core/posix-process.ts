import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

function hasErrorCode(error: unknown, code: string): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

async function readProcessGroupId(pid: string): Promise<number | null> {
	try {
		const {stdout} = await execFileAsync('ps', ['-o', 'pgid=', '-p', pid]);
		const pgid = Number(stdout.trim());
		return Number.isInteger(pgid) ? pgid : null;
	} catch {
		return null;
	}
}

export async function readProcessStartTime(pid: number): Promise<string | null> {
	if (!Number.isInteger(pid) || pid <= 1) {
		return null;
	}
	try {
		const {stdout} = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)]);
		const trimmed = stdout.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}

export async function isProcessGroupAlive(
	pgid: number,
	killSignal: (pid: number, signal: number) => boolean = (pid, signal) => process.kill(pid, signal),
): Promise<boolean> {
	if (!Number.isInteger(pgid) || pgid <= 1) {
		return false;
	}
	try {
		killSignal(-pgid, 0);
		return true;
	} catch (error) {
		return hasErrorCode(error, 'EPERM');
	}
}

export async function isRecordedSessionAlive(
	pgid: number,
	options?: {
		pid?: number;
		expectedStartTime?: string;
		checkGroupAlive?: (pgid: number) => Promise<boolean>;
		readStartTime?: (pid: number) => Promise<string | null>;
	},
): Promise<boolean> {
	const checkGroupAlive = options?.checkGroupAlive ?? isProcessGroupAlive;
	if (!(await checkGroupAlive(pgid))) {
		return false;
	}
	if (options?.pid !== undefined && options.expectedStartTime !== undefined) {
		const readStart = options.readStartTime ?? readProcessStartTime;
		const actualStartTime = await readStart(options.pid);
		if (actualStartTime !== null && actualStartTime !== options.expectedStartTime) {
			return false;
		}
	}
	return true;
}

export async function killProcessGroup(pgid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
	if (pgid <= 1) {
		return;
	}
	try {
		process.kill(-pgid, signal);
	} catch {
		// Process group already gone.
	}
}

export async function killPortOwner(port: number, pgid: number): Promise<void> {
	if (pgid <= 1 || port <= 0) {
		return;
	}
	try {
		const {stdout} = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
		for (const pidText of stdout
			.split('\n')
			.map(line => line.trim())
			.filter(Boolean)) {
			const pid = Number(pidText);
			if (Number.isInteger(pid) && pid > 1 && await readProcessGroupId(pidText) === pgid) {
				try {
					process.kill(pid, 'SIGTERM');
				} catch {
					// Process already exited.
				}
			}
		}
	} catch {
		// Port not owned or lsof found nothing.
	}
}

export async function killOrphans(matcher: string, pgid: number): Promise<void> {
	if (pgid <= 1 || matcher.length === 0) {
		return;
	}
	try {
		await execFileAsync('pkill', ['-g', String(pgid), '-f', '--', matcher]);
	} catch {
		// No matching orphan process.
	}
}
