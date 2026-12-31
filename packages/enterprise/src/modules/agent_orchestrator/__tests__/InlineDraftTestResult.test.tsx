/** @jest-environment jsdom */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { InlineDraftTestResult } from '../components/authoring/InlineDraftTestResult'

const proposal = {
  options: [{ id: 'primary', label: 'Refund', actions: [{ type: 'refund', payload: { amount: 14500, city: 'Gdynia' } }] }],
}

function renderResult(facts: React.ComponentProps<typeof InlineDraftTestResult>['facts']) {
  renderWithProviders(
    <InlineDraftTestResult
      state={{
        phase: 'done',
        result: { runId: 'run/1', proposalId: 'p-1', kind: 'proposal', proposal, savedFirst: false, input: {} },
      }}
      agentId="custom.demo"
      facts={facts}
      onDismiss={jest.fn()}
    />,
    { dict: en as Record<string, string> },
  )
}

describe('InlineDraftTestResult', () => {
  it('resolves declared facts against the same roots as the Caseload', () => {
    renderResult([
      { label: 'Envelope payload fact', source: 'payload', path: 'options.0.actions.0.payload.city' },
      { label: 'Run output fact', source: 'output', path: 'proposal.options.0.label' },
      { label: 'Unwrapped payload fact', source: 'payload', path: 'city' },
    ])
    expect(screen.getByText('Envelope payload fact').nextElementSibling?.textContent).toBe('Gdynia')
    expect(screen.getByText('Run output fact').nextElementSibling?.textContent).toBe('Refund')
    expect(screen.queryByText('Unwrapped payload fact')).toBeNull()
  })

  it('links to the trace detail page of the run', () => {
    renderResult([])
    expect(screen.getByRole('link', { name: 'Trace' }).getAttribute('href')).toBe('/backend/traces/run%2F1')
  })
})
