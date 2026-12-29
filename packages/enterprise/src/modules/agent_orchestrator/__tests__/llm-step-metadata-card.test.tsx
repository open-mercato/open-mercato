/**
 * @jest-environment jsdom
 */

import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { LlmStepMetadataCard } from '../components/trace/LlmStepMetadataCard'
import {
  deriveLlmStepRows,
  fidelityBadgeVariant,
  formatCostMicros,
} from '../components/trace/llmStepRows'
import { GEN_AI_ATTRIBUTES, OM_LLM_ATTRIBUTES } from '../lib/trace/genAiAttributes'
import type { SpanView } from '../components/types'

jest.mock('next/dynamic', () => () => jest.requireActual('../components/trace/LlmStepPanels').default)
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))

const apiCallMock = apiCall as jest.Mock
const useBackendChromeMock = useBackendChrome as jest.Mock
const RUN_ID = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  apiCallMock.mockReset()
  useBackendChromeMock.mockReturnValue({ payload: { grantedFeatures: ['agent_orchestrator.*'] } })
})

function span(overrides: Partial<SpanView>): SpanView {
  return {
    id: 'span-1',
    externalSpanId: null,
    parentSpanId: null,
    sequence: 0,
    name: 'llm.step',
    kind: 'llm',
    startedAt: '2026-10-26T10:00:00.000Z',
    endedAt: '2026-10-26T10:00:01.000Z',
    durationMs: 1000,
    status: 'ok',
    attributes: null,
    ...overrides,
  }
}

const RECORDED_ATTRIBUTES = {
  [GEN_AI_ATTRIBUTES.providerName]: 'example-provider',
  [GEN_AI_ATTRIBUTES.requestModel]: 'model-large',
  [GEN_AI_ATTRIBUTES.responseModel]: 'model-large-2026',
  [GEN_AI_ATTRIBUTES.requestTemperature]: 0.2,
  [GEN_AI_ATTRIBUTES.requestMaxTokens]: 512,
  [GEN_AI_ATTRIBUTES.usageInputTokens]: 1200,
  [GEN_AI_ATTRIBUTES.usageOutputTokens]: 80,
  [GEN_AI_ATTRIBUTES.usageCacheReadInputTokens]: 1000,
  [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 30,
  [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
  [OM_LLM_ATTRIBUTES.costMicros]: 3,
  [OM_LLM_ATTRIBUTES.costCurrency]: 'EUR',
  [OM_LLM_ATTRIBUTES.latencyMs]: 640,
  [OM_LLM_ATTRIBUTES.captureFidelity]: 'exact',
}

const DEFAULTS_ATTRIBUTES = {
  [GEN_AI_ATTRIBUTES.requestModel]: 'model-small',
  [GEN_AI_ATTRIBUTES.responseModel]: 'model-small',
  [OM_LLM_ATTRIBUTES.paramsDefaults]: true,
  [OM_LLM_ATTRIBUTES.captureFidelity]: 'reconstructed',
}

const USAGE_ONLY_ATTRIBUTES = {
  'gen_ai.usage.input_tokens': 10,
  'gen_ai.usage.output_tokens': 5,
  'gen_ai.response.finish_reasons': ['stop'],
}

describe('deriveLlmStepRows', () => {
  it('keeps only llm spans ordered by sequence and numbers the steps', () => {
    const rows = deriveLlmStepRows(
      [
        span({ id: 'b', sequence: 3, attributes: DEFAULTS_ATTRIBUTES }),
        span({ id: 'tool', sequence: 1, kind: 'tool' }),
        span({ id: 'a', sequence: 0, attributes: RECORDED_ATTRIBUTES }),
      ],
      'USD',
    )
    expect(rows.map((row) => [row.id, row.step])).toEqual([
      ['a', 1],
      ['b', 2],
    ])
  })

  it('maps recorded gen_ai attributes onto a row', () => {
    const [row] = deriveLlmStepRows([span({ attributes: RECORDED_ATTRIBUTES })], 'USD')
    expect(row).toMatchObject({
      recorded: true,
      provider: 'example-provider',
      requestModel: 'model-large',
      responseModel: 'model-large-2026',
      parameters: [
        { name: 'temperature', value: '0.2' },
        { name: 'max_tokens', value: '512' },
      ],
      usage: { inputTokens: 1200, outputTokens: 80, cachedInputTokens: 1000, reasoningTokens: 30 },
      costMicros: 3,
      currency: 'EUR',
      latencyMs: 640,
      finishReasons: ['tool-calls'],
      fidelity: 'exact',
    })
  })

  it('hides an identical response model and falls back to the run currency and span duration', () => {
    const [row] = deriveLlmStepRows([span({ attributes: DEFAULTS_ATTRIBUTES, durationMs: 250 })], 'PLN')
    expect(row.requestModel).toBe('model-small')
    expect(row.responseModel).toBeNull()
    expect(row.parameters).toEqual([])
    expect(row.currency).toBe('PLN')
    expect(row.latencyMs).toBe(250)
    expect(row.costMicros).toBeNull()
  })

  it('marks usage-only spans (capture off) as not recorded while keeping their tokens', () => {
    const [row] = deriveLlmStepRows([span({ attributes: USAGE_ONLY_ATTRIBUTES })], null)
    expect(row.recorded).toBe(false)
    expect(row.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(row.finishReasons).toEqual(['stop'])
    expect(row.fidelity).toBeNull()
    expect(row.currency).toBe('USD')
  })

  it('lists the settings the provider dropped with their display names', () => {
    const [row] = deriveLlmStepRows(
      [span({ attributes: { ...RECORDED_ATTRIBUTES, [OM_LLM_ATTRIBUTES.paramsIgnored]: ['temperature', 'maxOutputTokens'] } })],
      'USD',
    )
    expect(row.ignoredParameters).toEqual(['temperature', 'max_tokens'])
    const [plain] = deriveLlmStepRows([span({ attributes: RECORDED_ATTRIBUTES })], 'USD')
    expect(plain.ignoredParameters).toEqual([])
  })

  it('serializes stop sequences', () => {
    const [row] = deriveLlmStepRows(
      [span({ attributes: { [GEN_AI_ATTRIBUTES.requestStopSequences]: ['END', 'STOP'] } })],
      null,
    )
    expect(row.parameters).toEqual([{ name: 'stop_sequences', value: '["END","STOP"]' }])
  })
})

describe('formatCostMicros', () => {
  it('never rounds a non-zero cost to zero', () => {
    expect(formatCostMicros(1, 'USD', 'en')).toBe('0.000001 USD')
    expect(formatCostMicros(3, 'EUR', 'en')).toBe('0.000003 EUR')
  })

  it('keeps at least two fraction digits', () => {
    expect(formatCostMicros(1_500_000, 'USD', 'en')).toBe('1.50 USD')
    expect(formatCostMicros(0, 'USD', 'en')).toBe('0.00 USD')
  })
})

describe('fidelityBadgeVariant', () => {
  it('maps each fidelity to a status variant', () => {
    expect(fidelityBadgeVariant('exact')).toBe('success')
    expect(fidelityBadgeVariant('reconstructed')).toBe('warning')
    expect(fidelityBadgeVariant('reported')).toBe('info')
  })
})

describe('LlmStepMetadataCard', () => {
  it('renders nothing when the run has no llm spans', () => {
    renderWithProviders(<LlmStepMetadataCard runId={RUN_ID} spans={[span({ kind: 'tool' })]} currency="USD" />)
    expect(screen.queryByTestId('llm-step-metadata-card')).toBeNull()
  })

  it('renders one row per llm span with parameters, defaults and not-recorded notes', () => {
    renderWithProviders(
      <LlmStepMetadataCard
        runId={RUN_ID}
        spans={[
          span({ id: 'a', sequence: 0, attributes: RECORDED_ATTRIBUTES }),
          span({ id: 'b', sequence: 1, attributes: DEFAULTS_ATTRIBUTES }),
          span({ id: 'c', sequence: 2, attributes: USAGE_ONLY_ATTRIBUTES }),
        ]}
        currency="USD"
      />,
    )
    expect(screen.getByText('agent_orchestrator.trace.modelCalls')).not.toBeNull()
    const rows = screen.getAllByTestId('llm-step-row')
    expect(rows).toHaveLength(3)
    const recorded = within(rows[0])
    expect(recorded.getByText('model-large → model-large-2026')).not.toBeNull()
    expect(recorded.getByText('temperature=0.2')).not.toBeNull()
    expect(recorded.getByText('agent_orchestrator.trace.fidelity.exact')).not.toBeNull()
    expect(recorded.getByText(/0\.000003 EUR/)).not.toBeNull()
    const defaults = within(rows[1])
    expect(defaults.getByText('agent_orchestrator.trace.providerDefault')).not.toBeNull()
    expect(defaults.getByText('agent_orchestrator.trace.fidelity.reconstructed')).not.toBeNull()
    const usageOnly = within(rows[2])
    expect(usageOnly.getByText('agent_orchestrator.trace.notRecorded')).not.toBeNull()
    expect(usageOnly.getByText('stop')).not.toBeNull()
  })

  it('notes the settings the model ignored, next to the parameters and next to provider defaults', () => {
    renderWithProviders(
      <LlmStepMetadataCard
        runId={RUN_ID}
        spans={[
          span({ id: 'a', sequence: 0, attributes: { ...RECORDED_ATTRIBUTES, [OM_LLM_ATTRIBUTES.paramsIgnored]: ['topP'] } }),
          span({ id: 'b', sequence: 1, attributes: { ...DEFAULTS_ATTRIBUTES, [OM_LLM_ATTRIBUTES.paramsIgnored]: ['temperature'] } }),
          span({ id: 'c', sequence: 2, attributes: RECORDED_ATTRIBUTES }),
        ]}
        currency="USD"
      />,
    )
    const rows = screen.getAllByTestId('llm-step-row')
    expect(within(rows[0]).getByText('temperature=0.2')).not.toBeNull()
    expect(within(rows[0]).getByTestId('llm-step-params-ignored')).not.toBeNull()
    expect(within(rows[1]).getByText('agent_orchestrator.trace.providerDefault')).not.toBeNull()
    expect(within(rows[1]).getByTestId('llm-step-params-ignored')).not.toBeNull()
    expect(within(rows[2]).queryByTestId('llm-step-params-ignored')).toBeNull()
  })

  it('loads step content lazily only when a row is expanded', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { payload: { schema: 'om.llm_request.v1', system: 'Be brief.', messages: [], tools: [], params: {} } },
    })
    renderWithProviders(
      <LlmStepMetadataCard
        runId={RUN_ID}
        spans={[
          span({
            attributes: {
              ...RECORDED_ATTRIBUTES,
              [OM_LLM_ATTRIBUTES.contentStatus]: 'stored',
              [OM_LLM_ATTRIBUTES.contentRequestKey]: '1761650000000/request-object',
            },
          }),
        ]}
        currency="USD"
      />,
    )
    expect(screen.queryByTestId('llm-step-panels')).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'agent_orchestrator.trace.showContent' }))
    expect(await screen.findByText('Be brief.')).not.toBeNull()
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(apiCallMock.mock.calls[0][0]).toContain('kind=llm_request')
    fireEvent.click(screen.getByRole('button', { name: 'agent_orchestrator.trace.hideContent' }))
    expect(screen.queryByTestId('llm-step-panels')).toBeNull()
  })

  it('shows the permission alert without calling the API when view_content is not granted', () => {
    useBackendChromeMock.mockReturnValue({ payload: { grantedFeatures: ['agent_orchestrator.trace.view'] } })
    renderWithProviders(
      <LlmStepMetadataCard
        runId={RUN_ID}
        spans={[
          span({
            attributes: {
              ...RECORDED_ATTRIBUTES,
              [OM_LLM_ATTRIBUTES.contentStatus]: 'stored',
              [OM_LLM_ATTRIBUTES.contentRequestKey]: '1761650000000/request-object',
            },
          }),
        ]}
        currency="USD"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'agent_orchestrator.trace.showContent' }))
    expect(screen.getByTestId('llm-content-forbidden')).not.toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})
