export type CoreCallContext = {
  projectId: string;
  workspaceId?: string;
  signal: AbortSignal;
};
