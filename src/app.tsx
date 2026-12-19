import {Alert, Spinner} from '@inkjs/ui';
import {memo, useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useApp, useInput, useStdin, useStdout} from 'ink';
import {ActionPanel, getActionPanelLineCount} from './components/ActionPanel.js';
import {ShortcutBar} from './components/ShortcutBar.js';
import {Header} from './components/Header.js';
import {HelpWindow, getHelpLineCount} from './components/HelpWindow.js';
import {FloatingLogWindow} from './components/FloatingLogWindow.js';
import {LogPanel, buildLogLines} from './components/LogPanel.js';
import {WorktreeList} from './components/WorktreeList.js';
import type {AppActions, AppLogEntry, AppLogRefresh, AppModel, AppRow, AppStatus, RowTag} from './core/runtime.js';
import {isResizeSourceDebounced} from './core/debounced-resize.js';
import {clampSelectionIndex, decideEnterInteraction, decideSetupInteraction, getNextSelectedPath, getSelectedIndex, shouldApplyAsyncResult, wrapSelectionIndex} from './core/tui-interaction.js';
import {sanitizeInlineText} from './core/worktree-projection.js';

export interface ShellDimensions {
	rootWidth: number;
	rootHeight: number;
	bodyWidth: number;
	listWidth: number;
	actionWidth: number;
}

export interface AppWindowSize {
	columns: number;
	rows: number;
}

const ENABLE_MOUSE_TRACKING = '\u001B[?1000h\u001B[?1006h';
const DISABLE_MOUSE_TRACKING = '\u001B[?1000l\u001B[?1006l';

type MouseWheelEvent = {
	readonly delta: -1 | 1;
	readonly x?: number;
	readonly y?: number;
};

function parseMouseWheelEvents(input: string): MouseWheelEvent[] {
	const events: MouseWheelEvent[] = [];
	const sgrMousePattern = /\u001B\[<(\d+);(\d+);(\d+)[mM]/g;
	for (const match of input.matchAll(sgrMousePattern)) {
		const button = Number(match[1]);
		if (button !== 64 && button !== 65) {
			continue;
		}

		const x = Number(match[2]);
		const y = Number(match[3]);
		events.push({
			delta: button === 65 ? 1 : -1,
			x: Number.isFinite(x) ? x : undefined,
			y: Number.isFinite(y) ? y : undefined,
		});
	}

	return events;
}

const SGR_MOUSE_SEQUENCE_PATTERN = /\u001B?\[<\d+;\d+;\d+[mM]/g;

function sanitizeFilterInputChunk(input: string): string {
	return input
		.replace(SGR_MOUSE_SEQUENCE_PATTERN, '')
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

export function getMouseWheelDelta(input: string): number {
	return parseMouseWheelEvents(input).reduce((sum, event) => sum + event.delta, 0);
}

export function getShellDimensions(columns: number, rows: number): ShellDimensions {
	const rootWidth = Math.max(columns, 1);
	const rootHeight = Math.max(rows, 1);
	const bodyWidth = rootWidth;
	const maxListWidth = Math.max(1, bodyWidth - 21);
	const desiredListWidth = Math.max(1, Math.floor((bodyWidth - 1) * 0.34));
	const listWidth = Math.min(42, desiredListWidth, maxListWidth);
	const actionWidth = Math.max(1, bodyWidth - listWidth - 1);
	return {rootWidth, rootHeight, bodyWidth, listWidth, actionWidth};
}

export function shouldUseCompactLayout(_columns: number, _rows: number, _worktreeCount = 0): boolean {
	return false;
}

export function shouldUseMinimalLayout(columns: number, rows: number): boolean {
	return columns < 20 || rows < 10;
}

const STACKED_LAYOUT_FRAME_ROWS = 5;
const HEADER_HEIGHT = 4;
const SHORTCUT_BAR_HEIGHT = 1;
const PANE_GAP_WIDTH = 1;
const MIN_STACKED_PANE_HEIGHT = 9;
export const RESIZE_DEBOUNCE_MS = 100;

export function shouldStackPanes(columns: number, rows: number, _worktreeCount = 0): boolean {
	// Header + shortcut bar consume the fixed chrome; each stacked pane still keeps ~6 visible content lines at the minimum height.
	return columns < 96 && rows >= STACKED_LAYOUT_FRAME_ROWS + (MIN_STACKED_PANE_HEIGHT * 2);
}

function getLogPaneHeight(_rootHeight: number): number {
	// Each bordered log pane keeps ~6 visible content lines at 9 rows.
	return 9;
}

const ACTIVE_TAG: RowTag = 'active';
const REPEATED_ENTER_DEBOUNCE_MS = 750;

function syncActiveTags(rows: AppRow[], activePath: string | null): AppRow[] {
	let changed = false;
	const nextRows = rows.map(row => {
		const isActive = row.path === activePath;
		const hasActiveTag = row.tags.includes(ACTIVE_TAG);
		if (isActive === hasActiveTag) {
			return row;
		}

		changed = true;
		return {
			...row,
			tags: isActive ? [...row.tags, ACTIVE_TAG] : row.tags.filter(tag => tag !== ACTIVE_TAG),
		};
	});
	return changed ? nextRows : rows;
}

function rowMatchesFilter(row: AppRow, normalizedQuery: string): boolean {
	if (normalizedQuery === '') {
		return true;
	}
	const pullRequest = row.pullRequest?.kind === 'found' ? row.pullRequest : null;
	const headCommit = `${row.headSha ?? ''} ${row.headCommit?.message ?? ''}`.toLowerCase();
	return row.branch.toLowerCase().includes(normalizedQuery)
		|| row.path.toLowerCase().includes(normalizedQuery)
		|| row.shortPath.toLowerCase().includes(normalizedQuery)
		|| headCommit.includes(normalizedQuery)
		|| (pullRequest !== null && (`${pullRequest.number} ${pullRequest.title}`).toLowerCase().includes(normalizedQuery));
}

function filterRows(rows: AppRow[], query: string): AppRow[] {
	const normalizedQuery = query.trim().toLowerCase();
	if (normalizedQuery === '') {
		return rows;
	}
	return rows.filter(row => rowMatchesFilter(row, normalizedQuery));
}


function shouldRefreshLogs(model: AppModel): boolean {
	return model.activePath !== null && (model.status.kind === 'running' || model.status.kind === 'error');
}

function getStatusAfterLogRefresh(current: AppModel, refresh: AppLogRefresh): AppStatus {
	if (current.status.kind !== 'running') {
		return current.status;
	}
	if (current.activePath === refresh.activePath && current.activeBranch === refresh.activeBranch) {
		return current.status;
	}
	if (refresh.activePath === null) {
		return {kind: 'idle', message: 'session ended'};
	}
	if (refresh.activeBranch) {
		return {kind: 'running', message: `Active: ${refresh.activeBranch}`};
	}
	return {kind: 'running', message: 'running'};
}

function areLogsEqual(left: AppLogEntry[], right: AppLogEntry[]): boolean {
	if (left.length !== right.length) {
		return false;
	}

	return left.every((entry, index) => {
		const other = right[index];
		return other !== undefined
			&& entry.name === other.name
			&& entry.path === other.path
			&& entry.content === other.content;
	});
}

export function getModelAfterLogRefresh(current: AppModel, refresh: AppLogRefresh): AppModel {
	const activeChanged = current.activePath !== refresh.activePath || current.activeBranch !== refresh.activeBranch;
	const status = getStatusAfterLogRefresh(current, refresh);
	const logsChanged = !areLogsEqual(current.logs, refresh.logs);
	const statusChanged = current.status.kind !== status.kind || current.status.message !== status.message;
	const rows = activeChanged ? syncActiveTags(current.rows, refresh.activePath) : current.rows;

	if (!activeChanged && !logsChanged && !statusChanged) {
		return current;
	}

	return {
		...current,
		logs: refresh.logs,
		activePath: refresh.activePath,
		activeBranch: refresh.activeBranch,
		status,
		rows,
	};
}

function readWindowSize(stdout: {columns?: number; rows?: number}): AppWindowSize {
	return {
		columns: stdout.columns || process.stdout.columns || 80,
		rows: stdout.rows || process.stdout.rows || 24,
	};
}

function useDebouncedWindowSize(windowSizeOverride: AppWindowSize | undefined, explicitDebounceMs: number | undefined): AppWindowSize {
	const {stdout} = useStdout();
	const resizeTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
	const [stableWindowSize, setStableWindowSize] = useState(() => windowSizeOverride ?? readWindowSize(stdout));
	const stableWindowSizeRef = useRef(stableWindowSize);
	stableWindowSizeRef.current = stableWindowSize;
	const overrideDebounceMs = explicitDebounceMs ?? RESIZE_DEBOUNCE_MS;
	const liveDebounceMs = explicitDebounceMs ?? (isResizeSourceDebounced(stdout) ? 0 : RESIZE_DEBOUNCE_MS);

	useEffect(() => {
		return () => {
			clearTimeout(resizeTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (windowSizeOverride === undefined) {
			return;
		}
		clearTimeout(resizeTimerRef.current);
		if (
			stableWindowSizeRef.current.columns === windowSizeOverride.columns
			&& stableWindowSizeRef.current.rows === windowSizeOverride.rows
		) {
			return;
		}

		if (overrideDebounceMs <= 0) {
			setStableWindowSize({columns: windowSizeOverride.columns, rows: windowSizeOverride.rows});
			return;
		}

		resizeTimerRef.current = setTimeout(() => {
			resizeTimerRef.current = undefined;
			setStableWindowSize({columns: windowSizeOverride.columns, rows: windowSizeOverride.rows});
		}, overrideDebounceMs);
	}, [windowSizeOverride?.columns, windowSizeOverride?.rows, overrideDebounceMs]);

	useEffect(() => {
		if (windowSizeOverride !== undefined) {
			return;
		}

		const scheduleResize = () => {
			const nextWindowSize = readWindowSize(stdout);
			clearTimeout(resizeTimerRef.current);
			if (
				stableWindowSizeRef.current.columns === nextWindowSize.columns
				&& stableWindowSizeRef.current.rows === nextWindowSize.rows
			) {
				return;
			}

			if (liveDebounceMs <= 0) {
				setStableWindowSize(nextWindowSize);
				return;
			}

			resizeTimerRef.current = setTimeout(() => {
				resizeTimerRef.current = undefined;
				setStableWindowSize(nextWindowSize);
			}, liveDebounceMs);
		};

		scheduleResize();
		stdout.on('resize', scheduleResize);
		return () => {
			stdout.off('resize', scheduleResize);
		};
	}, [stdout, windowSizeOverride, liveDebounceMs]);

	return stableWindowSize;
}
interface AppShellProps {
	initialModel: AppModel;
	actions: AppActions;
	windowSize: AppWindowSize;
}

export function App({
	initialModel,
	actions,
	windowSizeOverride,
	resizeDebounceMs,
}: {
	initialModel: AppModel;
	actions: AppActions;
	windowSizeOverride?: AppWindowSize;
	resizeDebounceMs?: number;
}) {
	const stableWindowSize = useDebouncedWindowSize(windowSizeOverride, resizeDebounceMs);

	return <MemoizedAppShell initialModel={initialModel} actions={actions} windowSize={stableWindowSize} />;
}

function AppShell(props: AppShellProps) {
	return <AppShellContent {...props} />;
}

function AppShellContent({
	initialModel,
	actions,
	windowSize,
}: AppShellProps) {
	const {exit} = useApp();
	const {stdin} = useStdin();
	const {stdout} = useStdout();
	const {columns, rows} = windowSize;
	const [model, setModel] = useState(initialModel);
	const [filterQuery, setFilterQuery] = useState('');
	const [isFilterInputOpen, setIsFilterInputOpen] = useState(false);
	const visibleRows = useMemo(() => filterRows(model.rows, filterQuery), [model.rows, filterQuery]);
	const [selectedPath, setSelectedPath] = useState<string | null>(visibleRows[0]?.path ?? null);
	const [selectionScrollOffset, setSelectionScrollOffset] = useState(0);
	const [worktreeScrollOffset, setWorktreeScrollOffset] = useState(0);
	const [logScrollOffset, setLogScrollOffset] = useState(0);
	const [helpScrollOffset, setHelpScrollOffset] = useState(0);
	const [isLogOverlayOpen, setIsLogOverlayOpen] = useState(false);
	const [isHelpOverlayOpen, setIsHelpOverlayOpen] = useState(false);
	const [pendingDelete, setPendingDelete] = useState<{path: string; branch: string} | null>(null);
	const [completedAlert, setCompletedAlert] = useState<string | null>(null);
	const userActionInFlightRef = useRef(false);
	const logRefreshInFlightRef = useRef(false);
	const actionGenerationRef = useRef(0);
	const previousStatusRef = useRef<AppStatus['kind']>(initialModel.status.kind);
	const lastStartRequestRef = useRef<{path: string | null; atMs: number}>({path: null, atMs: 0});
	const alertTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		setSelectedPath(currentPath => getNextSelectedPath(visibleRows, currentPath));
	}, [visibleRows]);

	useEffect(() => {
		setSelectionScrollOffset(0);
	}, [selectedPath]);

	useEffect(() => {
		const becameRunning = previousStatusRef.current === 'starting' && model.status.kind === 'running';
		if (becameRunning) {
			const switchedAlert = model.activeBranch ? `Switched to ${model.activeBranch}` : 'Worktree switch complete.';
			setCompletedAlert(model.status.message.startsWith('restarted ') && model.activeBranch ? `Restarted ${model.activeBranch}` : switchedAlert);
			if (alertTimeoutRef.current !== null) {
				clearTimeout(alertTimeoutRef.current);
			}
			alertTimeoutRef.current = setTimeout(() => {
				setCompletedAlert(null);
			}, 2500);
		}
		previousStatusRef.current = model.status.kind;
	}, [model.status.kind, model.status.message, model.activeBranch]);

	useEffect(() => {
		return () => {
			if (alertTimeoutRef.current !== null) {
				clearTimeout(alertTimeoutRef.current);
			}
		};
	}, []);

	const confirmationOpen = pendingDelete !== null;
	const visibleStatus = confirmationOpen
		? {kind: 'idle' as const, message: `Delete ${pendingDelete.branch}? d/y confirm, Esc/n/q cancel`}
		: model.status;

	useEffect(() => {
		if (!shouldRefreshLogs(model)) {
			return;
		}
		// Only logs and active-session liveness need near-real-time updates.
		// Full worktree metadata includes GitHub PR lookups and is refreshed by
		// explicit user actions instead of a tight polling loop.
		const logRefreshInterval = setInterval(() => {
			if (userActionInFlightRef.current || logRefreshInFlightRef.current) {
				return;
			}

			const generation = actionGenerationRef.current;
			logRefreshInFlightRef.current = true;
			void actions.refreshLogs()
				.then(refresh => {
					if (!shouldApplyAsyncResult({
						generation,
						currentGeneration: actionGenerationRef.current,
						userActionInFlight: userActionInFlightRef.current,
						blocksInput: false,
					})) {
						return;
					}

					setModel(current => getModelAfterLogRefresh(current, refresh));
				})
				.catch(() => {})
				.finally(() => {
					logRefreshInFlightRef.current = false;
				});
		}, 400);

		return () => {
			clearInterval(logRefreshInterval);
		};
	}, [actions, model.activePath, model.status.kind]);
	useEffect(() => {
		if (confirmationOpen && !model.rows.some(row => row.path === pendingDelete.path)) {
			setPendingDelete(null);
		}
	}, [confirmationOpen, model.rows, pendingDelete]);


	const selectedIndex = useMemo(() => getSelectedIndex(visibleRows, selectedPath), [visibleRows, selectedPath]);
	const selected = visibleRows[selectedIndex];
	const {rootWidth, rootHeight, bodyWidth, listWidth, actionWidth} = getShellDimensions(columns, rows);
	const minimalLayout = shouldUseMinimalLayout(rootWidth, rootHeight);
	const compactLayout = !minimalLayout && shouldUseCompactLayout(rootWidth, rootHeight, visibleRows.length);
	const stackedLayout = !minimalLayout && !compactLayout && shouldStackPanes(rootWidth, rootHeight, visibleRows.length);
	const compactDetailPane = !stackedLayout && rootHeight <= 30 && visibleRows.length > 1;
	const showLogPanel = rootHeight >= 34;
	const logPaneHeight = showLogPanel ? getLogPaneHeight(rootHeight) : 0;
	const stackedPaneHeight = Math.max(3, Math.floor((rootHeight - STACKED_LAYOUT_FRAME_ROWS - logPaneHeight) / 2));
	const paneHeight = stackedLayout
		? stackedPaneHeight
		: Math.max(3, rootHeight - STACKED_LAYOUT_FRAME_ROWS - logPaneHeight);
	const selectionPaneWidth = stackedLayout ? bodyWidth : actionWidth;
	const selectionViewportHeight = Math.max(1, paneHeight - 3);
	const selectionLineCount = useMemo(
		() => getActionPanelLineCount({
			selectedRow: selected,
			activePath: model.activePath,
			setupAvailable: model.setupAvailable,
			compactDetails: compactDetailPane,
			width: selectionPaneWidth,
			height: paneHeight,
		}),
		[selected, model.activePath, model.setupAvailable, compactDetailPane, selectionPaneWidth, paneHeight],
	);
	const maxSelectionScrollOffset = Math.max(0, selectionLineCount - selectionViewportHeight);
	const selectionScrollPageSize = Math.max(1, Math.floor(paneHeight / 2));
	const helpViewportHeight = Math.max(1, rootHeight - 4);
	const helpLineCount = getHelpLineCount(model.setupAvailable, model.editorAvailable);
	const maxHelpScrollOffset = Math.max(0, helpLineCount - helpViewportHeight);
	const parsedLogLines = useMemo(() => buildLogLines(model.logs), [model.logs]);
	const logLineCount = parsedLogLines.length;
	const logViewportHeight = isLogOverlayOpen
		? Math.max(1, rootHeight - 3)
		: showLogPanel ? Math.max(1, logPaneHeight - 3) : 0;
	const maxLogScrollOffset = Math.max(0, logLineCount - logViewportHeight);
	const logScrollPageSize = Math.max(1, Math.floor((logViewportHeight || rootHeight) / 2));
	function moveSelection(nextIndex: number, mode: 'clamp' | 'wrap' = 'clamp'): void {
		const nextSelectionIndex = mode === 'wrap'
			? wrapSelectionIndex(nextIndex, visibleRows.length)
			: clampSelectionIndex(nextIndex, visibleRows.length);
		if (nextSelectionIndex === null) {
			return;
		}
		setSelectedPath(visibleRows[nextSelectionIndex]!.path);
	}

	function clearFilter(): void {
		setFilterQuery('');
		setIsFilterInputOpen(false);
	}

	function clearTransientAlert(): void {
		if (alertTimeoutRef.current !== null) {
			clearTimeout(alertTimeoutRef.current);
			alertTimeoutRef.current = null;
		}
		setCompletedAlert(null);
	}

	function invalidateStaleLogRefreshes(): void {
		actionGenerationRef.current += 1;
	}


	async function apply(action: () => Promise<AppModel>): Promise<void> {
		if (userActionInFlightRef.current) {
			return;
		}
		invalidateStaleLogRefreshes();
		const generation = actionGenerationRef.current;
		userActionInFlightRef.current = true;

		try {
			const nextModel = await action();
			if (generation === actionGenerationRef.current) {
				setModel(nextModel);
			}
		} catch (error) {
			if (generation === actionGenerationRef.current) {
				setModel(current => ({
					...current,
					status: {
						kind: 'error',
						message: error instanceof Error ? error.message : String(error),
					},
				}));
			}
		} finally {
			if (generation === actionGenerationRef.current) {
				userActionInFlightRef.current = false;
			}
		}
	}
	function shouldAcceptStartRequest(path: string): boolean {
		const nowMs = Date.now();
		const last = lastStartRequestRef.current;
		if (last.path === path && nowMs - last.atMs < REPEATED_ENTER_DEBOUNCE_MS) {
			return false;
		}
		last.path = path;
		last.atMs = nowMs;
		return true;
	}

	function startSelectedWorktree(): void {
		if (userActionInFlightRef.current) {
			return;
		}
		const decision = decideEnterInteraction(selected, model.activePath);
		if (decision.kind === 'ignore') {
			return;
		}
		if (decision.kind === 'set-status') {
			if (decision.suppressesBackgroundRefreshes) {
				invalidateStaleLogRefreshes();
			}
			setModel(current => ({...current, status: decision.status}));
			clearTransientAlert();
			return;
		}
		if (!shouldAcceptStartRequest(decision.path)) {
			return;
		}
		setModel(current => ({...current, status: decision.status}));
		clearTransientAlert();
		void apply(() => actions.start(decision.path));
	}


	useInput((input, key) => {
		if (isHelpOverlayOpen) {
			if (key.escape || input === '\u001B' || input === 'q' || input === '?') {
				setIsHelpOverlayOpen(false);
				return;
			}
			if (key.upArrow || input === 'k') {
				setHelpScrollOffset(current => Math.max(0, current - 1));
				return;
			}
			if (key.downArrow || input === 'j') {
				setHelpScrollOffset(current => Math.min(maxHelpScrollOffset, current + 1));
				return;
			}
			if (key.pageUp) {
				setHelpScrollOffset(current => Math.max(0, current - Math.max(1, Math.floor(helpViewportHeight / 2))));
				return;
			}
			if (key.pageDown) {
				setHelpScrollOffset(current => Math.min(maxHelpScrollOffset, current + Math.max(1, Math.floor(helpViewportHeight / 2))));
			}
			return;
		}
		if (isLogOverlayOpen) {
			if (input === '?') {
				setHelpScrollOffset(0);
				setIsHelpOverlayOpen(true);
				return;
			}
			if (key.escape || input === 'q' || input === 'L') {
				setIsLogOverlayOpen(false);
				return;
			}
			if (key.upArrow || input === 'k') {
				setLogScrollOffset(current => Math.min(maxLogScrollOffset, current + 1));
				return;
			}
			if (key.downArrow || input === 'j') {
				setLogScrollOffset(current => Math.max(0, current - 1));
				return;
			}
			if (input === 'g') {
				setLogScrollOffset(maxLogScrollOffset);
				return;
			}
			if (input === 'G') {
				setLogScrollOffset(0);
				return;
			}
			if (input === '[' || key.pageUp) {
				setLogScrollOffset(current => Math.min(maxLogScrollOffset, current + logScrollPageSize));
				return;
			}
			if (input === ']' || key.pageDown) {
				setLogScrollOffset(current => Math.max(0, current - logScrollPageSize));
				return;
			}
			return;
		}
		if (confirmationOpen) {
			if (key.escape || input === '\u001B' || input === 'q' || input === 'n') {
				setPendingDelete(null);
				return;
			}
			if (input === 'd' || input === 'y') {
				if (userActionInFlightRef.current) {
					return;
				}
				const {path: worktreePath} = pendingDelete;
				setPendingDelete(null);
				clearTransientAlert();
				void apply(() => actions.deleteWorktree(worktreePath));
				return;
			}
			return;
		}
		if (isFilterInputOpen) {
			if (key.escape || input === '\u001B') {
				clearFilter();
				return;
			}
			if (key.upArrow) {
				moveSelection(selectedIndex - 1, 'wrap');
				return;
			}
			if (key.downArrow) {
				moveSelection(selectedIndex + 1, 'wrap');
				return;
			}
			if (key.pageDown) {
				setSelectionScrollOffset(current => Math.min(maxSelectionScrollOffset, current + selectionScrollPageSize));
				return;
			}
			if (key.pageUp) {
				setSelectionScrollOffset(current => Math.max(0, current - selectionScrollPageSize));
				return;
			}
			if (key.backspace || key.delete) {
				setFilterQuery(current => current.slice(0, -1));
				return;
			}
			if (key.return) {
				startSelectedWorktree();
				return;
			}
			if (input && !key.ctrl && !key.meta) {
				const cleanChunk = sanitizeFilterInputChunk(input);
				if (cleanChunk.length > 0) {
					setFilterQuery(current => current + cleanChunk);
				}
			}
			return;
		}
		if (input === '/') {
			setIsFilterInputOpen(true);
			return;
		}
		if (key.escape || input === 'q') {
			exit();
			return;
		}
		if (key.upArrow || input === 'k') {
			moveSelection(selectedIndex - 1, 'wrap');
			return;
		}
		if (key.downArrow || input === 'j') {
			moveSelection(selectedIndex + 1, 'wrap');
			return;
		}
		if (input === 'g') {
			moveSelection(0);
			return;
		}
		if (input === 'G') {
			moveSelection(visibleRows.length - 1);
			return;
		}
		if (input === '?') {
			setHelpScrollOffset(0);
			setIsHelpOverlayOpen(true);
			return;
		}
		if (input === 'L') {
			setIsLogOverlayOpen(true);
			return;
		}
		if (input === ']') {
			setLogScrollOffset(current => Math.max(0, current - logScrollPageSize));
			return;
		}
		if (input === '[') {
			setLogScrollOffset(current => Math.min(maxLogScrollOffset, current + logScrollPageSize));
			return;
		}
		if (key.pageDown) {
			setSelectionScrollOffset(current => Math.min(maxSelectionScrollOffset, current + selectionScrollPageSize));
			return;
		}
		if (key.pageUp) {
			setSelectionScrollOffset(current => Math.max(0, current - selectionScrollPageSize));
			return;
		}
		if (key.return) {
			startSelectedWorktree();
			return;
		}
		if (input === 's') {
			if (userActionInFlightRef.current) {
				return;
			}
			setModel(current => ({...current, status: {kind: 'stopping', message: 'Stopping active session...'}}));
			clearTransientAlert();
			void apply(() => actions.stop());
			return;
		}
		if (input === 'i') {
			if (userActionInFlightRef.current) {
				return;
			}
			const decision = decideSetupInteraction(selected, model.setupAvailable);
			if (decision.kind === 'ignore') {
				return;
			}
			setModel(current => ({...current, status: decision.status}));
			clearTransientAlert();
			void apply(() => actions.setup(decision.path));
			return;
		}
		if (input === 'e' && selected && model.editorAvailable) {
			if (userActionInFlightRef.current) {
				return;
			}
			clearTransientAlert();
			void apply(() => actions.openEditor(selected.path));
			return;
		}
		if (input === 'o' && selected) {
			if (userActionInFlightRef.current) {
				return;
			}
			clearTransientAlert();
			void apply(() => actions.openPullRequest(selected.path));
			return;
		}
		if (input === 'd' && selected) {
			if (userActionInFlightRef.current) {
				return;
			}
			clearTransientAlert();
			if (selected.tags.includes('main')) {
				invalidateStaleLogRefreshes();
				setModel(current => ({...current, status: {kind: 'idle', message: 'cannot delete the main worktree'}}));
				return;
			}
			setPendingDelete({path: selected.path, branch: selected.branch});
			return;
		}
		if (input === 'r') {
			if (userActionInFlightRef.current) {
				return;
			}
			clearTransientAlert();
			void apply(() => actions.refresh());
		}
	});

	const listPaneViewportHeight = paneHeight === undefined ? undefined : Math.max(1, paneHeight - 3);
	const mouseWheelLineStep = 3;
	const paneAreaLeft = 1;
	const worktreePaneRight = !stackedLayout ? paneAreaLeft + listWidth - 1 : undefined;
	const selectionPaneLeft = !stackedLayout && worktreePaneRight !== undefined ? worktreePaneRight + PANE_GAP_WIDTH + 1 : undefined;
	const bodyPaneTop = !stackedLayout && paneHeight !== undefined ? HEADER_HEIGHT + 1 : undefined;
	const bodyPaneBottom = !stackedLayout && bodyPaneTop !== undefined && paneHeight !== undefined ? bodyPaneTop + paneHeight - 1 : undefined;
	const stackedWorktreePaneTop = stackedLayout && paneHeight !== undefined ? HEADER_HEIGHT + 1 : undefined;
	const stackedWorktreePaneBottom = stackedLayout && stackedWorktreePaneTop !== undefined && paneHeight !== undefined ? stackedWorktreePaneTop + paneHeight - 1 : undefined;
	const stackedSelectionPaneTop = stackedLayout && stackedWorktreePaneBottom !== undefined ? stackedWorktreePaneBottom + 1 : undefined;
	const stackedSelectionPaneBottom = stackedLayout && stackedSelectionPaneTop !== undefined && paneHeight !== undefined ? stackedSelectionPaneTop + paneHeight - 1 : undefined;
	const logPaneTop = showLogPanel ? rootHeight - SHORTCUT_BAR_HEIGHT - logPaneHeight + 1 : undefined;
	const logPaneBottom = showLogPanel ? rootHeight - SHORTCUT_BAR_HEIGHT : undefined;

	const mouseStateRef = useRef({
		isHelpOverlayOpen,
		isLogOverlayOpen,
		showLogPanel,
		stackedLayout,
		listPaneViewportHeight,
		mouseWheelLineStep,
		visibleRowCount: visibleRows.length,
		logPaneTop,
		logPaneBottom,
		maxLogScrollOffset,
		maxSelectionScrollOffset,
		maxHelpScrollOffset,
		worktreePaneRight,
		selectionPaneLeft,
		bodyPaneTop,
		bodyPaneBottom,
		stackedWorktreePaneTop,
		stackedWorktreePaneBottom,
		stackedSelectionPaneTop,
		stackedSelectionPaneBottom,
	});
	mouseStateRef.current = {
		isHelpOverlayOpen,
		isLogOverlayOpen,
		showLogPanel,
		stackedLayout,
		listPaneViewportHeight,
		mouseWheelLineStep,
		visibleRowCount: visibleRows.length,
		logPaneTop,
		logPaneBottom,
		maxLogScrollOffset,
		maxSelectionScrollOffset,
		maxHelpScrollOffset,
		worktreePaneRight,
		selectionPaneLeft,
		bodyPaneTop,
		bodyPaneBottom,
		stackedWorktreePaneTop,
		stackedWorktreePaneBottom,
		stackedSelectionPaneTop,
		stackedSelectionPaneBottom,
	};

	useEffect(() => {
		const onData = (data: Buffer | string) => {
			const state = mouseStateRef.current;
			const events = parseMouseWheelEvents(typeof data === 'string' ? data : data.toString('utf8'));
			for (const event of events) {
				if (state.isHelpOverlayOpen) {
					setHelpScrollOffset(current => Math.max(0, Math.min(state.maxHelpScrollOffset, current + event.delta * state.mouseWheelLineStep)));
					continue;
				}
				if (state.isLogOverlayOpen) {
					setLogScrollOffset(current => Math.max(0, Math.min(state.maxLogScrollOffset, current - event.delta * state.mouseWheelLineStep)));
					continue;
				}

				const isLogPaneEvent = !state.isLogOverlayOpen
					&& state.showLogPanel
					&& event.y !== undefined
					&& state.logPaneTop !== undefined
					&& state.logPaneBottom !== undefined
					&& event.y >= state.logPaneTop
					&& event.y <= state.logPaneBottom;
				if (isLogPaneEvent) {
					setLogScrollOffset(current => Math.max(0, Math.min(state.maxLogScrollOffset, current - event.delta * state.mouseWheelLineStep)));
					continue;
				}

				const scrollWorktrees = () => {
					setWorktreeScrollOffset(current => {
						if (state.listPaneViewportHeight === undefined) {
							return 0;
						}
						const max = Math.max(0, state.visibleRowCount - state.listPaneViewportHeight);
						return Math.max(0, Math.min(max, current + event.delta * state.mouseWheelLineStep));
					});
				};

				if (state.stackedLayout) {
					const isStackedWorktreeEvent = state.stackedWorktreePaneTop !== undefined
						&& state.stackedWorktreePaneBottom !== undefined
						&& event.y !== undefined
						&& event.y >= state.stackedWorktreePaneTop
						&& event.y <= state.stackedWorktreePaneBottom;
					if (isStackedWorktreeEvent) {
						scrollWorktrees();
						continue;
					}

					const isStackedSelectionEvent = state.stackedSelectionPaneTop !== undefined
						&& state.stackedSelectionPaneBottom !== undefined
						&& event.y !== undefined
						&& event.y >= state.stackedSelectionPaneTop
						&& event.y <= state.stackedSelectionPaneBottom;
					if (isStackedSelectionEvent) {
						setSelectionScrollOffset(current => Math.max(0, Math.min(state.maxSelectionScrollOffset, current + event.delta * state.mouseWheelLineStep)));
					}
					continue;
				}

				const isBodyPaneEvent = state.bodyPaneTop !== undefined
					&& state.bodyPaneBottom !== undefined
					&& event.y !== undefined
					&& event.y >= state.bodyPaneTop
					&& event.y <= state.bodyPaneBottom;
				if (!isBodyPaneEvent) {
					continue;
				}

				const isSelectionPaneEvent = state.selectionPaneLeft !== undefined
					&& event.x !== undefined
					&& event.x >= state.selectionPaneLeft;
				if (isSelectionPaneEvent) {
					setSelectionScrollOffset(current => Math.max(0, Math.min(state.maxSelectionScrollOffset, current + event.delta * state.mouseWheelLineStep)));
					continue;
				}
				const isWorktreePaneEvent = event.x === undefined
					|| state.worktreePaneRight === undefined
					|| event.x <= state.worktreePaneRight;
				if (isWorktreePaneEvent) {
					scrollWorktrees();
				}
			}
		};

		if (stdout.isTTY) {
			stdout.write(ENABLE_MOUSE_TRACKING);
		}
		stdin.on('data', onData);
		return () => {
			stdin.off('data', onData);
			if (stdout.isTTY) {
				stdout.write(DISABLE_MOUSE_TRACKING);
			}
		};
	}, [stdin, stdout]);

	useEffect(() => {
		if (listPaneViewportHeight === undefined) {
			setWorktreeScrollOffset(0);
			return;
		}
		setWorktreeScrollOffset(current => {
			const max = Math.max(0, visibleRows.length - listPaneViewportHeight);
			if (selectedIndex < current) {
				return Math.max(0, selectedIndex);
			}
			if (selectedIndex >= current + listPaneViewportHeight) {
				return Math.max(0, Math.min(max, selectedIndex - listPaneViewportHeight + 1));
			}
			return Math.min(current, max);
		});
	}, [selectedIndex, listPaneViewportHeight, visibleRows.length]);

	useEffect(() => {
		if (!showLogPanel && !isLogOverlayOpen) {
			setLogScrollOffset(0);
			return;
		}
		setLogScrollOffset(current => Math.min(current, maxLogScrollOffset));
	}, [showLogPanel, isLogOverlayOpen, maxLogScrollOffset]);

	useEffect(() => {
		setSelectionScrollOffset(current => Math.min(current, maxSelectionScrollOffset));
	}, [maxSelectionScrollOffset]);

	useEffect(() => {
		if (!isHelpOverlayOpen) {
			setHelpScrollOffset(0);
			return;
		}
		setHelpScrollOffset(current => Math.min(current, maxHelpScrollOffset));
	}, [isHelpOverlayOpen, maxHelpScrollOffset]);

	if (isHelpOverlayOpen) {
		return (
			<HelpWindow
				setupAvailable={model.setupAvailable}
				editorAvailable={model.editorAvailable}
				width={Math.max(1, rootWidth - 1)}
				height={rootHeight}
				scrollOffset={helpScrollOffset}
			/>
		);
	}

	const safeActiveBranch = model.activeBranch === null ? '-' : sanitizeInlineText(model.activeBranch);
	const safeSelectedBranch = selected === undefined ? '-' : sanitizeInlineText(selected.branch);
	const safeVisibleStatusMessage = sanitizeInlineText(visibleStatus.message);
	const safeModelStatusMessage = sanitizeInlineText(model.status.message);
	const safeCompletedAlert = completedAlert === null ? null : sanitizeInlineText(completedAlert);

	if (isLogOverlayOpen) {
		return (
			<FloatingLogWindow
				logs={model.logs}
				parsedLines={parsedLogLines}
				width={Math.max(1, rootWidth - 1)}
				height={rootHeight}
				scrollOffset={logScrollOffset}
			/>
		);
	}
	if (minimalLayout) {
		return (
			<Box width={rootWidth} height={rootHeight} flexDirection="column">
				<Text bold color="green" wrap="truncate-end">
					A:{safeActiveBranch}
				</Text>
				{rootHeight >= 2 ? <Text wrap="truncate-end">S:{safeSelectedBranch}</Text> : null}
				{rootHeight >= 3 ? <Text wrap="truncate-end">{confirmationOpen ? `D:${safeVisibleStatusMessage}` : `T:${model.status.kind}`}</Text> : null}
				{rootHeight >= 4 ? (
					confirmationOpen
						? <Text dimColor wrap="truncate-end">d/y confirm · Esc/n/q cancel</Text>
						: <Text dimColor wrap="truncate-end">↑↓jk/↵{model.setupAvailable ? 'i' : ''}{model.editorAvailable ? 'e' : ''}odLq</Text>
				) : null}
			</Box>
		);
	}

	if (compactLayout) {
		return (
			<Box width={rootWidth} height={rootHeight} flexDirection="column">
				<Text bold color="green" wrap="truncate-end">
					Active: {safeActiveBranch}
				</Text>
				<Text wrap="truncate-end">Selected: {safeSelectedBranch}</Text>
				{safeCompletedAlert
					? <Text color="green" wrap="truncate-end">✔ {safeCompletedAlert}</Text>
					: model.status.kind === 'setting-up' || model.status.kind === 'starting' || model.status.kind === 'stopping' ? (
						<Spinner label={`Status: ${model.status.kind} — ${safeModelStatusMessage}`} />
					) : (
						<Text wrap="truncate-end">Status: {visibleStatus.kind} — {safeVisibleStatusMessage}</Text>
					)}
				<Text dimColor wrap="truncate-end">
					{confirmationOpen
						? 'Keys: d/y confirm | Esc/n/q cancel'
						: `Keys: ↑↓/jk g/G / Filter ↵${model.setupAvailable ? ' i' : ''}${model.editorAvailable ? ' e' : ''} o d L s r q · Resize terminal for split view`}
				</Text>
			</Box>
		);
	}

	return (
		<Box width={rootWidth} height={rootHeight} flexDirection="column">
			<Header repoName={model.repoName} activeBranch={model.activeBranch} status={visibleStatus} />
			<Box flexDirection={stackedLayout ? 'column' : 'row'} flexGrow={stackedLayout ? 0 : 1} flexShrink={1}>
				<WorktreeList
					rows={visibleRows}
					selectedIndex={selectedIndex}
					width={stackedLayout ? bodyWidth : listWidth}
					height={paneHeight}
					stacked={stackedLayout}
					scrollOffset={worktreeScrollOffset}
					filterQuery={filterQuery}
					isFilterInputOpen={isFilterInputOpen}
					totalRowCount={model.rows.length}
				/>
				<ActionPanel selectedRow={selected} activePath={model.activePath} setupAvailable={model.setupAvailable} stacked={stackedLayout} width={stackedLayout ? bodyWidth : actionWidth} height={paneHeight} compactDetails={compactDetailPane} scrollOffset={selectionScrollOffset} />
			</Box>
			{showLogPanel ? <LogPanel logs={model.logs} parsedLines={parsedLogLines} width={bodyWidth} height={logPaneHeight} scrollOffset={logScrollOffset} /> : null}
			<ShortcutBar setupAvailable={model.setupAvailable} editorAvailable={model.editorAvailable} confirmationOpen={confirmationOpen} filterOpen={isFilterInputOpen} />
			{safeCompletedAlert ? (
				<Box position="absolute" top={1} right={2}>
					<Alert variant="success">{safeCompletedAlert}</Alert>
				</Box>
			) : null}
		</Box>
	);
}

const MemoizedAppShell = memo(AppShell);
