import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {readLogs, tailLogContent} from './log-reader.js';

describe('tailLogContent', () => {
	it('keeps only the configured tail content', () => {
		expect(tailLogContent('first\n' + Array.from({length: 130}, (_, index) => `line-${index}`).join('\n'))).not.toContain('first');
	});
});

describe('readLogs', () => {
	it('returns the tail of oversized log files', async () => {
		const logsDir = mkdtempSync(path.join(tmpdir(), 'wctui-logs-large-'));
		const logPath = path.join(logsDir, 'large.log');
		writeFileSync(logPath, `${'x'.repeat(100000)}\nlast-line`);

		await expect(readLogs(logsDir, logPath)).resolves.toEqual([{name: 'large.log', path: logPath, content: expect.stringContaining('last-line')}]);
	});

	it('returns no logs when an active log path is outside the bounded log list', async () => {
		const logsDir = mkdtempSync(path.join(tmpdir(), 'wctui-logs-missing-active-'));
		writeFileSync(path.join(logsDir, 'large.log'), 'ready');

		await expect(readLogs(logsDir, path.join(logsDir, 'missing.log'))).resolves.toEqual([]);
	});

	it('reads activeLogPath even when logsDir contains more than 100 log files', async () => {
		const logsDir = mkdtempSync(path.join(tmpdir(), 'wctui-logs-many-'));
		for (let index = 0; index < 110; index += 1) {
			writeFileSync(path.join(logsDir, `entry-${String(index).padStart(3, '0')}.log`), `line-${index}\n`);
		}
		const targetPath = path.join(logsDir, 'zzz-active.log');
		writeFileSync(targetPath, 'active-output\n');

		await expect(readLogs(logsDir, targetPath)).resolves.toEqual([
			{name: 'zzz-active.log', path: targetPath, content: 'active-output'},
		]);
	});

	it('does not corrupt multibyte UTF-8 characters when slicing oversized logs', async () => {
		const logsDir = mkdtempSync(path.join(tmpdir(), 'wctui-logs-utf8-'));
		const logPath = path.join(logsDir, 'utf8.log');
		writeFileSync(logPath, `${'あ'.repeat(8000)}\n完了\n`, 'utf8');

		const [entry] = await readLogs(logsDir, logPath);
		expect(entry?.content).toContain('完了');
		expect(entry?.content).not.toContain('\uFFFD');
	});
});
