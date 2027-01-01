import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { EvalSetOverflow } from '../lib/eval/evalSetOverflow'

export type EvalCaseStatusResult = { evalSetOverflow?: EvalSetOverflow }

export function formatEvalSetOverflow(t: TranslateFn, overflow: EvalSetOverflow): string {
  return t('agent_orchestrator.evalCases.flash.approvedOverLimit', {
    size: Math.ceil(overflow.bytes / 1024),
    limit: Math.floor(overflow.maxBytes / 1024),
  })
}
