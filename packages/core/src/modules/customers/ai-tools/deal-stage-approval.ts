import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import type { CustomerDeal } from '../data/entities'
import type { PipelineStageSnapshot } from '../lib/closureStage'
import { dealStageApprovalDigest, staleDealStageApproval } from '../lib/dealStageApproval'
import type { DealStatusVocabulary } from '../lib/dealStatus'
import { resolveStageDefaultProbability } from '../lib/stageDefaultProbability'
import { resolveEm, toIso } from './_shared'
import type { CustomersToolContext } from './types'

/** Match the command's stage-entry rules without turning a derived value into an explicit override. */
export async function prepareDealStageApproval(ctx: CustomersToolContext, access: RecordReadGuard, input: {
  scope: { tenantId: string; organizationId: string }
  deal: CustomerDeal | null
  vocabulary: DealStatusVocabulary
  stage: Pick<PipelineStageSnapshot, 'id' | 'pipelineId' | 'label'> | null
  probability?: number | null
}) {
  const { scope, deal, vocabulary, stage, probability } = input
  const defaultProbability = stage && stage.id !== deal?.pipelineStageId && probability === undefined
    ? await resolveStageDefaultProbability(resolveEm(ctx), {
      stageId: stage.id, tenantId: scope.tenantId, organizationId: scope.organizationId,
    })
    : null
  const digest = dealStageApprovalDigest(vocabulary, stage, defaultProbability, probability)
  const updatedAt = toIso(deal?.updatedAt)
  // A create has no row timestamp, but the pending action still pins its stage under "new".
  const recordId = deal?.id ?? 'new'
  const recordVersion = `${deal ? updatedAt ?? 'unversioned' : 'new'}:${digest}`
  const approvedVersion = expectedRecordVersionFor(ctx, recordId)
  const missingLock = ctx.approvedPendingActionId && (!approvedVersion || (deal && !updatedAt))
  if (missingLock || (approvedVersion && approvedVersion !== recordVersion)) {
    throw await staleDealStageApproval()
  }
  const writeOptions = {
    ...(deal ? { expectedUpdatedAt: updatedAt } : {}),
    ...(ctx.approvedPendingActionId ? { query: { expectedDealStageVersion: digest } } : {}),
  }
  if (defaultProbability === null || defaultProbability === deal?.probability) {
    return { recordVersion, writeOptions, change: null }
  }
  const previous = deal?.probability ?? null
  const [before, after] = await access.projectRows(E.customers.customer_deal, [
    { id: recordId, probability: previous },
    { id: recordId, probability: defaultProbability },
  ])
  const { translate } = await resolveTranslations()
  if (before?.probability !== previous || after?.probability !== defaultProbability) {
    throw new CrudHttpError(403, translate('customers.errors.access_denied', 'Access denied'))
  }
  return {
    recordVersion, writeOptions,
    change: {
      before: deal ? { probability: previous } : {},
      after: { probability: defaultProbability },
      display: {
        fieldLabels: { probability: translate('customers.deals.detail.fields.probability', 'Probability') },
        before: deal ? { probability: previous === null ? '—' : `${previous}%` } : {},
        after: { probability: `${defaultProbability}%` },
      },
    },
  }
}
