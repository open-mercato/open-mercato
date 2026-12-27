import { createHash } from 'node:crypto'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { PipelineStageSnapshot } from './closureStage'
import type { DealStatusVocabulary } from './dealStatus'

export function dealStageApprovalDigest(
  vocabulary: DealStatusVocabulary,
  stage: Pick<PipelineStageSnapshot, 'id' | 'pipelineId' | 'label'> | null,
  defaultProbability: number | null,
  probability?: number | null,
) {
  const target = stage ? { id: stage.id, pipelineId: stage.pipelineId, label: stage.label } : null
  return createHash('sha256').update(JSON.stringify({ vocabulary, target, defaultProbability, probability })).digest('hex')
}

export async function staleDealStageApproval() {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(412, {
    code: 'stale_version',
    error: translate('ai_assistant.pendingActions.errors.stale_version', 'The record changed after this action was proposed. Ask for a fresh proposal.'),
  })
}
