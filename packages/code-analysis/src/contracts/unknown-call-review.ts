export type CapturedPathV1 = {
  path: string;
  change: 'added' | 'modified' | 'deleted' | 'mode_changed';
};

export type WorkspaceBaselineEntryV1 =
  | { path: string; state: 'present'; mode: string; blobId: string }
  | { path: string; state: 'deleted' };

export type WorkspaceBaselineV1 = {
  schemaVersion: 1;
  headCommit: string;
  dirty: WorkspaceBaselineEntryV1[];
  digest: string;
};

export type WorkspaceChangeCaptureV1 = {
  schemaVersion: 1;
  baseCommit: string;
  headNow: string;
  runBaselineKnown: boolean;
  changed: CapturedPathV1[];
  notVisible: string[];
  notVisibleOmitted: number;
  digestBefore: string;
  digestAfter: string;
};
