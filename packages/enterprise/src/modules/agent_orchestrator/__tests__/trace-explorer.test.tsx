/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { TraceExplorer } from '../components/trace/TraceExplorer'
import type { RunView, SpanView, ToolCallView } from '../components/types'
import { GEN_AI_ATTRIBUTES } from '../lib/trace/genAiAttributes'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn().mockResolvedValue({ ok: false, status: 404, result: null }) }))

const dict = en as Record<string, string>

const run = {
  id: '11111111-1111-4111-8111-111111111111',
  agentId: 'catalog.product_researcher',
  status: 'ok',
  errorMessage: null,
  input: { productId: 'p-1' },
  output: { kind: 'research', data: { summary: 'ok' } },
  outputArtifactKey: null,
  createdAt: '2026-12-10T10:00:00.000Z',
  completedAt: '2026-12-10T10:00:03.000Z',
  runtime: 'native',
  externalRunId: null,
  model: 'test-model',
  latencyMs: 3000,
  costMinor: null,
  inputTokens: 100,
  outputTokens: 20,
  currency: null,
  agentVersion: null,
  workflowInstanceId: null,
} as unknown as RunView

function span(id: string, parentSpanId: string | null, kind: string, name: string, startedAt: string, durationMs: number, sequence: number): SpanView {
  return { id, externalSpanId: null, parentSpanId, sequence, name, kind, startedAt, endedAt: null, durationMs, status: 'ok', attributes: {} }
}

const spans: SpanView[] = [
  span('llm-1', null, 'llm', 'llm:test-model', '2026-12-10T10:00:00.000Z', 1500, 0),
  span('tool-1', 'llm-1', 'tool', 'catalog__get_product', '2026-12-10T10:00:01.000Z', 20, 1),
  span('llm-2', null, 'llm', 'llm:test-model', '2026-12-10T10:00:01.500Z', 1500, 2),
]

const toolCalls: ToolCallView[] = [
  {
    id: 'call-1',
    spanId: 'tool-1',
    toolName: 'catalog__get_product',
    status: 'ok',
    latencyMs: 20,
    errorMessage: null,
    requestSummary: { sku: 'SKU-REQUEST' },
    responseSummary: { name: 'Product response' },
    requestArtifactKey: null,
    responseArtifactKey: null,
  },
]

function renderExplorer(overrides?: { run?: Partial<RunView>; spans?: SpanView[] }) {
  const effectiveRun = { ...run, ...overrides?.run } as RunView
  const effectiveSpans = overrides?.spans ?? spans
  return renderWithProviders(
    <TraceExplorer
      run={effectiveRun}
      agentLabel="Product researcher"
      spans={effectiveSpans}
      toolCalls={toolCalls}
      canViewContent
    />,
    { dict },
  )
}

describe('TraceExplorer', () => {
  it('renders the run root with the span hierarchy beneath it', () => {
    renderExplorer()
    const rows = screen.getAllByTestId('trace-explorer-row')
    expect(rows.map((row) => row.getAttribute('data-span-kind'))).toEqual(['run', 'llm', 'tool', 'llm'])
    expect(rows.map((row) => row.getAttribute('aria-level'))).toEqual(['1', '2', '3', '2'])
    expect(within(rows[0]).getByText('Product researcher')).toBeTruthy()
  })

  it('opens on the run output and shows the selected tool request as input', () => {
    renderExplorer()
    const detail = screen.getByTestId('trace-explorer-detail')
    expect(within(detail).getByText(/"research"/)).toBeTruthy()

    fireEvent.click(screen.getAllByTestId('trace-explorer-row')[2])
    fireEvent.click(within(detail).getByRole('tab', { name: dict['agent_orchestrator.traces.explorer.tab.input'] }))
    expect(within(detail).getByText(/SKU-REQUEST/)).toBeTruthy()
  })

  it('filters spans by name and keeps the ancestors of a match', () => {
    renderExplorer()
    fireEvent.change(screen.getByPlaceholderText(dict['agent_orchestrator.traces.explorer.search']), {
      target: { value: 'get_product' },
    })
    const kinds = screen.getAllByTestId('trace-explorer-row').map((row) => row.getAttribute('data-span-kind'))
    expect(kinds).toEqual(['run', 'llm', 'tool'])
  })

  it('collapses a branch from the keyboard', () => {
    renderExplorer()
    const llmRow = screen.getAllByTestId('trace-explorer-row')[1]
    fireEvent.keyDown(llmRow, { key: 'ArrowLeft' })
    expect(screen.getAllByTestId('trace-explorer-row')).toHaveLength(3)
    expect(llmRow.getAttribute('aria-expanded')).toBe('false')
  })

  it('shows a Reasoning row marked as part of output for native runs with reasoning tokens', () => {
    renderExplorer({ run: { runtime: 'native', inputTokens: 1200, outputTokens: 800, reasoningTokens: 300 } })
    const detail = screen.getByTestId('trace-explorer-detail')
    fireEvent.click(within(detail).getByRole('tab', { name: dict['agent_orchestrator.traces.explorer.tab.details'] }))
    expect(within(detail).getByText(dict['agent_orchestrator.traces.explorer.reasoningTokens'])).toBeTruthy()
    expect(within(detail).getByText('300 (part of output)')).toBeTruthy()
  })

  it('falls back to span reasoning totals and marks opencode runs as separate from output', () => {
    const reasoningSpans: SpanView[] = [
      {
        ...spans[0],
        attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 120 },
      },
      spans[1],
      {
        ...spans[2],
        attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 80 },
      },
    ]
    renderExplorer({
      run: { runtime: 'opencode', inputTokens: 1200, outputTokens: 500, reasoningTokens: 0 },
      spans: reasoningSpans,
    })
    const detail = screen.getByTestId('trace-explorer-detail')
    fireEvent.click(within(detail).getByRole('tab', { name: dict['agent_orchestrator.traces.explorer.tab.details'] }))
    expect(within(detail).getByText(dict['agent_orchestrator.traces.explorer.reasoningTokens'])).toBeTruthy()
    expect(within(detail).getByText('200 (separate from output)')).toBeTruthy()
  })

  it('omits the Reasoning row when reasoning tokens are absent or zero', () => {
    renderExplorer({ run: { runtime: 'native', inputTokens: 100, outputTokens: 20, reasoningTokens: 0 } })
    const detail = screen.getByTestId('trace-explorer-detail')
    fireEvent.click(within(detail).getByRole('tab', { name: dict['agent_orchestrator.traces.explorer.tab.details'] }))
    expect(within(detail).queryByText(dict['agent_orchestrator.traces.explorer.reasoningTokens'])).toBeNull()
  })
})
