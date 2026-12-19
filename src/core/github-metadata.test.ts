import {describe, expect, it} from 'vitest';
import {isGitHubMetadataHostAllowed, normalizePullRequestUrlForRepository, selectPrimaryPullRequest, type GitHubRepository} from './github-metadata.js';

const repository: GitHubRepository = {
	host: 'github.com',
	owner: 'acme',
	name: 'worktree-command-tui',
};

describe('isGitHubMetadataHostAllowed', () => {
	it('allows public GitHub hosts but blocks arbitrary remote hosts by default', () => {
		expect(isGitHubMetadataHostAllowed('github.com')).toBe(true);
		expect(isGitHubMetadataHostAllowed('www.github.com')).toBe(false);
		expect(isGitHubMetadataHostAllowed('github.evil.test')).toBe(false);
	});
});

describe('normalizePullRequestUrlForRepository', () => {
	it('keeps HTTPS PR URLs on the repository host', () => {
		expect(normalizePullRequestUrlForRepository('https://github.com/acme/worktree-command-tui/pull/42', repository, 42)).toBe('https://github.com/acme/worktree-command-tui/pull/42');
		expect(normalizePullRequestUrlForRepository('https://github.com/Acme/Worktree-Command-TUI/pull/42', repository, 42)).toBe('https://github.com/Acme/Worktree-Command-TUI/pull/42');
	});
	it('rejects non-HTTPS, custom-scheme, and host-mismatched PR URLs', () => {
		expect(normalizePullRequestUrlForRepository('http://github.com/acme/worktree-command-tui/pull/42', repository, 42)).toBeNull();
		expect(normalizePullRequestUrlForRepository('vscode://file/tmp/worktree', repository, 42)).toBeNull();
		expect(normalizePullRequestUrlForRepository('https://evil.test/acme/worktree-command-tui/pull/42', repository, 42)).toBeNull();
		expect(normalizePullRequestUrlForRepository('https://github.com/evil/worktree-command-tui/pull/42', repository, 42)).toBeNull();
		expect(normalizePullRequestUrlForRepository('https://github.com/acme/worktree-command-tui/issues/42', repository, 42)).toBeNull();
		expect(normalizePullRequestUrlForRepository('https://github.com/acme/worktree-command-tui/pull/42?tab=files', repository, 42)).toBeNull();
	});
});

describe('selectPrimaryPullRequest', () => {
	it('prefers an OPEN pull request over earlier closed or merged pull requests', () => {
		const selected = selectPrimaryPullRequest([
			{number: 10, title: 'Old merged', url: 'https://github.com/acme/worktree-command-tui/pull/10', state: 'MERGED', isDraft: false, baseRefName: 'main'},
			{number: 11, title: 'Current open', url: 'https://github.com/acme/worktree-command-tui/pull/11', state: 'OPEN', isDraft: true, baseRefName: 'main'},
		]);
		expect(selected?.number).toBe(11);
	});
});
