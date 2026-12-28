import { z } from 'zod'

/**
 * Per-run record of agent-produced files that were NOT stored (file plane, #12),
 * persisted on `agent_runs.artifact_capture_failed_count` and
 * `artifact_capture_failure_reason`. It carries only a count and a reason, never
 * file names or content.
 */
export const ARTIFACT_CAPTURE_FAILURE_REASONS = ['encryption_unavailable', 'storage_unavailable'] as const

export type ArtifactCaptureFailureReason = (typeof ARTIFACT_CAPTURE_FAILURE_REASONS)[number]

export type ArtifactCaptureFailure = { count: number; reason: ArtifactCaptureFailureReason }

const failureReasonSchema = z.enum(ARTIFACT_CAPTURE_FAILURE_REASONS)

/** Reads the failure record off the run columns, or `null` when every file was stored. */
export function readRunArtifactCaptureFailure(
  run: { artifactCaptureFailedCount?: number | null; artifactCaptureFailureReason?: string | null } | null | undefined,
): ArtifactCaptureFailure | null {
  const count = run?.artifactCaptureFailedCount
  if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) return null
  const reason = failureReasonSchema.safeParse(run?.artifactCaptureFailureReason)
  if (!reason.success) return null
  return { count, reason: reason.data }
}

/**
 * Folds per-file failure reasons into one record. Encryption wins over storage:
 * it is the actionable cause an operator must fix before any file can be stored.
 */
export function summarizeArtifactCaptureFailures(
  reasons: readonly ArtifactCaptureFailureReason[],
): ArtifactCaptureFailure | null {
  if (reasons.length === 0) return null
  const reason = reasons.includes('encryption_unavailable') ? 'encryption_unavailable' : 'storage_unavailable'
  return { count: reasons.length, reason }
}
