/** @jest-environment jsdom */
import * as React from 'react'
import { act, screen } from '@testing-library/react'
import { APP_EVENT_DOM_NAME } from '@open-mercato/ui/backend/injection/useAppEvent'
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

function emitProgress(payload: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: { id: 'agent_orchestrator.run.progress', payload, timestamp: Date.now(), organizationId: 'org-1' },
      }),
    )
  })
}

describe('InlineDraftTestResult while a test is in flight', () => {
  function renderState(state: React.ComponentProps<typeof InlineDraftTestResult>['state']) {
    renderWithProviders(
      <InlineDraftTestResult state={state} agentId="custom.demo" facts={[]} onDismiss={jest.fn()} />,
      { dict: en as Record<string, string> },
    )
  }

  it('narrates the progress of its own request only', () => {
    renderState({ phase: 'running', clientRunId: 'mine' })
    expect(screen.getByTestId('agent-run-progress-stage').textContent).toBe('Running draft…')

    emitProgress({ clientRunId: 'other', stage: 'tools_started', toolNames: ['sales.other'], sequence: 1 })
    expect(screen.queryByText('sales.other')).toBeNull()

    emitProgress({ clientRunId: 'mine', stage: 'tools_started', stepIndex: 1, maxSteps: 5, toolNames: ['sales.get_order'], sequence: 2 })
    expect(screen.getByTestId('agent-run-progress-stage').textContent).toBe('Running tools…')
    expect(screen.getByText('Step 2 of at most 5')).toBeTruthy()
    expect(screen.getByText('Running')).toBeTruthy()

    emitProgress({ clientRunId: 'mine', stage: 'tools_finished', stepIndex: 1, toolNames: ['sales.get_order'], sequence: 3 })
    expect(screen.getByText('Done')).toBeTruthy()
    expect(screen.getAllByText('sales.get_order')).toHaveLength(1)
  })

  it('counts the elapsed seconds', () => {
    jest.useFakeTimers()
    try {
      renderState({ phase: 'saving' })
      act(() => { jest.advanceTimersByTime(3000) })
      expect(screen.getByText('3s')).toBeTruthy()
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows the provider reason under the error message', () => {
    renderState({ phase: 'error', message: 'The agent run failed unexpectedly', detail: 'AI_APICallError: boom' })
    expect(screen.getByTestId('run-error-detail').textContent).toContain('AI_APICallError: boom')
  })
})
