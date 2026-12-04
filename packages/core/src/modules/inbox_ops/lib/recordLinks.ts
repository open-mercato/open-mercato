export const INBOX_PROPOSAL_ENTITY_ID = 'inbox_ops:inbox_proposal'

const PROPOSAL_LABEL_MAX_LENGTH = 80

export function buildInboxProposalHref(proposalId: unknown): string | null {
  if (!proposalId) return null
  return `/backend/inbox-ops/proposals/${encodeURIComponent(String(proposalId))}`
}

export function buildInboxProposalCitationLabel(record: { summary?: unknown }): string | null {
  if (!record.summary) return null
  return String(record.summary).slice(0, PROPOSAL_LABEL_MAX_LENGTH)
}
