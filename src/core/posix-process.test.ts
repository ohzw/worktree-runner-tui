import {describe, expect, it} from 'vitest';
import {isProcessGroupAlive, isRecordedSessionAlive} from './posix-process.js';

describe('isProcessGroupAlive', () => {
	it('returns false for unsafe process group ids without signaling', async () => {
		let called = false;
		const alive = await isProcessGroupAlive(1, () => {
			called = true;
			return true;
		});
		expect(alive).toBe(false);
		expect(called).toBe(false);
	});

	it('treats EPERM as alive and ESRCH as not alive', async () => {
		const epermError = Object.assign(new Error('operation not permitted'), {code: 'EPERM'});
		const esrchError = Object.assign(new Error('no such process'), {code: 'ESRCH'});

		await expect(isProcessGroupAlive(1234, () => {
			throw epermError;
		})).resolves.toBe(true);

		await expect(isProcessGroupAlive(1234, () => {
			throw esrchError;
		})).resolves.toBe(false);
	});
});

describe('isRecordedSessionAlive', () => {
	it('detects recycled PIDs when process start time differs from recorded start time', async () => {
		await expect(isRecordedSessionAlive(1234, {
			pid: 1234,
			expectedStartTime: 'Mon Jan  1 00:00:00 2026',
			checkGroupAlive: async () => true,
			readStartTime: async () => 'Tue Jan  2 01:02:03 2026',
		})).resolves.toBe(false);

		await expect(isRecordedSessionAlive(1234, {
			pid: 1234,
			expectedStartTime: 'Mon Jan  1 00:00:00 2026',
			checkGroupAlive: async () => true,
			readStartTime: async () => 'Mon Jan  1 00:00:00 2026',
		})).resolves.toBe(true);
	});

	it('keeps session alive when group leader exited but group members remain', async () => {
		await expect(isRecordedSessionAlive(1234, {
			pid: 1234,
			expectedStartTime: 'Mon Jan  1 00:00:00 2026',
			checkGroupAlive: async () => true,
			readStartTime: async () => null,
		})).resolves.toBe(true);
	});
});
