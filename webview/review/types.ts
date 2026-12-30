export interface DiffBlock {
  id: number;
  type: 'add' | 'del' | 'mod';
  leftStart: number;
  leftEnd: number;
  isLeftEmpty: boolean;
  rightStart: number;
  rightEnd: number;
  isRightEmpty: boolean;
  delCount?: number;
  addCount?: number;
  /** The new lines as git sees them, with their line endings. */
  addedLines?: string[];
  staged: boolean;
  patchContent: string;
}

export interface FocusTarget {
  focusLine: number;
  focusOffset?: number;
}

export interface HistoryState {
  content: string;
  scrollTop: number;
}

export interface ReviewState {
  filePath: string;
  fileName: string;
  fileDir: string;
  diff: string;
  stagedDiff?: string;
  baseContent: string;
  currentContent: string;
  baseLines: string[];
  currentLines: string[];
  filesList: string[];
  currentFileIndex: number;
  blocks: DiffBlock[];
  currentDiffIndex: number;
  readOnly: boolean;
  focusTarget: FocusTarget | null;
  baseTitle?: string;
  targetTitle?: string;
  pendingJumpDirection?: number | null;
  pendingFromFileList?: boolean | null;
  activeBlockId?: number | null;
}
