export type SourceCaptureRef = {
  projectId: string;
  workspaceId: string;
  captureId: string;
  workspaceRevision: number;
  sourceDigest: string;
  configDigest: string;
  indexVersion: string;
};
