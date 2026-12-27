import { canonicalDealStatus, isClosedDealStatus, type DealStatusVocabulary } from './dealStatus'

export const dealReopenFeatures = ['customers.deals.manage', 'sales.reopen']
export const dealReopenValues = { status: 'open', closureOutcome: null, lossReasonId: null, lossNotes: null } as const

export function isDealClosedForReopen(deal: {
  closureOutcome?: string | null
  closedAt?: Date | string | null
  status: string | null
}, vocabulary?: DealStatusVocabulary): boolean {
  return deal.closedAt != null || deal.closureOutcome === 'won' || deal.closureOutcome === 'lost'
    || isClosedDealStatus(canonicalDealStatus(deal.status?.trim() ?? '', vocabulary), vocabulary)
}
