import type { InjectionRowActionWidget } from '@open-mercato/shared/modules/widgets/injection'

function readProposalId(row: unknown): string | null {
  if (!row || typeof row !== 'object') return null
  const record = row as { proposalId?: unknown; proposal_id?: unknown }
  for (const candidate of [record.proposalId, record.proposal_id]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return null
}

/**
 * Adds a "Review proposal" row action to the workflows My Tasks table for
 * USER_TASK rows that carry a `proposalId`. Additive injection into the
 * existing `data-table:workflows.tasks.list:row-actions` spot — does not touch
 * any workflows file (BACKWARD_COMPATIBILITY.md §6). Gated on
 * `agent_orchestrator.proposals.view`.
 */
type ProposalAction = InjectionRowActionWidget['rowActions'][number] & { isVisible: (row: unknown) => boolean }

const widget = {
  metadata: {
    id: 'agent_orchestrator.injection.task-proposal-link',
    priority: 30,
    features: ['agent_orchestrator.proposals.view'],
  },
  rowActions: [
    {
      id: 'review_proposal',
      label: 'agent_orchestrator.userTaskProposal.reviewProposal',
      icon: 'Bot',
      isVisible: (row: unknown) => readProposalId(row) !== null,
      onSelect: (row: unknown, context: unknown) => {
        const proposalId = readProposalId(row)
        if (!proposalId) return
        const ctx = context as { navigate?: (path: string) => void } | null | undefined
        if (ctx?.navigate) {
          ctx.navigate(`/backend/caseload/${encodeURIComponent(proposalId)}`)
        }
      },
    },
  ],
} satisfies Omit<InjectionRowActionWidget, 'rowActions'> & { rowActions: ProposalAction[] }

export default widget
