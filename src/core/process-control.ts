export interface CleanupDeps {
	killProcessGroup: (pgid: number, signal?: NodeJS.Signals) => Promise<void>;
	killPortOwner: (port: number, pgid: number) => Promise<void>;
	killOrphans: (matcher: string, pgid: number) => Promise<void>;
	isSessionAlive: (pgid: number) => Promise<boolean>;
	sleep?: (ms: number) => Promise<void>;
	sigtermGraceMs?: number;
	fallbackGraceMs?: number;
	sigkillGraceMs?: number;
	pollIntervalMs?: number;
}

const DEFAULT_SIGTERM_GRACE_MS = 1500;
const DEFAULT_FALLBACK_GRACE_MS = 300;
const DEFAULT_SIGKILL_GRACE_MS = 1000;
const DEFAULT_POLL_INTERVAL_MS = 50;

function defaultSleep(ms: number): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, ms);
	});
}

async function waitUntilStopped(
	pgid: number,
	isSessionAlive: (pgid: number) => Promise<boolean>,
	sleep: (ms: number) => Promise<void>,
	graceMs: number,
	pollIntervalMs: number,
): Promise<boolean> {
	if (!(await isSessionAlive(pgid))) {
		return true;
	}
	if (graceMs <= 0) {
		return false;
	}

	const stepMs = Math.max(1, pollIntervalMs);
	let elapsed = 0;
	while (elapsed < graceMs) {
		const waitMs = Math.min(stepMs, graceMs - elapsed);
		await sleep(waitMs);
		elapsed += waitMs;
		if (!(await isSessionAlive(pgid))) {
			return true;
		}
	}
	return false;
}

export async function stopSessionWithFallback(
	input: {pgid: number; ports: number[]; orphanMatchers: string[]},
	deps: CleanupDeps,
): Promise<boolean> {
	if (input.pgid <= 1) {
		return false;
	}

	const sleep = deps.sleep ?? defaultSleep;
	const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const sigtermGraceMs = deps.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
	const fallbackGraceMs = deps.fallbackGraceMs ?? DEFAULT_FALLBACK_GRACE_MS;
	const sigkillGraceMs = deps.sigkillGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;

	await deps.killProcessGroup(input.pgid, 'SIGTERM');
	if (await waitUntilStopped(input.pgid, deps.isSessionAlive, sleep, sigtermGraceMs, pollIntervalMs)) {
		return true;
	}

	for (const port of input.ports) {
		await deps.killPortOwner(port, input.pgid);
	}
	for (const matcher of input.orphanMatchers) {
		await deps.killOrphans(matcher, input.pgid);
	}
	if (await waitUntilStopped(input.pgid, deps.isSessionAlive, sleep, fallbackGraceMs, pollIntervalMs)) {
		return true;
	}

	await deps.killProcessGroup(input.pgid, 'SIGKILL');
	return waitUntilStopped(input.pgid, deps.isSessionAlive, sleep, sigkillGraceMs, pollIntervalMs);
}
