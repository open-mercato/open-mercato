import type { ProposalView } from '../types'

/**
 * A run is gated while at least one of its proposals still waits for a verdict.
 * The proposals are the authoritative record of the decision, so the badge clears
 * the moment the last pending proposal is disposed — by a human or a rule.
 */
export function isRunGated(proposals: ReadonlyArray<Pick<ProposalView, 'disposition'>>): boolean {
  return proposals.some((proposal) => proposal.disposition === 'pending')
}
