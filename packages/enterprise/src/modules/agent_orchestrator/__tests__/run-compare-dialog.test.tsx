/**
 * @jest-environment jsdom
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RunCompareDialog } from '../components/trace/RunCompareDialog'
import { RunCopyMenu } from '../components/trace/RunCopyMenu'
import {
  RUN_COPY_SCHEMA,
  buildCompareCandidatesUrl,
  collectRunContent,
  costDeltaSign,
  formatMetricsCost,
  formatSignedCostDelta,
  formatSignedCountDelta,
  formatSignedDurationDelta,
  mapWithConcurrency,
  parseRunUuid,
  pickDefaultCompareTarget,
  previousRunCandidates,
  recentRunCandidates,
  type CompareRunMetrics,
  type CompareRunMetricsDelta,
} from '../components/trace/runCompareView'
import { runListQuerySchema } from '../data/validators'
import type { RunView, SpanView } from '../components/types'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const apiCallMock = apiCall as jest.Mock
const flashMock = flash as jest.Mock

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const SOURCE_ID = '22222222-2222-4222-8222-222222222222'
const PREVIOUS_ID = '33333333-3333-4333-8333-333333333333'
const OLDER_ID = '44444444-4444-4444-8444-444444444444'
const NEWER_ID = '55555555-5555-4555-8555-555555555555'
const MANUAL_ID = '66666666-6666-4666-8666-666666666666'

function runView(overrides: Partial<RunView> = {}): RunView {
  return {
    id: RUN_ID,
    agentId: 'agent.support',
    status: 'ok',
    resultKind: 'research',
    errorMessage: null,
    input: { ticket: 1 },
    output: null,
    outputArtifactKey: null,
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: null,
    runtime: 'native',
    externalRunId: null,
    model: 'model-large',
    confidence: null,
    evalScore: null,
    evalPassed: null,
    goldenCaseId: null,
    goldenPassed: null,
    latencyMs: null,
    costMinor: null,
    inputTokens: null,
    outputTokens: null,
    currency: null,
    agentVersion: null,
    humanConfirmedAt: null,
    completedAt: null,
    flaggedAt: null,
    contextRouting: null,
    workflowInstanceId: null,
    rerunOfRunId: null,
    ...overrides,
  }
}

function llmSpan(id: string, sequence: number, attributes: Record<string, unknown>): SpanView {
  return {
    id,
    externalSpanId: null,
    parentSpanId: null,
    sequence,
    name: 'llm.call',
    kind: 'llm',
    startedAt: null,
    endedAt: null,
    durationMs: null,
    status: 'ok',
    attributes,
  }
}

const MANIFEST_SPAN: SpanView = {
  id: 'span-manifest',
  externalSpanId: null,
  parentSpanId: null,
  sequence: 0,
  name: 'run.manifest',
  kind: 'system',
  startedAt: null,
  endedAt: null,
  durationMs: null,
  status: 'ok',
  attributes: { 'om.agent.definition_hash': 'def-hash' },
}

const SPANS: SpanView[] = [
  MANIFEST_SPAN,
  llmSpan('span-1', 1, {
    'gen_ai.request.model': 'model-large',
    'om.content.request.key': '1761650000000/req-1',
    'om.content.response.key': '1761650000000/res-1',
  }),
  llmSpan('span-2', 2, { 'gen_ai.request.model': 'model-large', 'om.content.request.key': '1761650000000/req-2' }),
]

function side(
  runId: string,
  requestStatus: string,
  responseStatus: string = requestStatus,
  outputSource: 'artifact' | 'inline' | 'none' = 'inline',
) {
  return {
    runId,
    agentId: 'agent.support',
    status: 'ok',
    model: 'model-large',
    runtime: 'native',
    step: 0,
    llmStepCount: 2,
    spanId: 'span-1',
    spanName: 'llm.call',
    metadata: null,
    content: { request: requestStatus, response: responseStatus },
    outputSource,
  }
}

const SAMPLE_METRICS_LEFT: CompareRunMetrics = {
  durationMs: 900,
  inputTokens: 150,
  outputTokens: 60,
  cachedInputTokens: 40,
  reasoningTokens: 10,
  totalTokens: 210,
  cost: { amount: '0.03', currencyCode: 'USD' },
  llmSteps: 2,
  toolCalls: 2,
  guardrails: { pass: 2, warn: 1, block: 0, total: 3 },
}

const SAMPLE_METRICS_RIGHT: CompareRunMetrics = {
  durationMs: 600,
  inputTokens: 100,
  outputTokens: 40,
  cachedInputTokens: 10,
  reasoningTokens: 5,
  totalTokens: 140,
  cost: { amount: '0.02', currencyCode: 'USD' },
  llmSteps: 1,
  toolCalls: 1,
  guardrails: { pass: 1, warn: 0, block: 1, total: 2 },
}

const SAMPLE_METRICS_DELTA: CompareRunMetricsDelta = {
  durationMs: 300,
  inputTokens: 50,
  outputTokens: 20,
  cachedInputTokens: 30,
  reasoningTokens: 5,
  totalTokens: 70,
  cost: { amount: '0.01', currencyCode: 'USD' },
  llmSteps: 1,
  toolCalls: 1,
  guardrails: { pass: 1, warn: 1, block: -1, total: 1 },
}

const COMPARE_INCLUDED = {
  step: 0,
  content: 'included',
  left: side(RUN_ID, 'ok', 'ok', 'artifact'),
  right: side(SOURCE_ID, 'ok', 'ok', 'inline'),
  metrics: {
    left: SAMPLE_METRICS_LEFT,
    right: SAMPLE_METRICS_RIGHT,
    delta: SAMPLE_METRICS_DELTA,
  },
  diff: {
    manifest: [{ key: 'om.agent.prompt_override_version', left: 'v2', right: 'v1' }],
    params: [{ key: 'gen_ai.request.temperature', left: 0.2, right: 0.7 }],
    output: {
      changed: true,
      truncated: false,
      entries: [{ path: '$.answer', op: 'changed', left: 'Approved', right: 'Denied' }],
    },
    request: {
      systemPrompt: {
        changed: true,
        truncated: false,
        lines: [
          { op: 'equal', text: 'You are a support agent.' },
          { op: 'removed', text: 'Be brief.' },
          { op: 'added', text: 'Be thorough.' },
        ],
      },
      messages: { changed: true, truncated: false, entries: [{ path: '$[0].content', op: 'changed', left: 'a', right: 'b' }] },
      tools: { changed: false, truncated: false, entries: [] },
    },
    response: {
      text: {
        changed: true,
        truncated: false,
        lines: [
          { op: 'removed', text: 'Refund approved.' },
          { op: 'added', text: 'Refund denied.' },
        ],
      },
      toolCalls: {
        changed: true,
        truncated: false,
        entries: [{ path: '$[0].arguments.id', op: 'changed', left: '1', right: '2' }],
      },
      object: {
        changed: true,
        truncated: false,
        entries: [{ path: '$.verdict', op: 'changed', left: 'ok', right: 'no' }],
      },
      finishReason: { key: 'finishReason', left: 'tool-calls', right: 'stop' },
    },
  },
}

const COMPARE_FORBIDDEN = {
  step: 0,
  content: 'forbidden',
  left: side(RUN_ID, 'forbidden', 'forbidden', 'inline'),
  right: side(PREVIOUS_ID, 'forbidden', 'forbidden', 'inline'),
  metrics: {
    left: SAMPLE_METRICS_LEFT,
    right: SAMPLE_METRICS_RIGHT,
    delta: SAMPLE_METRICS_DELTA,
  },
  diff: {
    manifest: [],
    params: [],
    output: {
      changed: true,
      truncated: false,
      entries: [{ path: '$.summary', op: 'changed', left: 'New', right: 'Old' }],
    },
  },
}

function respond(status: number, result: unknown) {
  return { ok: status >= 200 && status < 300, status, result, response: {}, cacheStatus: null }
}

function routeApi(compareResult: unknown, listItems: unknown[] = [], compareStatus = 200) {
  apiCallMock.mockImplementation((url: string) => {
    if (url.includes('/compare?')) return Promise.resolve(respond(compareStatus, compareResult))
    if (url.startsWith('/api/agent_orchestrator/runs?')) return Promise.resolve(respond(200, { items: listItems }))
    return Promise.resolve(respond(404, null))
  })
}

function compareCalls(): string[] {
  return apiCallMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/compare?'))
}

const LIST_ITEMS = [
  { id: OLDER_ID, agent_id: 'agent.support', status: 'ok', created_at: '2026-10-18T10:00:00.000Z' },
  { id: PREVIOUS_ID, agent_id: 'agent.support', status: 'error', created_at: '2026-10-19T10:00:00.000Z' },
  { id: NEWER_ID, agent_id: 'agent.support', status: 'ok', created_at: '2026-10-21T10:00:00.000Z' },
]

function activateTab(labelKey: string) {
  fireEvent.click(screen.getByRole('tab', { name: labelKey }))
}

beforeEach(() => {
  apiCallMock.mockReset()
  flashMock.mockReset()
})

describe('run compare helpers', () => {
  it('lists recent runs of the same agent while defaulting to re-run source or latest earlier run', () => {
    const subject = { id: RUN_ID, agentId: 'agent.support', createdAt: '2026-10-20T10:00:00.000Z', rerunOfRunId: null }
    const runs = [
      runView({ id: OLDER_ID, createdAt: '2026-10-18T10:00:00.000Z' }),
      runView({ id: PREVIOUS_ID, createdAt: '2026-10-19T10:00:00.000Z' }),
      runView({ id: NEWER_ID, createdAt: '2026-10-21T10:00:00.000Z' }),
      runView({ id: 'other-agent', agentId: 'agent.other', createdAt: '2026-10-19T12:00:00.000Z' }),
      runView(),
    ]
    const recent = recentRunCandidates(subject, runs)
    expect(recent.map((candidate) => candidate.id)).toEqual([NEWER_ID, PREVIOUS_ID, OLDER_ID])
    expect(previousRunCandidates(subject, runs).map((candidate) => candidate.id)).toEqual([PREVIOUS_ID, OLDER_ID])
    expect(pickDefaultCompareTarget(subject, recent)).toBe(PREVIOUS_ID)
    expect(pickDefaultCompareTarget({ ...subject, rerunOfRunId: SOURCE_ID }, recent)).toBe(SOURCE_ID)
    expect(pickDefaultCompareTarget(subject, [recent[0]])).toBe(NEWER_ID)
    expect(pickDefaultCompareTarget(subject, [])).toBeNull()
  })

  it('builds the recent-runs candidate URL for the same agent within the page size cap', () => {
    const url = new URL(
      buildCompareCandidatesUrl({ id: RUN_ID, agentId: 'agent.support', createdAt: '2026-10-20T10:00:00.000Z' }),
      'http://localhost',
    )
    expect(url.pathname).toBe('/api/agent_orchestrator/runs')
    expect(url.searchParams.get('agentId')).toBe('agent.support')
    expect(url.searchParams.get('createdBefore')).toBeNull()
    expect(Number(url.searchParams.get('pageSize'))).toBeLessThanOrEqual(100)
  })

  it('validates UUID inputs and formats signed metric deltas', () => {
    expect(parseRunUuid(`  ${MANUAL_ID}  `)).toBe(MANUAL_ID)
    expect(parseRunUuid('  66666666-6666-4666-8666-66666666666A  ')).toBe('66666666-6666-4666-8666-66666666666a')
    expect(parseRunUuid('not-a-uuid')).toBeNull()
    expect(parseRunUuid('   ')).toBeNull()
    expect(formatSignedCountDelta(42, 'en')).toBe('+42')
    expect(formatSignedCountDelta(-7, 'en')).toBe('-7')
    expect(formatSignedCountDelta(0, 'en')).toBe('0')
    expect(formatSignedCountDelta(null, 'en')).toBeNull()
    expect(formatSignedDurationDelta(300)).toBe('+300ms')
    expect(formatSignedDurationDelta(-1500)).toBe('-1.5s')
    expect(formatMetricsCost({ amount: '0.03', currencyCode: 'USD' }, 'en-US')).toBe('$0.03')
    expect(formatMetricsCost({ amount: '0.000012', currencyCode: 'USD' }, 'en-US')).toBe('$0.000012')
    expect(formatMetricsCost(null, 'en-US')).toBeNull()
    expect(formatSignedCostDelta(SAMPLE_METRICS_DELTA.cost, 'en-US')).toBe('+$0.01')
    expect(formatSignedCostDelta({ amount: '-0.000012', currencyCode: 'USD' }, 'en-US')).toBe('-$0.000012')
    expect(formatSignedCostDelta({ amount: '0', currencyCode: 'USD' }, 'en-US')).toBe('$0.00')
    expect(formatSignedCostDelta(null, 'en-US')).toBeNull()
    expect(costDeltaSign({ amount: '0.01', currencyCode: 'USD' })).toBe(1)
    expect(costDeltaSign({ amount: '-0.000001', currencyCode: 'USD' })).toBe(-1)
    expect(costDeltaSign({ amount: '0', currencyCode: 'USD' })).toBe(0)
    expect(costDeltaSign(null)).toBeNull()
  })

  it('bounds concurrent work', async () => {
    let active = 0
    let peak = 0
    const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (value) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active -= 1
      return value * 2
    })
    expect(results).toEqual([2, 4, 6, 8, 10, 12])
    expect(peak).toBe(2)
  })

  it('collects request and response content per model call with per-side status', async () => {
    const fetcher = jest.fn(async (kind: string, key: string) =>
      key.endsWith('req-2') ? { status: 'expired' as const } : { status: 'ok' as const, payload: { kind, key } },
    )
    const content = await collectRunContent(SPANS, fetcher)
    expect(content).toEqual([
      {
        spanId: 'span-1',
        step: 1,
        request: { status: 'ok', payload: { kind: 'llm_request', key: '1761650000000/req-1' } },
        response: { status: 'ok', payload: { kind: 'llm_response', key: '1761650000000/res-1' } },
      },
      { spanId: 'span-2', step: 2, request: { status: 'expired' }, response: { status: 'not_captured' } },
    ])
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('accepts createdBefore on the runs list and applies it as an upper created_at bound', () => {
    expect(runListQuerySchema.safeParse({ createdBefore: '2026-10-20T10:00:00.000Z' }).success).toBe(true)
    expect(runListQuerySchema.safeParse({ createdBefore: 'yesterday' }).success).toBe(false)
    const source = fs.readFileSync(path.join(__dirname, '..', 'api', 'runs', 'route.ts'), 'utf8')
    expect(source).toContain('if (query.createdBefore) createdAtRange.$lt')
  })
})

describe('RunCompareDialog', () => {
  it('compares against the re-run source by default and renders KPI strip, summary, request, and response/output tabs', async () => {
    routeApi(COMPARE_INCLUDED, LIST_ITEMS)
    renderWithProviders(
      <RunCompareDialog open onOpenChange={jest.fn()} run={runView({ rerunOfRunId: SOURCE_ID })} spans={SPANS} />,
    )
    await screen.findByTestId('run-compare-result')
    expect(compareCalls()[0]).toBe(`/api/agent_orchestrator/runs/${RUN_ID}/compare?with=${SOURCE_ID}&step=0`)
    expect(screen.getByTestId('compare-kpi-strip')).toBeTruthy()
    expect(screen.getByTestId('compare-metrics-table')).toBeTruthy()
    expect(screen.getByText('om.agent.prompt_override_version')).toBeTruthy()
    expect(screen.getByText('gen_ai.request.temperature')).toBeTruthy()

    activateTab('agent_orchestrator.trace.compare.tabs.request')
    const prompt = await screen.findByTestId('compare-system-prompt')
    expect(prompt.querySelector('[data-op="removed"]')?.textContent).toContain('Be brief.')
    expect(prompt.querySelector('[data-op="added"]')?.textContent).toContain('Be thorough.')
    expect(screen.getByText('$[0].content')).toBeTruthy()
    expect(screen.queryByTestId('compare-content-forbidden')).toBeNull()

    activateTab('agent_orchestrator.trace.compare.tabs.response')
    const responseText = await screen.findByTestId('compare-response-text')
    expect(responseText.querySelector('[data-op="removed"]')?.textContent).toContain('Refund approved.')
    expect(responseText.querySelector('[data-op="added"]')?.textContent).toContain('Refund denied.')
    expect(screen.getByTestId('compare-response-tool-calls').textContent).toContain('$[0].arguments.id')
    expect(screen.getByTestId('compare-response-object').textContent).toContain('$.verdict')
    expect(screen.getByTestId('compare-response-finish-reason').textContent).toContain('tool-calls')
    expect(screen.getByTestId('compare-output').textContent).toContain('$.answer')
  })

  it('falls back to the previous run of the same agent even when newer runs exist', async () => {
    routeApi(COMPARE_FORBIDDEN, LIST_ITEMS)
    renderWithProviders(<RunCompareDialog open onOpenChange={jest.fn()} run={runView()} spans={SPANS} />)
    await screen.findByTestId('run-compare-result')
    const listCall = apiCallMock.mock.calls.map((call) => String(call[0])).find((url) => url.includes('runs?'))
    expect(listCall).toContain('agentId=agent.support')
    expect(compareCalls()[0]).toContain(`with=${PREVIOUS_ID}`)
  })

  it('explains view_content on Request and Response tabs while still showing Final Output Diff under trace.view', async () => {
    routeApi(COMPARE_FORBIDDEN, LIST_ITEMS)
    renderWithProviders(<RunCompareDialog open onOpenChange={jest.fn()} run={runView()} spans={SPANS} />)
    await screen.findByTestId('run-compare-result')

    activateTab('agent_orchestrator.trace.compare.tabs.request')
    const alert = await screen.findByTestId('compare-content-forbidden')
    expect(alert.textContent).toContain('agent_orchestrator.trace.compare.contentForbidden')
    expect(screen.queryByTestId('compare-system-prompt')).toBeNull()

    activateTab('agent_orchestrator.trace.compare.tabs.response')
    const responseAlert = await screen.findByTestId('compare-response-forbidden')
    expect(responseAlert.textContent).toContain('agent_orchestrator.trace.compare.responseForbidden')
    expect(screen.getByTestId('compare-output').textContent).toContain('$.summary')
  })

  it('labels a side whose content was not stored for lack of encryption with its own status', async () => {
    routeApi({ ...COMPARE_INCLUDED, right: side(SOURCE_ID, 'encryption_unavailable', 'encryption_unavailable') }, LIST_ITEMS)
    renderWithProviders(
      <RunCompareDialog open onOpenChange={jest.fn()} run={runView({ rerunOfRunId: SOURCE_ID })} spans={SPANS} />,
    )
    const result = await screen.findByTestId('run-compare-result')
    expect(result.textContent).toContain('agent_orchestrator.trace.compare.contentStatus.encryption_unavailable')
  })

  it('allows pasting and validating an arbitrary run UUID', async () => {
    const hexRunId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    routeApi(COMPARE_INCLUDED, [])
    renderWithProviders(<RunCompareDialog open onOpenChange={jest.fn()} run={runView({ id: hexRunId })} spans={SPANS} />)
    await screen.findByTestId('compare-no-target')
    expect(compareCalls()).toHaveLength(0)

    const input = screen.getByTestId('compare-uuid-input')
    fireEvent.change(input, { target: { value: 'invalid' } })
    fireEvent.click(screen.getByTestId('compare-uuid-apply'))
    expect(screen.getByTestId('compare-uuid-error').textContent).toContain('agent_orchestrator.trace.compare.invalidRunId')
    expect(compareCalls()).toHaveLength(0)

    fireEvent.change(input, { target: { value: hexRunId.toUpperCase() } })
    fireEvent.click(screen.getByTestId('compare-uuid-apply'))
    expect(screen.getByTestId('compare-uuid-error').textContent).toContain('agent_orchestrator.trace.compare.sameRunError')
    expect(compareCalls()).toHaveLength(0)

    fireEvent.change(input, { target: { value: MANUAL_ID } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByTestId('run-compare-result')
    expect(compareCalls()[0]).toBe(`/api/agent_orchestrator/runs/${hexRunId}/compare?with=${MANUAL_ID}&step=0`)
  })

  it('omits the cost delta badge when cost delta is null across incomparable currencies', async () => {
    routeApi(
      {
        ...COMPARE_INCLUDED,
        metrics: {
          left: { ...SAMPLE_METRICS_LEFT, cost: { amount: '0.03', currencyCode: 'USD' } },
          right: { ...SAMPLE_METRICS_RIGHT, cost: { amount: '0.02', currencyCode: 'EUR' } },
          delta: { ...SAMPLE_METRICS_DELTA, cost: null },
        },
      },
      LIST_ITEMS,
    )
    renderWithProviders(
      <RunCompareDialog open onOpenChange={jest.fn()} run={runView({ rerunOfRunId: SOURCE_ID })} spans={SPANS} />,
    )
    await screen.findByTestId('run-compare-result')
    const costTile = screen.getByTestId('compare-kpi-cost')
    expect(costTile.textContent).not.toContain('+')
    expect(costTile.textContent).not.toContain('-')
  })

  it('recomputes on Cmd/Ctrl+Enter and closes on Escape', async () => {
    routeApi(COMPARE_INCLUDED, LIST_ITEMS)
    const onOpenChange = jest.fn()
    renderWithProviders(
      <RunCompareDialog open onOpenChange={onOpenChange} run={runView({ rerunOfRunId: SOURCE_ID })} spans={SPANS} />,
    )
    await screen.findByTestId('run-compare-result')
    expect(compareCalls()).toHaveLength(1)
    const dialog = screen.getByTestId('run-compare-dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(compareCalls()).toHaveLength(2))
    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(compareCalls()).toHaveLength(3))
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('RunCopyMenu', () => {
  let writeText: jest.Mock

  beforeEach(() => {
    writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  })

  it('copies run metadata only', async () => {
    renderWithProviders(<RunCopyMenu run={runView()} spans={SPANS} canViewContent={false} />)
    fireEvent.click(screen.getByTestId('run-copy-menu'))
    expect(screen.queryByTestId('run-copy-content')).toBeNull()
    fireEvent.click(await screen.findByTestId('run-copy-metadata'))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const payload = JSON.parse(writeText.mock.calls[0][0])
    expect(payload.schema).toBe(RUN_COPY_SCHEMA)
    expect(payload.run.id).toBe(RUN_ID)
    expect(payload.spans).toHaveLength(3)
    expect(payload).toHaveProperty('manifest')
    expect(payload).not.toHaveProperty('content')
    expect(apiCallMock).not.toHaveBeenCalled()
    expect(flashMock).toHaveBeenCalledWith('agent_orchestrator.trace.copied', 'success')
  })

  it('copies run metadata with lazily fetched content when permitted', async () => {
    apiCallMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('req-2')
          ? respond(410, null)
          : respond(200, { payload: { from: new URL(url, 'http://x').searchParams.get('key') } }),
      ),
    )
    renderWithProviders(<RunCopyMenu run={runView()} spans={SPANS} canViewContent />)
    fireEvent.click(screen.getByTestId('run-copy-menu'))
    fireEvent.click(await screen.findByTestId('run-copy-content'))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const payload = JSON.parse(writeText.mock.calls[0][0])
    expect(payload.schema).toBe(RUN_COPY_SCHEMA)
    expect(payload.content).toEqual([
      {
        spanId: 'span-1',
        step: 1,
        request: { status: 'ok', payload: { from: '1761650000000/req-1' } },
        response: { status: 'ok', payload: { from: '1761650000000/res-1' } },
      },
      { spanId: 'span-2', step: 2, request: { status: 'expired' }, response: { status: 'not_captured' } },
    ])
    expect(apiCallMock).toHaveBeenCalledTimes(3)
  })

  it('flashes an error when the clipboard rejects', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'))
    renderWithProviders(<RunCopyMenu run={runView()} spans={SPANS} canViewContent={false} />)
    fireEvent.click(screen.getByTestId('run-copy-menu'))
    fireEvent.click(await screen.findByTestId('run-copy-metadata'))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('agent_orchestrator.trace.copyFailed', 'error'))
  })
})
