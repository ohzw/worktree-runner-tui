import {Box, Text} from 'ink';
import type {AppRow} from '../core/runtime.js';
import {projectPullRequest, projectWorktreeListRow, sanitizeInlineText} from '../core/worktree-projection.js';
import {getScrollbarThumbRows, getStringDisplayWidth, sliceListViewport, truncateToDisplayWidth} from '../terminal/viewport.js';

const DEFAULT_BRANCH_WIDTH = 24;
const PULL_REQUEST_ICONS = {
	OPEN: '\u{f407}', // Nerd Font nf-oct-git_pull_request
	DRAFT: '\u{f4dd}', // Nerd Font nf-oct-git_pull_request_draft
	CLOSED: '\u{f4dc}', // Nerd Font nf-oct-git_pull_request_closed
	MERGED: '\u{f419}', // Nerd Font nf-oct-git_merge
} as const;
type RowColor = 'cyan' | 'green' | 'red' | undefined;
type PullRequestIndicatorColor = 'green' | 'yellow' | 'red' | 'magenta' | undefined;

function getIndicator(state: ReturnType<typeof projectWorktreeListRow>['state']): string {
	if (state === 'active') {
		return '*';
	}
	if (state === 'invalid') {
		return '!';
	}
	if (state === 'external') {
		return '^';
	}
	return '-';
}

function getRowColor(projection: ReturnType<typeof projectWorktreeListRow>): RowColor {
	if (projection.state === 'active') {
		return 'green';
	}
	if (projection.isSelected) {
		return 'cyan';
	}
	if (projection.state === 'invalid') {
		return 'red';
	}
	return undefined;
}


export function WorktreeList({
	rows,
	selectedIndex,
	width,
	height,
	stacked,
	scrollOffset = 0,
	filterQuery = '',
	isFilterInputOpen = false,
	totalRowCount = rows.length,
}: {
	rows: AppRow[];
	selectedIndex: number;
	width?: number;
	height?: number;
	stacked: boolean;
	scrollOffset?: number;
	filterQuery?: string;
	isFilterInputOpen?: boolean;
	totalRowCount?: number;
}) {
	const viewport = sliceListViewport(rows, height === undefined ? rows.length : height - 3, scrollOffset);
	const contentViewportHeight = viewport.viewportHeight;
	const effectiveScrollOffset = viewport.scrollOffset;
	const visibleRows = viewport.visibleItems;
	const showScrollbar = height !== undefined && rows.length > contentViewportHeight;
	const scrollbarThumbRows = showScrollbar ? getScrollbarThumbRows(rows.length, contentViewportHeight, effectiveScrollOffset) : new Set<number>();
	const chromeColumns = showScrollbar ? 11 : 10;
	const branchWidth = width === undefined ? DEFAULT_BRANCH_WIDTH : Math.max(1, width - chromeColumns);
	const hasFilter = filterQuery.trim() !== '';
	const filterText = sanitizeInlineText(filterQuery);
	const title = hasFilter || isFilterInputOpen
		? `Worktrees /${filterText}${isFilterInputOpen ? '█' : ''} (${rows.length}/${totalRowCount})`
		: 'Worktrees';
	const emptyMessage = hasFilter || isFilterInputOpen || totalRowCount > 0
		? 'No worktrees match filter.'
		: 'No worktrees found.';

	return (
		<Box
			width={width}
			height={height}
			flexGrow={stacked ? 0 : 1}
			marginRight={stacked ? 0 : 1}
			borderStyle="round"
			borderColor="cyan"
			flexDirection="column"
			paddingX={1}
			overflowY="hidden"
		>
			<Text bold color="cyan" wrap="truncate-end">
				{title}
			</Text>
			{rows.length === 0 ? (
				<Text dimColor wrap="truncate-end">
					{emptyMessage}
				</Text>
			) : null}
			{visibleRows.map((row, index) => {
				const isSelected = index + effectiveScrollOffset === selectedIndex;
				const projection = projectWorktreeListRow(row, isSelected);
				const tagSuffix = projection.isMain ? ' [root]' : '';
				const tagWidth = getStringDisplayWidth(tagSuffix);
				const color = getRowColor(projection);
				const branchText = sanitizeInlineText(row.branch);
				const pullRequest = projectPullRequest(row);
				const pullRequestIcon = pullRequest.kind === 'found'
					? pullRequest.isDraft ? PULL_REQUEST_ICONS.DRAFT : PULL_REQUEST_ICONS[pullRequest.state]
					: undefined;
				const pullRequestIndicatorColor: PullRequestIndicatorColor = pullRequest.kind !== 'found'
					? undefined
					: pullRequest.isDraft
						? 'yellow'
						: pullRequest.state === 'OPEN'
							? 'green'
							: pullRequest.state === 'CLOSED' ? 'red' : 'magenta';
				const branchLabel = `${truncateToDisplayWidth(branchText, Math.max(1, branchWidth - tagWidth))}${tagSuffix}`;
				return (
					<Box key={row.path} flexDirection="row">
						<Box flexGrow={1} flexShrink={1}>
							<Text
								color={color}
								dimColor={!isSelected && color === undefined}
								bold={projection.state === 'active'}
								wrap="truncate-end"
							>
								{`${isSelected ? '>' : ' '} ${getIndicator(projection.state)} `}
								{pullRequestIcon === undefined ? ' ' : (
									<Text color={pullRequestIndicatorColor} dimColor={false}>
										{pullRequestIcon}
									</Text>
								)}
								{` ${branchLabel}`}
							</Text>
						</Box>
						{showScrollbar ? (
							<Text color={scrollbarThumbRows.has(index) ? 'cyan' : 'gray'} dimColor={!scrollbarThumbRows.has(index)}>
								{scrollbarThumbRows.has(index) ? '█' : '│'}
							</Text>
						) : null}
					</Box>
				);
			})}
		</Box>
	);
}
