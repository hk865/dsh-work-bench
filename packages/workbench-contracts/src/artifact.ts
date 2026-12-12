/** Content-addressed immutable bodies. WorkGraph material access checks integrity and exact
 * read authorization; storing or reading a body never establishes business truth. */
import { utf8ByteLength } from './utf8.js';
import { sha256Hex } from "./fingerprint.js";
import type { RunRef, SourceRefV1 } from "./dispatch.js";
import type { QueryRunRef } from "./query-job.js";
export const ARTIFACT_MAX_SIZE_BYTES = 256 * 1024;
/** Identical body/contentType retains the first recorded reference and owner.
 * Reads require matching owner identity (Host historical reads go by project and
 * workspace); material grants were deleted (decision 34). TaskAttempt ownership
 * alone grants no Run principal access. */
export type ArtifactRef = {
    kind: "artifact";
    contentType: string;
    digest: string;
    sizeBytes: number;
    source: SourceRefV1;
};
/** query additive read principal: query runs retain their own full identity. */
export type ArtifactOwnerRunRef = RunRef | QueryRunRef;
export type ArtifactRecord = {
    ref: ArtifactRef;
    body: string;
    sourceRefs: SourceRefV1[];
    ownerRunRef?: ArtifactOwnerRunRef | null;
    /** History is always marked. Other legacy reads make no currentness assertion. */
    applicability?: 'current' | 'historical_explanation';
};
/** Body digest: SHA-256 of the UTF-8 body, lowercase hex (content addressing key). */
export function artifactBodyDigest(body: string): string {
    return sha256Hex(body);
}
export function artifactBodySize(body: string): number {
    return utf8ByteLength(body);
}
