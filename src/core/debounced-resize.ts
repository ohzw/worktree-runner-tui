type ResizeListener = (...args: unknown[]) => void;

interface ResizeEventSource {
	on(event: string | symbol, listener: ResizeListener): ResizeEventSource;
	off(event: string | symbol, listener: ResizeListener): ResizeEventSource;
	addListener?(event: string | symbol, listener: ResizeListener): ResizeEventSource;
	removeListener?(event: string | symbol, listener: ResizeListener): ResizeEventSource;
}

const DEBOUNCED_SOURCES = new WeakSet<object>();

export function isResizeSourceDebounced(source: object): boolean {
	return DEBOUNCED_SOURCES.has(source);
}

export function debounceResizeListeners(source: ResizeEventSource, debounceMs: number): () => void {
	const originalOn = source.on.bind(source);
	const originalOff = source.off.bind(source);
	const originalAddListener = source.addListener?.bind(source);
	const originalRemoveListener = source.removeListener?.bind(source);
	const resizeListeners = new Set<ResizeListener>();
	let resizeTimer: NodeJS.Timeout | undefined;
	let latestArgs: unknown[] = [];

	const emitDebouncedResize = (...args: unknown[]) => {
		latestArgs = args;
		clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			resizeTimer = undefined;
			const listeners = [...resizeListeners];
			for (const listener of listeners) {
				listener(...latestArgs);
			}
		}, debounceMs);
	};

	const wrappedOn = ((event: string | symbol, listener: ResizeListener) => {
		if (event === 'resize') {
			resizeListeners.add(listener);
			return source;
		}

		return originalOn(event, listener);
	}) as ResizeEventSource['on'];

	const wrappedOff = ((event: string | symbol, listener: ResizeListener) => {
		if (event === 'resize') {
			resizeListeners.delete(listener);
			return source;
		}

		return originalOff(event, listener);
	}) as ResizeEventSource['off'];

	originalOn('resize', emitDebouncedResize);
	DEBOUNCED_SOURCES.add(source);
	source.on = wrappedOn;
	source.off = wrappedOff;
	if (originalAddListener !== undefined) {
		source.addListener = ((event: string | symbol, listener: ResizeListener) => {
			if (event === 'resize') {
				resizeListeners.add(listener);
				return source;
			}

			return originalAddListener(event, listener);
		}) as ResizeEventSource['addListener'];
	}
	if (originalRemoveListener !== undefined) {
		source.removeListener = ((event: string | symbol, listener: ResizeListener) => {
			if (event === 'resize') {
				resizeListeners.delete(listener);
				return source;
			}

			return originalRemoveListener(event, listener);
		}) as ResizeEventSource['removeListener'];
	}

	return () => {
		clearTimeout(resizeTimer);
		DEBOUNCED_SOURCES.delete(source);
		originalOff('resize', emitDebouncedResize);
		source.on = originalOn as ResizeEventSource['on'];
		source.off = originalOff as ResizeEventSource['off'];
		if (originalAddListener !== undefined) {
			source.addListener = originalAddListener as ResizeEventSource['addListener'];
		}
		if (originalRemoveListener !== undefined) {
			source.removeListener = originalRemoveListener as ResizeEventSource['removeListener'];
		}
	};
}
