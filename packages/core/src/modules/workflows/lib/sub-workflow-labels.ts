/**
 * Workflows Module - reserved sub-workflow parent linkage labels (#13906)
 *
 * The engine stores `parentInstanceId`, `parentStepId`, and
 * `parentStepInstanceId` in `metadata.labels` when a `SUB_WORKFLOW` step
 * starts a child run. External callers starting standalone instances through
 * `POST /api/workflows/instances` must never be able to set these engine-owned
 * labels, and the resume path validates the UUID shape before querying.
 */

export const RESERVED_SUB_WORKFLOW_PARENT_LABELS = [
  'parentInstanceId',
  'parentStepId',
  'parentStepInstanceId',
] as const

export type ReservedSubWorkflowParentLabel = (typeof RESERVED_SUB_WORKFLOW_PARENT_LABELS)[number]

const RESERVED_SUB_WORKFLOW_PARENT_LABEL_SET: ReadonlySet<string> = new Set(
  RESERVED_SUB_WORKFLOW_PARENT_LABELS,
)

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SubWorkflowParentLinkage {
  parentInstanceId: string
  parentStepId: string
  parentStepInstanceId: string
}

export function isSubWorkflowUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/**
 * Remove engine-owned sub-workflow parent linkage keys from caller-supplied
 * instance labels while preserving every unrelated user label.
 */
export function stripReservedSubWorkflowLabels(
  labels: Record<string, string> | null | undefined,
): Record<string, string> | undefined {
  if (!labels) return undefined
  const entries = Object.entries(labels).filter(
    ([key]) => !RESERVED_SUB_WORKFLOW_PARENT_LABEL_SET.has(key),
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/**
 * Parse and validate sub-workflow parent linkage labels from an instance's
 * metadata. Returns `null` if any required label is missing or if the UUID
 * fields are malformed.
 */
export function readSubWorkflowParentLinkage(
  labels: Record<string, string> | null | undefined,
): SubWorkflowParentLinkage | null {
  if (!labels) return null
  const parentInstanceId = labels.parentInstanceId
  const parentStepId = labels.parentStepId
  const parentStepInstanceId = labels.parentStepInstanceId
  if (
    !isSubWorkflowUuid(parentInstanceId) ||
    typeof parentStepId !== 'string' ||
    parentStepId.trim().length === 0 ||
    !isSubWorkflowUuid(parentStepInstanceId)
  ) {
    return null
  }
  return {
    parentInstanceId,
    parentStepId,
    parentStepInstanceId,
  }
}

export function hasAnySubWorkflowParentLabel(
  labels: Record<string, string> | null | undefined,
): boolean {
  if (!labels) return false
  return RESERVED_SUB_WORKFLOW_PARENT_LABELS.some((key) => Object.prototype.hasOwnProperty.call(labels, key))
}
