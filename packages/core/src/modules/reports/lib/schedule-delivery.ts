import { createHash } from 'node:crypto'

export type RecipientEvaluation = {
  userId: string
  email: string
  /** False when the recipient lacks `reports.view`, folder access or dataset visibility. */
  allowed: boolean
  userFeatures: ReadonlySet<string>
}

export type DeliveryGroup = {
  /** Identity the group's single execution runs as. */
  runAsUserId: string
  emails: string[]
  /** Users in the group (stored-file link fallback ownership). */
  userIds: string[]
}

export type DeliveryPlan = {
  groups: DeliveryGroup[]
  skipped: string[]
}

/** Stable fingerprint of a feature set (order-independent). */
export function featureFingerprint(features: ReadonlySet<string>): string {
  return createHash('sha256').update(Array.from(features).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join('\n')).digest('hex')
}

/**
 * Plan one execution per visibility group (decision D8). Recipients without
 * access are skipped. On `rowScope: 'organization'` datasets recipients with
 * the same feature set see the same rows, so they share one execution; on
 * every other dataset each recipient runs alone.
 */
export function planRecipientDelivery(
  evaluations: readonly RecipientEvaluation[],
  rowScope: 'organization' | 'user' | undefined,
): DeliveryPlan {
  const skipped: string[] = []
  const groups = new Map<string, DeliveryGroup>()
  for (const evaluation of evaluations) {
    if (!evaluation.allowed) {
      skipped.push(evaluation.email)
      continue
    }
    const key = rowScope === 'organization' ? `features:${featureFingerprint(evaluation.userFeatures)}` : `user:${evaluation.userId}`
    const existing = groups.get(key)
    if (existing) {
      existing.emails.push(evaluation.email)
      existing.userIds.push(evaluation.userId)
    }
    else groups.set(key, { runAsUserId: evaluation.userId, emails: [evaluation.email], userIds: [evaluation.userId] })
  }
  return { groups: Array.from(groups.values()), skipped }
}
