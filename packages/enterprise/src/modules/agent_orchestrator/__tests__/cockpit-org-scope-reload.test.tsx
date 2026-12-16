/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import en from '../i18n/en.json'
import AgentPlaygroundPage from '../backend/playground/page'
import AgentCostsPage from '../backend/costs/page'
import AgentFleetOverviewPage from '../backend/overview/page'
import AgentTracesPage from '../backend/traces/page'
import AgentRunTracePage from '../backend/traces/[id]/page'
import { ProcessKpiPanel } from '../components/processKpis/ProcessKpiPanel'
import { CaseCostValueCard } from '../components/processKpis/CaseCostValueCard'
import EvaluationTab from '../backend/agents/[id]/components/EvaluationTab'
import CaseloadNavBadgeWidget from '../widgets/injection/caseload-nav-badge/widget.client'

const apiCallMock = jest.fn()
const setNavBadgeMock = jest.fn()
const clearNavBadgeMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/nav/navBadges', () => ({
  setNavBadge: (...args: unknown[]) => setNavBadgeMock(...args),
  clearNavBadge: (...args: unknown[]) => clearNavBadgeMock(...args),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: [] } }),
  useBackendChromePolicy: () => ({ features: [] }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: () => undefined,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/charts', () => ({
  BarChart: ({ data, emptyMessage }: { data: unknown[]; emptyMessage?: string }) => (
    <div data-testid="mock-bar-chart" data-count={data.length}>
      {data.length === 0 ? emptyMessage : `bars:${data.length}`}
    </div>
  ),
  KpiCard: ({ title, value }: { title: string; value: unknown }) => (
    <div data-testid="mock-kpi-card">
      <span>{title}</span>
      <span>{String(value ?? '')}</span>
    </div>
  ),
  Sparkline: () => <div data-testid="mock-sparkline" />,
}))

const mockSearchParams = new URLSearchParams()
const mockRouter = { push: jest.fn(), replace: jest.fn() }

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

function makeCostRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    key: 'agent.alpha',
    label: 'Alpha Agent',
    runs: 3,
    pricedRuns: 3,
    unpricedRuns: 0,
    totalMicros: 12_500_000,
    avgMicros: 4_166_667,
    p50Micros: 4_000_000,
    p95Micros: 5_000_000,
    p99Micros: 5_000_000,
    inputTokens: 1200,
    outputTokens: 400,
    proposals: 1,
    costPerProposalMicros: 12_500_000,
    cases: 1,
    costPerCaseMicros: 12_500_000,
    ...overrides,
  }
}

function makeCostStats(params: { runs: number; totalMicros: number; groups: Array<Record<string, unknown>>; groupBy: string }) {
  return {
    window: '30d',
    from: '2026-11-16T00:00:00.000Z',
    to: '2026-12-16T00:00:00.000Z',
    groupBy: params.groupBy,
    currency: 'USD',
    totals: makeCostRow({
      key: 'total',
      label: null,
      runs: params.runs,
      pricedRuns: params.runs,
      totalMicros: params.totalMicros,
      avgMicros: params.runs > 0 ? Math.round(params.totalMicros / params.runs) : null,
    }),
    previousTotals: makeCostRow({ key: 'previous', label: null, runs: 0, pricedRuns: 0, totalMicros: 0, avgMicros: null }),
    groups: params.groups,
  }
}

let orgSwitchSeq = 0
function switchToNextOrg() {
  orgSwitchSeq += 1
  act(() => {
    emitOrganizationScopeChanged({ organizationId: `org-next-${orgSwitchSeq}`, tenantId: 'tenant-1' })
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  setNavBadgeMock.mockReset()
  clearNavBadgeMock.mockReset()
})

describe('Agent Orchestrator cockpit organization-scope reload', () => {
  it('discards the previous organization’s Playground input before another run', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [] } })
    renderWithProviders(<AgentPlaygroundPage />, { dict })
    const draft = '{"customer":"org-a"}'
    fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } })
    expect(screen.getByDisplayValue(draft)).toBeTruthy()

    switchToNextOrg()

    await waitFor(() => expect(screen.queryByDisplayValue(draft)).toBeNull())
  })

  it('refetches /cost-stats and clears previous-org data on AgentCostsPage without reload', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/cost-stats')) {
        const search = new URLSearchParams(url.split('?')[1] ?? '')
        const groupBy = search.get('groupBy') ?? 'agent'
        if (activeOrg === 'org-a') {
          const groups = groupBy === 'day'
            ? [makeCostRow({ key: '2026-12-15', label: null, runs: 3, totalMicros: 12_500_000 })]
            : [makeCostRow({ key: 'org.alpha.agent', label: 'Org A Agent', runs: 3, totalMicros: 12_500_000 })]
          return { ok: true, status: 200, result: makeCostStats({ runs: 3, totalMicros: 12_500_000, groups, groupBy }) }
        }
        return { ok: true, status: 200, result: makeCostStats({ runs: 0, totalMicros: 0, groups: [], groupBy }) }
      }
      if (url.startsWith('/api/agent_orchestrator/agents')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: activeOrg === 'org-a'
              ? [{ id: 'org.alpha.agent', label: 'Org A Alpha Agent', resultKind: 'proposal', agentType: 'decision_maker' }]
              : [],
          },
        }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<AgentCostsPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('Org A Alpha Agent')).toBeTruthy()
    })
    expect(screen.getByTestId('mock-bar-chart').getAttribute('data-count')).toBe('1')

    const costCallsBefore = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/cost-stats'),
    ).length
    expect(costCallsBefore).toBeGreaterThanOrEqual(2)

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.queryByText('Org A Alpha Agent')).toBeNull()
      expect(screen.getByTestId('mock-bar-chart').getAttribute('data-count')).toBe('0')
    })

    const costCallsAfter = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/cost-stats'),
    ).length
    expect(costCallsAfter).toBeGreaterThan(costCallsBefore)
  })

  it('refetches overview metrics and clears Org A counts on AgentFleetOverviewPage', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/metrics/overview')) {
        return {
          ok: true,
          status: 200,
          result: activeOrg === 'org-a'
            ? { source: 'live', window: '7d', runsTotal: 42, autoApproveRate: 0.5, pendingCount: 1, oldestPendingAt: null, dispositionCounts: { pending: 1 } }
            : { source: 'live', window: '7d', runsTotal: 0, autoApproveRate: null, pendingCount: 0, oldestPendingAt: null, dispositionCounts: {} },
        }
      }
      if (url.startsWith('/api/agent_orchestrator/proposals')) {
        return { ok: true, status: 200, result: { items: [], total: 0 } }
      }
      if (url.startsWith('/api/agent_orchestrator/agents')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: activeOrg === 'org-a'
              ? [{ id: 'org.alpha.agent', label: 'Org A Fleet Agent', resultKind: 'proposal', agentType: 'decision_maker' }]
              : [],
          },
        }
      }
      if (url.startsWith('/api/agent_orchestrator/metrics/agents')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: activeOrg === 'org-a'
              ? [{ agentId: 'org.alpha.agent', runsTotal: 42, overrideRate: 0.1, disposedProposals: 10 }]
              : [],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [], total: 0 } }
    })

    renderWithProviders(<AgentFleetOverviewPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('Org A Fleet Agent')).toBeTruthy()
    })

    const overviewCallsBefore = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/metrics/overview'),
    ).length

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.queryByText('Org A Fleet Agent')).toBeNull()
    })

    const overviewCallsAfter = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/metrics/overview'),
    ).length
    expect(overviewCallsAfter).toBeGreaterThan(overviewCallsBefore)
  })

  it('refetches AgentTracesPage runs when the organization scope changes', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/runs')) {
        const items = activeOrg === 'org-a'
          ? [{ id: '11111111-1111-1111-1111-111111111111', agentId: 'org.a.tracer', status: 'ok', createdAt: '2026-12-15T10:00:00Z' }]
          : [{ id: '22222222-2222-2222-2222-222222222222', agentId: 'org.b.tracer', status: 'ok', createdAt: '2026-12-15T11:00:00Z' }]
        return { ok: true, status: 200, result: { items, total: items.length } }
      }
      if (url.startsWith('/api/agent_orchestrator/metrics/overview')) {
        return { ok: true, status: 200, result: { runsTotal: 1, traces: { runsTotal: 1 } } }
      }
      if (url.startsWith('/api/agent_orchestrator/agents')) {
        return { ok: true, status: 200, result: { items: [] } }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<AgentTracesPage />, { dict })

    await waitFor(() => {
      expect(screen.getByText('org.a.tracer')).toBeTruthy()
    })

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.getByText('org.b.tracer')).toBeTruthy()
    })
    expect(screen.queryByText('org.a.tracer')).toBeNull()
  })

  it('clears stale trace detail on AgentRunTracePage when switching to an org without that run', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    const runId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === `/api/agent_orchestrator/runs/${runId}`) {
        if (activeOrg === 'org-a') {
          return {
            ok: true,
            status: 200,
            result: {
              run: {
                id: runId,
                agentId: 'org.a.secret.agent',
                status: 'ok',
                createdAt: '2026-12-15T10:00:00Z',
              },
              spans: [],
              toolCalls: [],
              guardrailChecks: [],
              evalResults: [],
            },
          }
        }
        return { ok: false, status: 404, result: {} }
      }
      return { ok: true, status: 200, result: { items: [], granted: [] } }
    })

    renderWithProviders(<AgentRunTracePage params={{ id: runId }} />, { dict })

    await waitFor(() => {
      expect(screen.getByTestId('run-agent-link').textContent).toBe('org.a.secret.agent')
    })

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.queryByTestId('run-agent-link')).toBeNull()
      expect(screen.queryAllByText('org.a.secret.agent')).toHaveLength(0)
    })
  })

  it('clears stale KPI snapshots in ProcessKpiPanel and CaseCostValueCard on org switch', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    const defId = 'def-111'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith(`/api/agent_orchestrator/processes/${defId}/kpis`)) {
        if (activeOrg === 'org-a') {
          return {
            ok: true,
            status: 200,
            result: {
              window: '30d',
              computedAt: '2026-12-16T00:00:00.000Z',
              goal: 'Fast claims',
              kpis: [
                {
                  id: 'kpi-1',
                  indicator: 'cycle_time',
                  label: 'Org A Cycle KPI',
                  statistic: null,
                  unit: 'minutes',
                  direction: 'min',
                  target: 60,
                  value: 15,
                  previousValue: 20,
                  status: 'on_track',
                  sampleSize: 10,
                  series: [],
                },
              ],
              valueVsCost: {
                cases: 10,
                completed: 10,
                open: 0,
                failed: 0,
                pricedCases: 10,
                totalCostMicros: 5_000_000,
                avgCostMicros: 500_000,
                p50CostMicros: 500_000,
                p95CostMicros: 900_000,
                totalValueMinor: 100000,
                currency: 'USD',
                valueLabel: 'Org A Value',
                roi: 20,
              },
              valueModel: { kind: 'fixed_per_case', amountMinor: 50000, currency: 'USD', label: 'Org A Case Value' },
              insights: [],
            },
          }
        }
        return { ok: false, status: 404, result: {} }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    renderWithProviders(
      <>
        <ProcessKpiPanel definitionId={defId} goal="Fast claims" hasKpis canEdit={false} onEdit={() => {}} />
        <CaseCostValueCard
          processDefinitionId={defId}
          costMicros={400_000}
          runCount={2}
          subjectValueMinor={50000}
          subjectCurrency="USD"
        />
      </>,
      { dict },
    )

    await waitFor(() => {
      expect(screen.getByText('Org A Cycle KPI')).toBeTruthy()
      expect(screen.getByText('Org A Case Value')).toBeTruthy()
    })

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.queryByText('Org A Cycle KPI')).toBeNull()
      expect(screen.queryByText('Org A Case Value')).toBeNull()
    })
  })

  it('refreshes CaseloadNavBadgeWidget count on organization scope change', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/agent_orchestrator/proposals?disposition=pending')) {
        return { ok: true, status: 200, result: { total: activeOrg === 'org-a' ? 5 : 0 } }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<CaseloadNavBadgeWidget />, { dict })

    await waitFor(() => {
      expect(setNavBadgeMock).toHaveBeenCalledWith(
        '/backend/caseload',
        expect.objectContaining({ count: 5 }),
      )
    })

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(setNavBadgeMock).toHaveBeenCalledWith(
        '/backend/caseload',
        expect.objectContaining({ count: 0 }),
      )
    })
  })

  it('re-probes features in EvaluationTab before firing eval fetches on org switch', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/feature-check') {
        return {
          ok: true,
          status: 200,
          result: {
            granted: activeOrg === 'org-a'
              ? ['agent_orchestrator.eval.manage', 'agent_orchestrator.eval.run', 'agent_orchestrator.eval.export']
              : [],
          },
        }
      }
      if (url.startsWith('/api/agent_orchestrator/eval-assertions')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: activeOrg === 'org-a'
              ? [{ id: 'a-1', key: 'org_a_assertion', title: 'Org A Assertion', scorerKey: 'contains', appliesTo: 'demo.agent', severity: 'warn', threshold: 0.8, enabled: true }]
              : [],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    renderWithProviders(
      <EvaluationTab agentId="demo.agent" agentLabel="Demo Agent" active />,
      { dict },
    )

    await waitFor(() => {
      expect(screen.getByText('Org A Assertion')).toBeTruthy()
    })

    const evalCallsBefore = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/eval-'),
    ).length
    expect(evalCallsBefore).toBeGreaterThan(0)

    activeOrg = 'org-b'
    switchToNextOrg()

    await waitFor(() => {
      expect(screen.queryByText('Org A Assertion')).toBeNull()
    })

    // Because Org B lacks eval.manage, zero new /eval-* data requests should have fired on the switch.
    const evalCallsAfter = apiCallMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/agent_orchestrator/eval-'),
    ).length
    expect(evalCallsAfter).toBe(evalCallsBefore)
  })
})
