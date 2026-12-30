import * as vscode from 'vscode';
import type { BlameColors, BlameLook } from '../providers/blameColumn';

export interface AdvancedActionsSettings {
  fetchBranch: boolean;
  fetchBranchShallow: boolean;
  trackIntoCurrent: boolean;
}

export interface JetGitSettings {
  fontSize: {
    log: number;
    commit: number;
    merge: number;
  };
  ui: {
    advanced: AdvancedActionsSettings;
  };
  merge: {
    noFastForward: boolean;
  };
  blame: BlameLook & { enabled: boolean };
}

export const DEFAULT_JETGIT_SETTINGS: JetGitSettings = {
  fontSize: {
    log: 0,
    commit: 0,
    merge: 0,
  },
  ui: {
    advanced: {
      fetchBranch: false,
      fetchBranchShallow: false,
      trackIntoCurrent: false,
    },
  },
  merge: {
    noFastForward: false,
  },
  blame: {
    enabled: false,
    colors: 'age',
    nameWidth: 'fit',
    nameLength: 12,
    ellipsis: 'right',
  },
};

function clampFontSize(val: unknown): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return Math.min(28, Math.max(9, Math.round(num)));
}

function clampNameLength(val: unknown): number {
  const num = Math.round(Number(val));
  return Number.isFinite(num) ? Math.min(60, Math.max(3, num)) : DEFAULT_JETGIT_SETTINGS.blame.nameLength;
}

export function getJetGitSettings(): JetGitSettings {
  const cfg = vscode.workspace.getConfiguration('jetgit');
  return {
    fontSize: {
      log: clampFontSize(cfg.get<number>('fontSize.log', DEFAULT_JETGIT_SETTINGS.fontSize.log)),
      commit: clampFontSize(cfg.get<number>('fontSize.commit', DEFAULT_JETGIT_SETTINGS.fontSize.commit)),
      merge: clampFontSize(cfg.get<number>('fontSize.merge', DEFAULT_JETGIT_SETTINGS.fontSize.merge)),
    },
    ui: {
      advanced: {
        fetchBranch: cfg.get<boolean>(
          'ui.advanced.fetchBranch',
          DEFAULT_JETGIT_SETTINGS.ui.advanced.fetchBranch,
        ),
        fetchBranchShallow: cfg.get<boolean>(
          'ui.advanced.fetchBranchShallow',
          DEFAULT_JETGIT_SETTINGS.ui.advanced.fetchBranchShallow,
        ),
        trackIntoCurrent: cfg.get<boolean>(
          'ui.advanced.trackIntoCurrent',
          DEFAULT_JETGIT_SETTINGS.ui.advanced.trackIntoCurrent,
        ),
      },
    },
    merge: {
      noFastForward: cfg.get<boolean>(
        'merge.noFastForward',
        DEFAULT_JETGIT_SETTINGS.merge.noFastForward,
      ),
    },
    blame: {
      enabled: cfg.get<boolean>('blame.enabled', DEFAULT_JETGIT_SETTINGS.blame.enabled),
      colors: cfg.get<BlameColors>('blame.colors', DEFAULT_JETGIT_SETTINGS.blame.colors),
      nameWidth: cfg.get<BlameLook['nameWidth']>('blame.nameWidth', DEFAULT_JETGIT_SETTINGS.blame.nameWidth),
      nameLength: clampNameLength(cfg.get<number>('blame.nameLength', DEFAULT_JETGIT_SETTINGS.blame.nameLength)),
      ellipsis: cfg.get<BlameLook['ellipsis']>('blame.ellipsis', DEFAULT_JETGIT_SETTINGS.blame.ellipsis),
    },
  };
}

export async function updateJetGitSetting(key: string, value: unknown): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('jetgit');
  const inspected = cfg.inspect(key);
  const target =
    inspected && inspected.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await cfg.update(key, value, target);
}

export async function resetAllJetGitSettings(): Promise<void> {
  const keys = [
    'fontSize.log',
    'fontSize.commit',
    'fontSize.merge',
    'ui.advanced.fetchBranch',
    'ui.advanced.fetchBranchShallow',
    'ui.advanced.trackIntoCurrent',
    'merge.noFastForward',
    'blame.enabled',
    'blame.colors',
    'blame.nameWidth',
    'blame.nameLength',
    'blame.ellipsis',
  ];
  const cfg = vscode.workspace.getConfiguration('jetgit');
  for (const key of keys) {
    const inspected = cfg.inspect(key);
    if (inspected?.workspaceValue !== undefined) {
      await cfg.update(key, undefined, vscode.ConfigurationTarget.Workspace);
    }
    if (inspected?.globalValue !== undefined) {
      await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
    }
  }
}
