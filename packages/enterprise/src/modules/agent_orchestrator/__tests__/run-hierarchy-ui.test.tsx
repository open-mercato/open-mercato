/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import AgentTracesPage from '../backend/traces/page'
import { RunHierarchySection } from '../components/trace/RunHierarchySection'
import { TraceExplorer } from '../components/trace/TraceExplorer'
import type { RunHierarchySummaryView, RunView, SpanView } from '../components/types'

const apiCallMock = jest.fn().mockResolvedValue({ ok: false, status: 404, result: null })
let mockSearchParams = new URLSearchParams()
const mockRouter = { push: jest.fn(), replace: jest.fn() }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: () => undefined,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/traces',
  useSearchParams: () => mockSearchParams,
  useRouter: () => mockRouter,
}))

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})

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

  it('renders nothing when workflowRuns only contains the current run itself', () => {
    const { container } = renderWithProviders(
      <RunHierarchySection
        currentRunId={RUN_ID}
        childRuns={[]}
        workflowRuns={[workflowSummaries[1]]}
        workflowInstanceId={WORKFLOW_ID}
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

  it('aligns sub-agent bars with compressed span positions in Timeline view', () => {
    const compressedSpans: SpanView[] = [
      {
        id: 'span-early',
        externalSpanId: null,
        parentSpanId: null,
        sequence: 0,
        name: 'llm:early',
        kind: 'llm',
        startedAt: '2026-12-20T10:00:00.000Z',
        endedAt: '2026-12-20T10:00:00.100Z',
        durationMs: 100,
        status: 'ok',
        attributes: {},
      },
      {
        id: 'span-delegate',
        externalSpanId: null,
        parentSpanId: null,
        sequence: 1,
        name: 'tool:delegate_agent',
        kind: 'tool',
        startedAt: '2026-12-20T10:05:00.000Z',
        endedAt: '2026-12-20T10:05:00.500Z',
        durationMs: 500,
        status: 'ok',
        attributes: {},
      },
    ]
    const lateChild: RunHierarchySummaryView = {
      ...childSummaries[0],
      startedAt: '2026-12-20T10:05:00.000Z',
      completedAt: '2026-12-20T10:05:00.500Z',
      durationMs: 500,
    }
    const { container } = renderWithProviders(
      <TraceExplorer
        run={{ ...baseRun, latencyMs: 300_500 }}
        agentLabel="Triage Lead"
        spans={compressedSpans}
        toolCalls={[]}
        canViewContent
        childRuns={[lateChild]}
        agentLabels={AGENT_LABELS}
      />,
      { dict },
    )

    fireEvent.click(screen.getByTestId('trace-explorer-view-timeline'))
    const rows = screen.getAllByTestId('trace-explorer-row')
    const delegateBar = rows[2].querySelector('div[style*="left:"]') as HTMLElement | null
    const childBar = rows[3].querySelector('div[style*="left:"]') as HTMLElement | null
    expect(delegateBar).not.toBeNull()
    expect(childBar).not.toBeNull()
    expect(childBar!.style.left).toBe(delegateBar!.style.left)
    expect(childBar!.style.width).toBe(delegateBar!.style.width)
    expect(container.querySelector('[data-testid="trace-explorer"]')).not.toBeNull()
  })
})

describe('AgentTracesPage — expandable parent-child rows, top-level default, and bypass guardrails', () => {
  const parentRow = {
    id: PARENT_ID,
    agent_id: 'lead.coordinator',
    status: 'ok',
    created_at: '2026-12-20T10:00:00.000Z',
    parent_run_id: null,
    parentRunId: null,
    childRunCount: 1,
  }
  const childRow = {
    id: CHILD_1_ID,
    agent_id: 'research.specialist',
    status: 'ok',
    created_at: '2026-12-20T10:00:01.000Z',
    parent_run_id: PARENT_ID,
    parentRunId: PARENT_ID,
    childRunCount: 0,
  }
  const failedChildRow = {
    id: CHILD_2_ID,
    agent_id: 'research.history',
    status: 'error',
    created_at: '2026-12-20T10:00:02.000Z',
    parent_run_id: PARENT_ID,
    parentRunId: PARENT_ID,
    childRunCount: 0,
  }

  function mockRunsApi(allRows: Array<Record<string, unknown>>) {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/runs')) {
        const query = new URLSearchParams(url.split('?')[1] ?? '')
        let filtered = [...allRows]
        const parentFilter = query.get('parentRunId')
        if (parentFilter) filtered = filtered.filter((row) => row.parent_run_id === parentFilter)
        if (query.get('topLevelOnly') === 'true') filtered = filtered.filter((row) => row.parent_run_id == null)
        const agentFilter = query.get('agentId')
        if (agentFilter) filtered = filtered.filter((row) => row.agent_id === agentFilter)
        const statusFilter = query.get('status')
        if (statusFilter) filtered = filtered.filter((row) => row.status === statusFilter)
        return { ok: true, status: 200, result: { items: filtered, total: filtered.length } }
      }
      if (url.startsWith('/api/agent_orchestrator/metrics/overview')) {
        return { ok: true, status: 200, result: { runsTotal: allRows.length, traces: { runsTotal: allRows.length } } }
      }
      if (url.startsWith('/api/agent_orchestrator/agents')) {
        return { ok: true, status: 200, result: { items: [] } }
      }
      return { ok: true, status: 200, result: {} }
    })
  }

  beforeEach(() => {
    apiCallMock.mockReset()
    mockSearchParams = new URLSearchParams()
    mockRouter.push.mockReset()
    mockRouter.replace.mockReset()
  })

  it('defaults topLevelOnly to true in the UI, avoids duplicating sub-agents, and keeps Errors counting failed children', async () => {
    const parentWithTwoChildren = { ...parentRow, childRunCount: 2 }
    mockRunsApi([parentWithTwoChildren, childRow, failedChildRow])

    renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('lead.coordinator')).toBeTruthy()
    })

    // Top-level only is on by default, so sub-agent runs are not duplicated at top level
    const toggle = screen.getByTestId('traces-top-level-only-toggle')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect((toggle as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText('research.specialist')).toBeNull()
    expect(screen.queryByText('research.history')).toBeNull()

    // All count reflects top-level runs (1), while Errors count includes failed sub-agents (1)
    const allTab = screen.getByRole('tab', { name: new RegExp(dict['agent_orchestrator.traces.facet.all']) })
    const errorsTab = screen.getByRole('tab', { name: new RegExp(dict['agent_orchestrator.traces.facet.errors']) })
    expect(within(allTab).getByText('1')).toBeTruthy()
    expect(within(errorsTab).getByText('1')).toBeTruthy()

    // Expanding parent lazily loads child runs and shows each once
    fireEvent.click(screen.getByRole('button', { name: /expand/i }))
    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        expect.stringContaining(`parentRunId=${PARENT_ID}`),
        undefined,
        expect.any(Object),
      )
      expect(screen.getAllByText('research.specialist')).toHaveLength(1)
      expect(screen.getAllByText('research.history')).toHaveLength(1)
    })

    // Toggling Top-level only off persists topLevelOnly=false in the URL
    fireEvent.click(toggle)
    expect(mockRouter.replace).toHaveBeenCalledWith('/backend/traces?topLevelOnly=false', { scroll: false })

    // Switching to Errors bypasses topLevelOnly, disables the toggle, and shows the failed sub-agent
    fireEvent.click(errorsTab)
    await waitFor(() => {
      expect(screen.getByText('research.history')).toBeTruthy()
      expect(screen.queryByText('lead.coordinator')).toBeNull()
    })
    const errorsToggle = screen.getByTestId('traces-top-level-only-toggle')
    expect(errorsToggle.getAttribute('aria-checked')).toBe('false')
    expect((errorsToggle as HTMLButtonElement).disabled).toBe(true)
  })

  it('bypasses and disables topLevelOnly when filtering by agentId or parentRunId', async () => {
    mockRunsApi([parentRow, childRow])
    mockSearchParams = new URLSearchParams({ agent: 'research.specialist' })

    const { unmount } = renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('research.specialist')).toBeTruthy()
    })
    const agentToggle = screen.getByTestId('traces-top-level-only-toggle')
    expect(agentToggle.getAttribute('aria-checked')).toBe('false')
    expect((agentToggle as HTMLButtonElement).disabled).toBe(true)
    const agentListCall = apiCallMock.mock.calls.find(([url]) =>
      typeof url === 'string' && url.includes('agentId=research.specialist') && url.includes('pageSize=20'),
    )
    expect(agentListCall?.[0]).not.toContain('topLevelOnly=true')

    unmount()
    apiCallMock.mockClear()
    mockSearchParams = new URLSearchParams({ parentRunId: PARENT_ID })

    renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('research.specialist')).toBeTruthy()
    })
    const parentToggle = screen.getByTestId('traces-top-level-only-toggle')
    expect(parentToggle.getAttribute('aria-checked')).toBe('false')
    expect((parentToggle as HTMLButtonElement).disabled).toBe(true)
    const parentListCall = apiCallMock.mock.calls.find(([url]) =>
      typeof url === 'string' && url.includes(`parentRunId=${PARENT_ID}`) && url.includes('pageSize=20'),
    )
    expect(parentListCall?.[0]).not.toContain('topLevelOnly=true')
  })

  it('lazily loads child runs on expand in flat mode (?topLevelOnly=false), suppresses duplicate top-level rows, and keeps matching children during quick search', async () => {
    mockSearchParams = new URLSearchParams({ topLevelOnly: 'false' })
    mockRunsApi([parentRow, childRow])

    renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('lead.coordinator')).toBeTruthy()
      expect(screen.getByText('research.specialist')).toBeTruthy()
    })

    // Expand parent row -> triggers lazy parentRunId fetch and keeps child rendered once (nested)
    const expandButton = screen.getByRole('button', { name: /expand/i })
    fireEvent.click(expandButton)

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        expect.stringContaining(`parentRunId=${PARENT_ID}`),
        undefined,
        expect.any(Object),
      )
    })
    await waitFor(() => {
      expect(screen.getAllByText('research.specialist')).toHaveLength(1)
    })

    // Quick search matching only the child must still display the child even though parent is expanded
    const searchInput = screen.getByPlaceholderText(dict['agent_orchestrator.traces.searchPlaceholder'])
    fireEvent.change(searchInput, { target: { value: 'specialist' } })

    await waitFor(() => {
      expect(screen.queryByText('lead.coordinator')).toBeNull()
      expect(screen.getByText('research.specialist')).toBeTruthy()
    })
  })

  it('passes OPTIONAL_REQUEST_INIT on /metrics/overview and /agents so narrow trace viewers degrade gracefully on 403', async () => {
    const singleParentRow = { ...parentRow, childRunCount: 0 }

    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/runs')) {
        return { ok: true, status: 200, result: { items: [singleParentRow], total: 1 } }
      }
      if (url.startsWith('/api/agent_orchestrator/metrics/overview')) {
        return { ok: false, status: 403, result: null }
      }
      if (url.startsWith('/api/agent_orchestrator/agents')) {
        return { ok: false, status: 403, result: { items: [] } }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('lead.coordinator')).toBeTruthy()
    })

    const overviewCall = apiCallMock.mock.calls.find(([url]) =>
      typeof url === 'string' && url.startsWith('/api/agent_orchestrator/metrics/overview'),
    )
    const agentsCall = apiCallMock.mock.calls.find(([url]) =>
      typeof url === 'string' && url === '/api/agent_orchestrator/agents',
    )
    expect(new Headers((overviewCall?.[1] as RequestInit | undefined)?.headers).get('x-om-forbidden-redirect')).toBe('0')
    expect(new Headers((agentsCall?.[1] as RequestInit | undefined)?.headers).get('x-om-forbidden-redirect')).toBe('0')
  })
})
