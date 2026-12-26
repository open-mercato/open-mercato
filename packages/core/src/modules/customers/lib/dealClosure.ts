import { canonicalDealStatus, isClosedDealStatus, isLostDealStatus, isWonDealStatus, type DealStatusVocabulary } from './dealStatus'

type Outcome = 'won' | 'lost'

type PreviousDeal = {
  status: string | null
  closureOutcome?: string | null
  closedAt?: Date | null
}

type ClosureInput = {
  status?: string
  closureOutcome?: Outcome | null
}

export function effectiveDealOutcome(deal: Pick<PreviousDeal, 'status' | 'closureOutcome'>, vocabulary: DealStatusVocabulary): Outcome | null {
  if (deal.closureOutcome === 'won' || deal.closureOutcome === 'lost') return deal.closureOutcome
  if (isWonDealStatus(deal.status, vocabulary)) return 'won'
  if (isLostDealStatus(deal.status, vocabulary)) return 'lost'
  return null
}

export function resolveDealClosure(
  current: PreviousDeal | null,
  input: ClosureInput,
  vocabulary: DealStatusVocabulary,
  options: { reopen?: boolean } = {},
) {
  const priorOutcome = current ? effectiveDealOutcome(current, vocabulary) : null
  const wasClosed = !!current && (current.closedAt != null || priorOutcome !== null || isClosedDealStatus(current.status, vocabulary))
  const previousStatus = current?.status ?? 'open'
  const outcomeOnly = input.status === undefined && input.closureOutcome != null
  const status = input.status !== undefined
    ? canonicalDealStatus(input.status, vocabulary)
    : outcomeOnly && isClosedDealStatus(previousStatus, vocabulary)
      ? vocabulary[input.closureOutcome!][0]!
      : previousStatus
  const statusOutcome = effectiveDealOutcome({ status }, vocabulary)
  const neutralTerminal = statusOutcome === null && isClosedDealStatus(status, vocabulary)
  if (input.closureOutcome && !outcomeOnly && !neutralTerminal && input.closureOutcome !== statusOutcome) return null

  if (
    !options.reopen && current && (current.closedAt || current.closureOutcome) && input.status === current.status && input.closureOutcome === undefined
    && (statusOutcome !== priorOutcome || !isClosedDealStatus(status, vocabulary))
  ) {
    return {
      status: previousStatus,
      closureOutcome: priorOutcome,
      reopens: false,
      closedAt: current.closedAt ?? null,
      clearLoss: priorOutcome !== 'lost',
      event: null,
    }
  }
  const outcome = input.closureOutcome ?? statusOutcome
  const isClosed = outcome !== null || neutralTerminal
  const reopens = wasClosed && !isClosed
  return {
    status,
    closureOutcome: outcome,
    reopens,
    closedAt: isClosed ? (wasClosed ? current?.closedAt ?? null : new Date()) : null,
    clearLoss: outcome !== 'lost' && (wasClosed || isClosed),
    event: outcome !== priorOutcome ? outcome : null,
  }
}
