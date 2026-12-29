import taskProposalLinkWidget from '../widgets/injection/task-proposal-link/widget'
import injectionTable from '../widgets/injection-table'

describe('task-proposal-link row-action widget', () => {
  const reviewAction = taskProposalLinkWidget.rowActions[0]

  it('registers on the workflows tasks list row-actions spot and gates on proposals.view', () => {
    const entries = injectionTable['data-table:workflows.tasks.list:row-actions']
    const widgetIds = Array.isArray(entries)
      ? entries.map((entry) => (typeof entry === 'string' ? entry : entry.widgetId))
      : entries
        ? [typeof entries === 'string' ? entries : entries.widgetId]
        : []

    expect(widgetIds).toContain(taskProposalLinkWidget.metadata.id)
    expect(taskProposalLinkWidget.metadata.features).toEqual(['agent_orchestrator.proposals.view'])
    expect(reviewAction.id).toBe('review_proposal')
  })

  describe('isVisible', () => {
    it('returns true when proposalId is a non-empty string', () => {
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: 'proposal-123' })).toBe(true)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: '  proposal-123  ' })).toBe(true)
    })

    it('returns true when proposal_id is a non-empty string', () => {
      expect(reviewAction.isVisible?.({ id: 'task-1', proposal_id: 'proposal-456' })).toBe(true)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: '   ', proposal_id: 'proposal-456' })).toBe(true)
    })

    it('returns false when proposal id is missing, null, empty, whitespace, or non-string', () => {
      expect(reviewAction.isVisible?.({ id: 'task-1' })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: null })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: undefined })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: '' })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: '   ' })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposal_id: '' })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposal_id: '\t\n' })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: 123 })).toBe(false)
      expect(reviewAction.isVisible?.({ id: 'task-1', proposalId: {} })).toBe(false)
    })

    it('returns false for non-object rows', () => {
      expect(reviewAction.isVisible?.(null)).toBe(false)
      expect(reviewAction.isVisible?.(undefined)).toBe(false)
      expect(reviewAction.isVisible?.('proposal-123')).toBe(false)
      expect(reviewAction.isVisible?.(42)).toBe(false)
    })
  })

  describe('onSelect', () => {
    it('navigates to the caseload proposal page for proposalId and proposal_id', () => {
      const navigate = jest.fn()

      reviewAction.onSelect({ id: 'task-1', proposalId: '  proposal-123  ' }, { navigate })
      reviewAction.onSelect({ id: 'task-2', proposal_id: 'proposal-456' }, { navigate })

      expect(navigate.mock.calls).toEqual([
        ['/backend/caseload/proposal-123'],
        ['/backend/caseload/proposal-456'],
      ])
    })

    it('does nothing when the row has no valid proposal id', () => {
      const navigate = jest.fn()

      reviewAction.onSelect({ id: 'task-1', proposalId: null }, { navigate })
      reviewAction.onSelect({ id: 'task-2', proposalId: '   ' }, { navigate })
      reviewAction.onSelect(null, { navigate })

      expect(navigate).not.toHaveBeenCalled()
    })

    it('does not throw when context or navigate is missing', () => {
      expect(() => reviewAction.onSelect({ id: 'task-1', proposalId: 'proposal-123' }, {})).not.toThrow()
      expect(() => reviewAction.onSelect({ id: 'task-1', proposalId: 'proposal-123' }, undefined)).not.toThrow()
    })
  })
})
