import {EventEmitter} from 'node:events';
import {expect, it, vi} from 'vitest';
import {debounceResizeListeners, isResizeSourceDebounced} from './debounced-resize.js';

it('debounces resize listeners registered through a patched event source', () => {
	vi.useFakeTimers();
	try {
		const source = new EventEmitter();
		const restore = debounceResizeListeners(source, 100);
		const resizeListener = vi.fn();
		source.on('resize', resizeListener);

		source.emit('resize');
		source.emit('resize');
		source.emit('resize');
		vi.advanceTimersByTime(99);
		expect(resizeListener).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);
		expect(resizeListener).toHaveBeenCalledTimes(1);

		restore();
	} finally {
		vi.useRealTimers();
	}
});

it('restores direct resize delivery when cleanup runs', () => {
	vi.useFakeTimers();
	try {
		const source = new EventEmitter();
		const restore = debounceResizeListeners(source, 100);
		restore();

		const resizeListener = vi.fn();
		source.on('resize', resizeListener);
		source.emit('resize');

		expect(resizeListener).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});

it('also debounces addListener/removeListener and tracks debounced state', () => {
	vi.useFakeTimers();
	try {
		const source = new EventEmitter();
		expect(isResizeSourceDebounced(source)).toBe(false);
		const restore = debounceResizeListeners(source, 100);
		expect(isResizeSourceDebounced(source)).toBe(true);

		const resizeListener = vi.fn();
		source.addListener('resize', resizeListener);
		source.emit('resize');
		source.emit('resize');
		vi.advanceTimersByTime(100);
		expect(resizeListener).toHaveBeenCalledTimes(1);

		source.removeListener('resize', resizeListener);
		source.emit('resize');
		vi.advanceTimersByTime(100);
		expect(resizeListener).toHaveBeenCalledTimes(1);

		restore();
		expect(isResizeSourceDebounced(source)).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});
