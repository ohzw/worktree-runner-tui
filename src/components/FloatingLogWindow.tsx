import {LogPanel, type LogLineSpec} from './LogPanel.js';
import type {AppLogEntry} from '../core/runtime.js';

export function FloatingLogWindow({
	logs,
	parsedLines,
	width,
	height,
	scrollOffset,
}: {
	logs: AppLogEntry[];
	parsedLines?: readonly LogLineSpec[];
	width: number;
	height: number;
	scrollOffset: number;
}) {
	return (
		<LogPanel
			logs={logs}
			parsedLines={parsedLines}
			width={width}
			height={height}
			scrollOffset={scrollOffset}
			title="Logs (*.log · tail 120 · full screen)"
		/>
	);
}
