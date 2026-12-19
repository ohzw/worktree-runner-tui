import React from 'react';
import {Box, Text} from 'ink';
import {getScrollbarThumbRows, sliceListViewport} from '../terminal/viewport.js';

interface HelpLine {
	section: string;
	binding: string;
	description: string;
}

function buildHelpLines(setupAvailable: boolean, editorAvailable: boolean): HelpLine[] {
	const lines: HelpLine[] = [
		{section: 'Movement', binding: '↑↓/jk', description: 'move selection'},
		{section: 'Movement', binding: 'g/G', description: 'first/last'},
		{section: 'Scroll', binding: 'Wheel', description: 'pane under cursor'},
		{section: 'Scroll', binding: 'PageUp/PageDn', description: 'selection page'},
		{section: 'Logs', binding: 'L', description: 'full-screen logs'},
		{section: 'Logs', binding: '[/]', description: 'scroll log'},
		{section: 'Actions', binding: 'Enter', description: 'start/switch/restart worktree'},
		{section: 'Filter', binding: '/', description: 'filter by branch, path, or pull request'},
		{section: 'Filter', binding: 'Esc', description: 'clear filter'},
	];
	if (setupAvailable) {
		lines.push({section: 'Actions', binding: 'i', description: 'setup selected worktree'});
	}
	if (editorAvailable) {
		lines.push({section: 'Actions', binding: 'e', description: 'open selected worktree in editor'});
	}
	lines.push(
		{section: 'Actions', binding: 'o', description: 'open selected pull request'},
		{section: 'Actions', binding: 'd', description: 'arm worktree deletion'},
		{section: 'Actions', binding: 's', description: 'stop active session'},
		{section: 'Actions', binding: 'r', description: 'refresh'},
		{section: 'Actions', binding: 'q/Esc', description: 'quit'},
		{section: 'Help', binding: 'Esc/q/?', description: 'close help'},
		{section: 'Help', binding: 'd/y', description: 'confirm delete after arming'},
		{section: 'Help', binding: 'Esc/n/q', description: 'cancel delete confirmation'},
	);
	return lines;
}

export function getHelpLineCount(setupAvailable: boolean, editorAvailable: boolean): number {
	return buildHelpLines(setupAvailable, editorAvailable).length;
}

export function HelpWindow({
	setupAvailable,
	editorAvailable,
	width,
	height,
	scrollOffset = 0,
}: {
	setupAvailable: boolean;
	editorAvailable: boolean;
	width: number;
	height: number;
	scrollOffset?: number;
}) {
	const lines = buildHelpLines(setupAvailable, editorAvailable);
	const viewport = sliceListViewport(lines, Math.max(1, height - 4), scrollOffset);
	const showScrollbar = lines.length > viewport.viewportHeight;
	const scrollbarThumbRows = showScrollbar
		? getScrollbarThumbRows(lines.length, viewport.viewportHeight, viewport.scrollOffset)
		: new Set<number>();
	let previousSection = viewport.startIndex > 0 ? lines[viewport.startIndex - 1]!.section : '';

	return (
		<Box width={width} height={height} borderStyle="round" borderColor="blue" flexDirection="column" paddingX={1} overflow="hidden">
			<Text bold color="blue" wrap="truncate-end">Keyboard Help</Text>
			<Text dimColor wrap="truncate-end">Primary shortcuts are shown in the status footer. Advanced shortcuts live here.</Text>
			<Box height={viewport.viewportHeight} flexDirection="column" overflow="hidden">
				{viewport.visibleItems.map((line, index) => {
					const section = line.section === previousSection ? '' : line.section;
					previousSection = line.section;
					return (
						<Box key={`${line.section}-${line.binding}`} flexDirection="row">
							<Box flexGrow={1} flexShrink={1} flexDirection="row">
								<Box width={10}><Text dimColor wrap="truncate-end">{section}</Text></Box>
								<Box width={16}><Text color="white" wrap="truncate-end">{line.binding}</Text></Box>
								<Text dimColor wrap="truncate-end">{line.description}</Text>
							</Box>
							{showScrollbar ? (
								<Text color={scrollbarThumbRows.has(index) ? 'blue' : 'gray'} dimColor={!scrollbarThumbRows.has(index)}>
									{scrollbarThumbRows.has(index) ? '█' : '│'}
								</Text>
							) : null}
						</Box>
					);
				})}
			</Box>
		</Box>
	);
}
