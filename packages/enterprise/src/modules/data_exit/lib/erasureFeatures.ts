import type { PrivacyEraseMode, PrivacyHardDeletePolicy } from '@open-mercato/shared/modules/privacy'
import type { DataExitRun } from '../data/entities'

export function requiredFeaturesForErasureMode(
  mode: PrivacyEraseMode,
  hardDeletePolicy: PrivacyHardDeletePolicy = 'strict',
): string[] {
  if (mode === 'anonymize') return ['data_exit.subject_anonymize']
  if (hardDeletePolicy === 'fallback_anonymize') {
    return ['data_exit.subject_delete', 'data_exit.subject_anonymize']
  }
  return ['data_exit.subject_delete']
}

export function requiredFeaturesForRun(run: Pick<DataExitRun, 'kind' | 'erasurePolicy'>): string[] {
  if (run.kind === 'subject_anonymize') return ['data_exit.view', 'data_exit.subject_anonymize']
  if (run.kind === 'subject_delete') {
    return [
      'data_exit.view',
      ...requiredFeaturesForErasureMode('hard_delete', run.erasurePolicy ?? 'strict'),
    ]
  }
  return ['data_exit.view']
}
