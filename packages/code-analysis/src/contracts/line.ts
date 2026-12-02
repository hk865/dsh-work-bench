export type RepoKey = string;
export type LineRef = { repoKey: RepoKey; folder: string; branch: string };
export type CheckoutIdentity = LineRef & { firstCommit: string | null };
