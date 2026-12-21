import { createHash } from 'node:crypto'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { hasFeature } from '@open-mercato/shared/security/features'
import { collectQuerySubscribers, entityIdToEventEntity } from '@open-mercato/shared/lib/query/query-extension-runner'

/**
 * Row scope of a dataset. `'user'` (the default, fail-safe) means row-level
 * RBAC (`*.querying` subscribers) may narrow rows per user, so results are
 * never shared between users. `'organization'` declares that every user with
 * the same relevant features sees the same rows; it is ignored (fail-safe
 * `'user'`) as soon as a `*.querying` subscriber is registered for the
 * dataset's entity, since that subscriber may narrow rows per user.
 */
export function datasetRowScope(dataset: Pick<Dataset, 'rowScope'> & Partial<Pick<Dataset, 'entityType'>>): 'organization' | 'user' {
  if (dataset.rowScope !== 'organization') return 'user'
  if (dataset.entityType && collectQuerySubscribers(`${entityIdToEventEntity(dataset.entityType)}.querying`).length > 0) return 'user'
  return 'organization'
}

/** Features that decide what a user can see of `datasets` (discovery + field ACL). */
export function relevantDatasetFeatures(datasets: readonly Dataset[]): string[] {
  const out = new Set<string>()
  for (const dataset of datasets) {
    for (const feature of dataset.requiredFeatures ?? []) out.add(feature)
    for (const features of Object.values(dataset.fieldAcl ?? {})) {
      for (const feature of features) out.add(feature)
    }
  }
  return Array.from(out).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * Visibility fingerprint (spec 3 §7): hash of the relevant features the user
 * holds (wildcard-aware), plus the user id only when the dataset's rows depend
 * on the user (`rowScope: 'user'`). Two users with the same fingerprint see
 * the same result, so cached and materialised results may be shared.
 */
export function visibilityFingerprint(input: {
  dataset: Dataset
  joinedDatasets?: readonly Dataset[]
  userFeatures: ReadonlySet<string> | readonly string[]
  userId?: string | null
}): string {
  const granted = Array.from(input.userFeatures)
  const datasets = [input.dataset, ...(input.joinedDatasets ?? [])]
  const held = relevantDatasetFeatures(datasets).filter((feature) => hasFeature(granted, feature))
  const scope = datasets.some((dataset) => datasetRowScope(dataset) === 'user') ? `u:${input.userId ?? ''}` : 'org'
  const digest = createHash('sha256').update(`${datasets.map((d) => d.id).join(',')}|${held.join('|')}|${scope}`).digest('hex')
  return `${scope === 'org' ? 'o' : 'u'}_${digest.slice(0, 24)}`
}
