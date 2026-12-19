import path from 'node:path';
import {open, readdir, stat} from 'node:fs/promises';

const MAX_LOG_BYTES = 16 * 1024;
const MAX_LOG_LINES = 120;
const MAX_LOG_FILES = 1000;

export interface LogEntry {
	name: string;
	path: string;
	content: string;
}

function decodeTailBuffer(buffer: Buffer, truncatedFromStart: boolean): string {
	let start = 0;
	if (truncatedFromStart) {
		while (start < buffer.length && (buffer[start]! & 0xC0) === 0x80) {
			start += 1;
		}
	}
	return buffer.subarray(start).toString('utf8');
}

export function tailLogContent(content: string): string {
	const utf8Bytes = Buffer.from(content, 'utf8');
	const byteTrimmed = utf8Bytes.length > MAX_LOG_BYTES
		? decodeTailBuffer(utf8Bytes.subarray(utf8Bytes.length - MAX_LOG_BYTES), true)
		: content;
	const lines = byteTrimmed.replace(/\r\n/g, '\n').split('\n');
	const tailLines = lines.length > MAX_LOG_LINES ? lines.slice(-MAX_LOG_LINES) : lines;
	return tailLines.join('\n').trimEnd();
}

async function readLogTail(filePath: string): Promise<string> {
	const stats = await stat(filePath);
	if (!stats.isFile()) {
		throw new Error('Log path is not a regular file');
	}
	const bytesToRead = Math.min(stats.size, MAX_LOG_BYTES);
	const startOffset = Math.max(0, stats.size - bytesToRead);
	const buffer = Buffer.alloc(bytesToRead);
	const file = await open(filePath, 'r');
	let bytesRead = 0;
	try {
		const readResult = await file.read(buffer, 0, bytesToRead, startOffset);
		bytesRead = readResult.bytesRead;
	} finally {
		await file.close();
	}
	return decodeTailBuffer(buffer.subarray(0, bytesRead), startOffset > 0);
}

function isDirectLogFileInDir(logsDir: string, candidatePath: string): boolean {
	const resolvedDir = path.resolve(logsDir);
	const resolvedCandidate = path.resolve(candidatePath);
	return path.dirname(resolvedCandidate) === resolvedDir && resolvedCandidate.endsWith('.log');
}

export async function readLogs(logsDir: string, activeLogPath: string | null): Promise<LogEntry[]> {
	try {
		if (activeLogPath !== null) {
			if (!isDirectLogFileInDir(logsDir, activeLogPath)) {
				return [];
			}
			return [{
				name: path.basename(activeLogPath),
				path: activeLogPath,
				content: tailLogContent(await readLogTail(activeLogPath)),
			}];
		}

		const entries = (await readdir(logsDir, {withFileTypes: true}))
			.filter(entry => entry.isFile() && entry.name.endsWith('.log'))
			.slice(0, MAX_LOG_FILES)
			.map(entry => ({name: entry.name, path: path.join(logsDir, entry.name)}));

		if (entries.length === 0) {
			return [];
		}

		const statResults = await Promise.allSettled(
			entries.map(async entry => ({
				...entry,
				mtimeMs: (await stat(entry.path)).mtimeMs,
			})),
		);
		const withStats = statResults
			.filter((result): result is PromiseFulfilledResult<{name: string; path: string; mtimeMs: number}> => result.status === 'fulfilled')
			.map(result => result.value);
		if (withStats.length === 0) {
			return [];
		}

		withStats.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
		const latest = withStats[0]!;
		return [{
			name: latest.name,
			path: latest.path,
			content: tailLogContent(await readLogTail(latest.path)),
		}];
	} catch {
		return [];
	}
}
