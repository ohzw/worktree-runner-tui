import {render} from 'ink-testing-library';
import {describe, expect, it} from 'vitest';
import {FloatingLogWindow} from './FloatingLogWindow.js';
import {buildLogLines} from './LogPanel.js';

describe('FloatingLogWindow', () => {
	it('renders full-screen log title and reuses pre-parsed lines', () => {
		const logs = [{name: 'dev.log', path: '/tmp/dev.log', content: 'line 1\nline 2'}];
		const parsedLines = buildLogLines(logs);
		const {lastFrame} = render(
			<FloatingLogWindow logs={logs} parsedLines={parsedLines} width={80} height={10} scrollOffset={0} />,
		);

		const frame = lastFrame() ?? '';
		expect(frame).toContain('Logs (*.log · tail 120 · full screen)');
		expect(frame).toContain('[dev.log]');
		expect(frame).toContain('line 2');
	});
});
