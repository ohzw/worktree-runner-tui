import {render} from 'ink-testing-library';
import {describe, expect, it} from 'vitest';
import {HelpWindow, getHelpLineCount} from './HelpWindow.js';

describe('HelpWindow', () => {
	it('clips help rows within short viewports and renders a scrollbar', () => {
		const totalLines = getHelpLineCount(true, true);
		expect(totalLines).toBeGreaterThan(10);

		const {lastFrame} = render(
			<HelpWindow setupAvailable={true} editorAvailable={true} width={80} height={10} scrollOffset={0} />,
		);
		const frame = lastFrame() ?? '';
		const lines = frame.split('\n');
		expect(lines.length).toBeLessThanOrEqual(10);
		expect(frame).toContain('Keyboard Help');
		expect(frame).toContain('█');
	});

	it('reveals later help entries when scrolled down', () => {
		const {lastFrame} = render(
			<HelpWindow setupAvailable={true} editorAvailable={true} width={80} height={10} scrollOffset={20} />,
		);
		const frame = lastFrame() ?? '';
		expect(frame).toContain('cancel delete confirmation');
	});
});
