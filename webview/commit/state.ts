import type { CommitState } from './types.ts';

export const state: CommitState = {
  activeTab: 'commit',
  files: [],
  changesCount: 0,
  unversionedCount: 0,
  selectedFile: null,
  checkedFiles: new Set<string>(),
  showDiff: false,
  diffData: null,
  commitMessage: '',
  isAmend: false,
  recentMessages: [],
  stashes: [],
  expandChanges: true,
  expandUnversioned: true,
  showPaths: true,
  viewOptionsOpen: false,
  groupBy: 'none',
  groupByDirectory: false,
  groupByModule: false,
  repoName: 'Project',
  expandedFolders: new Set<string>(),
  collapsedFolders: new Set<string>(),
  expandAllFolders: null,
  showIgnoredFiles: true,
  showSkippedWorktree: false,
  commitOptionsOpen: false,
  recentOpen: false,
  isGeneratingAi: false,
  conflictInfo: null,
  splitRatio: 0.6,
  changelists: [],
  activeChangelist: 'Changes',
};

/**
 * The commit message to show when git suggests one, as during a merge or a rebase. What the user
 * typed always stays; an untouched suggestion follows git, and goes away when the operation ends.
 */
export function followSuggestion(message: string, shown: string, suggested: string): string {
  return !message || message === shown ? suggested : message;
}
