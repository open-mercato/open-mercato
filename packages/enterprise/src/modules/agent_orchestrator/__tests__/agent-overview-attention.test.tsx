/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { OverviewTab } from '../backend/agents/[id]/components/OverviewTab'
import type { AgentMetrics } from '../backend/agents/[id]/components/workspaceShared'

const push = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: true, status: 200, result: { total: 0, items: [] } }),
}))

const dict = en as Record<string, string>

const metrics: AgentMetrics = {
  overrideRate: 0.5,
  pending: 2,
  status: 'poor',
  lastActive: '',
  runCount: 4,
  errorCount: 1,
  recent: [],
}

describe('OverviewTab attention', () => {
  it('lists recommendations from high to low priority with one action each', async () => {
    const onNavigate = jest.fn()
    renderWithProviders(
      <OverviewTab agentId="demo.agent" metrics={metrics} runs={[]} active integrityRuleCount={0} onNavigate={onNavigate} />,
      { dict },
    )
    const list = await screen.findByTestId('agent-attention')
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(4))
    const severities = within(list).getAllByRole('listitem').map((item) => item.getAttribute('data-severity'))
    expect(severities).toEqual(['high', 'high', 'medium', 'low'])

    fireEvent.click(within(list).getByRole('button', { name: dict['agent_orchestrator.agentDetail.attention.viewRuns'] }))
    expect(onNavigate).toHaveBeenCalledWith('activity')
  })

  it('says nothing needs attention when every signal is clear', async () => {
    renderWithProviders(
      <OverviewTab
        agentId="demo.agent"
        metrics={{ ...metrics, overrideRate: 0, pending: 0, errorCount: 0 }}
        runs={[]}
        active
        integrityRuleCount={3}
        onNavigate={() => {}}
      />,
      { dict },
    )
    expect(await screen.findByText(dict['agent_orchestrator.agentDetail.attention.clear'])).toBeTruthy()
  })
})
