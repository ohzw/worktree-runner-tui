export type ViewportSlice<T> = {
	visibleItems: T[];
	startIndex: number;
	viewportHeight: number;
	scrollOffset: number;
	maxScrollOffset: number;
};

export type TailViewportSlice<T> = ViewportSlice<T> & {
	topScrollOffset: number;
};

export function normalizeViewportHeight(viewportHeight: number): number {
	return Math.max(1, Math.trunc(viewportHeight));
}

export function clampScrollOffset(totalItems: number, viewportHeight: number, scrollOffset: number): number {
	const normalizedViewportHeight = normalizeViewportHeight(viewportHeight);
	const maxScrollOffset = Math.max(0, totalItems - normalizedViewportHeight);
	return Math.min(Math.max(Math.trunc(scrollOffset), 0), maxScrollOffset);
}

export function sliceListViewport<T>(items: readonly T[], viewportHeight: number, scrollOffset: number): ViewportSlice<T> {
	const normalizedViewportHeight = normalizeViewportHeight(viewportHeight);
	const maxScrollOffset = Math.max(0, items.length - normalizedViewportHeight);
	const effectiveScrollOffset = Math.min(Math.max(Math.trunc(scrollOffset), 0), maxScrollOffset);
	return {
		visibleItems: items.slice(effectiveScrollOffset, effectiveScrollOffset + normalizedViewportHeight),
		startIndex: effectiveScrollOffset,
		viewportHeight: normalizedViewportHeight,
		scrollOffset: effectiveScrollOffset,
		maxScrollOffset,
	};
}

export function sliceTailViewport<T>(items: readonly T[], viewportHeight: number, scrollOffset: number): TailViewportSlice<T> {
	const normalizedViewportHeight = normalizeViewportHeight(viewportHeight);
	const maxScrollOffset = Math.max(0, items.length - normalizedViewportHeight);
	const effectiveScrollOffset = Math.min(Math.max(Math.trunc(scrollOffset), 0), maxScrollOffset);
	const topScrollOffset = maxScrollOffset - effectiveScrollOffset;
	return {
		visibleItems: items.slice(topScrollOffset, topScrollOffset + normalizedViewportHeight),
		startIndex: topScrollOffset,
		viewportHeight: normalizedViewportHeight,
		scrollOffset: effectiveScrollOffset,
		maxScrollOffset,
		topScrollOffset,
	};
}

export function getScrollbarThumbRows(totalLines: number, viewportHeight: number, scrollOffset: number): Set<number> {
	const normalizedViewportHeight = normalizeViewportHeight(viewportHeight);
	if (totalLines <= normalizedViewportHeight) {
		return new Set();
	}

	const thumbSize = Math.max(1, Math.floor((normalizedViewportHeight / totalLines) * normalizedViewportHeight));
	const maxScrollOffset = Math.max(1, totalLines - normalizedViewportHeight);
	const effectiveScrollOffset = Math.min(Math.max(Math.trunc(scrollOffset), 0), maxScrollOffset);
	const thumbStart = Math.round((effectiveScrollOffset / maxScrollOffset) * (normalizedViewportHeight - thumbSize));
	const rows = new Set<number>();
	for (let index = 0; index < thumbSize; index += 1) {
		rows.add(thumbStart + index);
	}
	return rows;
}

function isZeroWidthCodePoint(codePoint: number): boolean {
	return codePoint === 0
		|| (codePoint >= 0x0300 && codePoint <= 0x036F)
		|| (codePoint >= 0x1AB0 && codePoint <= 0x1AFF)
		|| (codePoint >= 0x1DC0 && codePoint <= 0x1DFF)
		|| (codePoint >= 0x200B && codePoint <= 0x200F)
		|| (codePoint >= 0x20D0 && codePoint <= 0x20FF)
		|| (codePoint >= 0xFE00 && codePoint <= 0xFE0F)
		|| (codePoint >= 0xFE20 && codePoint <= 0xFE2F)
		|| (codePoint >= 0xE0100 && codePoint <= 0xE01EF);
}

function isWideCodePoint(codePoint: number): boolean {
	return (codePoint >= 0x1100 && codePoint <= 0x115F)
		|| codePoint === 0x2329
		|| codePoint === 0x232A
		|| (codePoint >= 0x2E80 && codePoint <= 0x303E)
		|| (codePoint >= 0x3040 && codePoint <= 0xA4CF)
		|| (codePoint >= 0xAC00 && codePoint <= 0xD7A3)
		|| (codePoint >= 0xF900 && codePoint <= 0xFAFF)
		|| (codePoint >= 0xFE10 && codePoint <= 0xFE19)
		|| (codePoint >= 0xFE30 && codePoint <= 0xFE6F)
		|| (codePoint >= 0xFF00 && codePoint <= 0xFF60)
		|| (codePoint >= 0xFFE0 && codePoint <= 0xFFE6)
		|| (codePoint >= 0x1F300 && codePoint <= 0x1FAFF)
		|| (codePoint >= 0x20000 && codePoint <= 0x3FFFD);
}

export function getCodePointDisplayWidth(codePoint: number): number {
	if (isZeroWidthCodePoint(codePoint)) {
		return 0;
	}
	return isWideCodePoint(codePoint) ? 2 : 1;
}

export function getStringDisplayWidth(value: string): number {
	let width = 0;
	for (const char of value) {
		const codePoint = char.codePointAt(0);
		if (codePoint !== undefined) {
			width += getCodePointDisplayWidth(codePoint);
		}
	}
	return width;
}

export function truncateToDisplayWidth(value: string, maxWidth: number): string {
	const safeMax = Math.max(0, Math.trunc(maxWidth));
	if (safeMax === 0) {
		return '';
	}
	if (getStringDisplayWidth(value) <= safeMax) {
		return value;
	}
	if (safeMax === 1) {
		return '…';
	}
	const targetWidth = safeMax - 1;
	let result = '';
	let usedWidth = 0;
	for (const char of value) {
		const codePoint = char.codePointAt(0);
		const charWidth = codePoint === undefined ? 0 : getCodePointDisplayWidth(codePoint);
		if (usedWidth + charWidth > targetWidth) {
			break;
		}
		result += char;
		usedWidth += charWidth;
	}
	return `${result}…`;
}

export function wrapTextToWidth(value: string, maxWidth: number): string[] {
	const safeMax = Math.max(1, Math.trunc(maxWidth));
	if (value.length === 0 || getStringDisplayWidth(value) <= safeMax) {
		return [value];
	}

	const lines: string[] = [];
	let current = '';
	let currentWidth = 0;
	for (const char of value) {
		const codePoint = char.codePointAt(0);
		const charWidth = codePoint === undefined ? 0 : getCodePointDisplayWidth(codePoint);
		if (currentWidth + charWidth > safeMax && current.length > 0) {
			if (char === ' ') {
				lines.push(current);
				current = '';
				currentWidth = 0;
				continue;
			}
			const lastSpaceIndex = current.lastIndexOf(' ');
			if (lastSpaceIndex > 0) {
				const head = current.slice(0, lastSpaceIndex);
				const tail = current.slice(lastSpaceIndex + 1);
				lines.push(head);
				current = tail;
				currentWidth = getStringDisplayWidth(tail);
				if (currentWidth + charWidth > safeMax && current.length > 0) {
					lines.push(current);
					current = '';
					currentWidth = 0;
				}
			} else {
				lines.push(current);
				current = '';
				currentWidth = 0;
			}
		}
		current += char;
		currentWidth += charWidth;
	}
	if (current.length > 0 || lines.length === 0) {
		lines.push(current);
	}
	return lines;
}
