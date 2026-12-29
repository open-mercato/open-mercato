/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { RunHierarchySection } from '../components/trace/RunHierarchySection'
import { TraceExplorer } from '../components/trace/TraceExplorer'
import type { RunHierarchySummaryView, RunView, SpanView } from '../components/types'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: false, status: 404, result: null }),
}))

const dict = en as Record<string, string>

const PARENT_ID = '11111111-1111-4111-8111-111111111110'
const RUN_ID = '11111111-1111-4111-8111-111111111111'
const CHILD_1_ID = '11111111-1111-4111-8111-111111111112'
const CHILD_2_ID = '11111111-1111-4111-8111-111111111113'
const SIBLING_ID = '11111111-1111-4111-8111-111111111114'
const WORKFLOW_ID = '22222222-2222-4222-8222-222222222221'

const AGENT_LABELS = new Map<string, string>([
  ['intake.router', 'Intake Router'],
  ['triage.lead', 'Triage Lead'],
  ['research.policy', 'Policy Researcher'],
  ['research.history', 'History Researcher'],
  ['decision.final', 'Final Adjudicator'],
])

const parentSummary: RunHierarchySummaryView = {
  id: PARENT_ID,
  agentId: 'intake.router',
  status: 'ok',
  startedAt: '2026-12-20T10:00:00.000Z',
  completedAt: '2026-12-20T10:00:05.000Z',
  durationMs: 5000,
  parentRunId: null,
  workflowInstanceId: WORKFLOW_ID,
  stepId: 'intake',
  externalRunId: null,
  source: 'runtime',
  evalPassed: true,
  costMinor: 5,
  costMicros: 50000,
  currency: 'USD',
}

const childSummaries: RunHierarchySummaryView[] = [
  {
    id: CHILD_1_ID,
    agentId: 'research.policy',
    status: 'ok',
    startedAt: '2026-12-20T10:00:01.000Z',
    completedAt: '2026-12-20T10:00:02.200Z',
    durationMs: 1200,
    parentRunId: RUN_ID,
    workflowInstanceId: WORKFLOW_ID,
    stepId: null,
    externalRunId: null,
    source: 'runtime',
    evalPassed: true,
    costMinor: 2,
    costMicros: 15000,
    currency: 'USD',
  },
  {
    id: CHILD_2_ID,
    agentId: 'research.history',
    status: 'error',
    startedAt: '2026-12-20T10:00:02.500Z',
    completedAt: '2026-12-20T10:00:03.000Z',
    durationMs: 500,
    parentRunId: RUN_ID,
    workflowInstanceId: WORKFLOW_ID,
    stepId: null,
    externalRunId: null,
    source: 'runtime',
    evalPassed: false,
    costMinor: 1,
    costMicros: 5000,
    currency: 'USD',
  },
]

const workflowSummaries: RunHierarchySummaryView[] = [
  parentSummary,
  {
    id: RUN_ID,
    agentId: 'triage.lead',
    status: 'ok',
    startedAt: '2026-12-20T10:00:06.000Z',
    completedAt: '2026-12-20T10:00:10.000Z',
    durationMs: 4000,
    parentRunId: PARENT_ID,
    workflowInstanceId: WORKFLOW_ID,
    stepId: 'triage',
    externalRunId: null,
    source: 'runtime',
    evalPassed: true,
    costMinor: 8,
    costMicros: 80000,
    currency: 'USD',
  },
  {
    id: SIBLING_ID,
    agentId: 'decision.final',
    status: 'ok',
    startedAt: '2026-12-20T10:00:11.000Z',
    completedAt: '2026-12-20T10:00:14.000Z',
    durationMs: 3000,
    parentRunId: null,
    workflowInstanceId: WORKFLOW_ID,
    stepId: 'adjudicate',
    externalRunId: null,
    source: 'runtime',
    evalPassed: null,
    costMinor: 4,
    costMicros: 40000,
    currency: 'USD',
  },
]

describe('RunHierarchySection', () => {
  it('renders nothing when there are no child runs and no workflow runs', () => {
    const { container } = renderWithProviders(
      <RunHierarchySection
        currentRunId={RUN_ID}
        childRuns={[]}
        workflowRuns={[]}
        workflowInstanceId={null}
        agentLabels={AGENT_LABELS}
      />,
      { dict },
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders Sub-agent runs and Workflow step runs with links, status, duration, cost, and current-run marker', () => {
    renderWithProviders(
      <RunHierarchySection
        currentRunId={RUN_ID}
        childRuns={childSummaries}
        workflowRuns={workflowSummaries}
        workflowInstanceId={WORKFLOW_ID}
        agentLabels={AGENT_LABELS}
      />,
      { dict },
    )

    const childList = screen.getByTestId('run-child-runs-list')
    const childItems = within(childList).getAllByTestId('run-child-run-item')
    expect(childItems).toHaveLength(2)
    expect(within(childItems[0]).getByText('Policy Researcher')).toBeTruthy()
    expect(within(childItems[0]).getByText('1.2s')).toBeTruthy()
    expect(
      within(childItems[0]).getByRole('link', { name: 'Policy Researcher' }).getAttribute('href'),
    ).toBe(`/backend/traces/${CHILD_1_ID}`)
    expect(within(childItems[1]).getByText('History Researcher')).toBeTruthy()
    expect(within(childItems[1]).getByText('500ms')).toBeTruthy()

    const workflowList = screen.getByTestId('run-workflow-runs-list')
    const workflowItems = within(workflowList).getAllByTestId('run-workflow-run-item')
    expect(workflowItems).toHaveLength(3)
    expect(workflowItems[1].getAttribute('data-current')).toBe('true')
    expect(within(workflowItems[1]).getByText(dict['agent_orchestrator.traces.hierarchy.currentRun'])).toBeTruthy()
    expect(within(workflowItems[1]).queryByRole('link', { name: dict['agent_orchestrator.traces.hierarchy.openTrace'] })).toBeNull()
    expect(within(workflowItems[2]).getByText('Final Adjudicator')).toBeTruthy()
    expect(
      within(workflowItems[2]).getByRole('link', { name: 'Final Adjudicator' }).getAttribute('href'),
    ).toBe(`/backend/traces/${SIBLING_ID}`)
  })
})

describe('TraceExplorer — parent and child run hierarchy', () => {
  const baseRun = {
    id: RUN_ID,
    agentId: 'triage.lead',
    status: 'ok',
    errorMessage: null,
    input: { ticketId: 'T-1' },
    output: { kind: 'research', data: { ok: true } },
    outputArtifactKey: null,
    createdAt: '2026-12-20T10:00:00.000Z',
    completedAt: '2026-12-20T10:00:04.000Z',
    runtime: 'native',
    externalRunId: null,
    model: 'test-model',
    latencyMs: 4000,
    costMinor: 8,
    inputTokens: 100,
    outputTokens: 50,
    currency: 'USD',
    agentVersion: null,
    parentRunId: PARENT_ID,
    workflowInstanceId: WORKFLOW_ID,
  } as unknown as RunView

  const spans: SpanView[] = [
    {
      id: 'span-1',
      externalSpanId: null,
      parentSpanId: null,
      sequence: 0,
      name: 'llm:test-model',
      kind: 'llm',
      startedAt: '2026-12-20T10:00:00.000Z',
      endedAt: '2026-12-20T10:00:01.000Z',
      durationMs: 1000,
      status: 'ok',
      attributes: {},
    },
  ]

  it('shows parent run link in Identifiers and renders selectable sub-agent rows with Open trace link', () => {
    renderWithProviders(
      <TraceExplorer
        run={baseRun}
        agentLabel="Triage Lead"
        spans={spans}
        toolCalls={[]}
        canViewContent
        parentRun={parentSummary}
        childRuns={childSummaries}
        agentLabels={AGENT_LABELS}
      />,
      { dict },
    )

    const rows = screen.getAllByTestId('trace-explorer-row')
    expect(rows.map((row) => row.getAttribute('data-span-kind'))).toEqual(['run', 'llm', 'subagent', 'subagent'])

    const detail = screen.getByTestId('trace-explorer-detail')
    fireEvent.click(within(detail).getByRole('tab', { name: dict['agent_orchestrator.traces.explorer.tab.details'] }))
    const parentLink = within(detail).getByTestId('trace-explorer-parent-link')
    expect(parentLink.getAttribute('href')).toBe(`/backend/traces/${PARENT_ID}`)

    // Selecting a sub-agent row displays its summary and direct link to open its full trace
    fireEvent.click(rows[2])
    const openChildLink = within(detail).getByTestId('trace-explorer-open-child-link')
    expect(openChildLink.getAttribute('href')).toBe(`/backend/traces/${CHILD_1_ID}`)
  })
})
