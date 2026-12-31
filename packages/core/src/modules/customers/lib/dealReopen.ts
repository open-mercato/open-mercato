import { canonicalDealStatus, isClosedDealStatus } from './dealStatus'

export const dealReopenFeatures = ['customers.deals.manage', 'sales.reopen']
export const dealReopenValues = { status: 'open', closureOutcome: null, lossReasonId: null, lossNotes: null } as const

export function isDealClosedForReopen(deal: {
  closureOutcome?: string | null
  closedAt?: Date | string | null
  status: string | null
<<<<<<< HEAD
}): boolean {
  return deal.closureOutcome === 'won' || deal.closureOutcome === 'lost'
    || isClosedDealStatus(canonicalDealStatus(deal.status?.trim() ?? ''))
=======
}, vocabulary?: DealStatusVocabulary): boolean {
  return deal.closedAt != null || deal.closureOutcome === 'won' || deal.closureOutcome === 'lost'
    || isClosedDealStatus(canonicalDealStatus(deal.status?.trim() ?? '', vocabulary), vocabulary)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
}
