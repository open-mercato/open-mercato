import { createHash } from 'node:crypto'
import type { PipelineStageSnapshot } from './closureStage'
import type { DealStatusVocabulary } from './dealStatus'

export function dealStageApprovalDigest(
  vocabulary: DealStatusVocabulary,
  stage: Pick<PipelineStageSnapshot, 'id' | 'pipelineId' | 'label'> | null,
  defaultProbability: number | null,
) {
  const target = stage ? { id: stage.id, pipelineId: stage.pipelineId, label: stage.label } : null
  return createHash('sha256').update(JSON.stringify({ vocabulary, target, defaultProbability })).digest('hex')
}
