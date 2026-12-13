/** @jest-environment jsdom */
import * as React from 'react'
import { act, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, type AiInsightsSettings } from '../config'
import AiInsightsWidget from '../widget.client'

jest.mock('@open-mercato/ui/ai', () => ({
  AI_ASSISTANT_LAUNCHER_OPEN_EVENT: 'om:open-ai-assistant-launcher',
}))

const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/ui/backend/charts', () => ({ DeltaBadge: () => null, MetricDelta: () => null }))
jest.mock('@open-mercato/ui/backend/detail', () => jest.requireActual('@open-mercato/ui/backend/detail/ErrorMessage'))

function queueResponse(value: number | Error) {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  mockApiCall.mockImplementationOnce(async () => {
    await pending
    if (value instanceof Error) throw value
    return {
      ok: true,
      status: 200,
      result: {
        metrics: [{ key: 'orders', label: 'orders', value, previousValue: null, deltaPct: null }],
        digest: null,
        aiAvailable: true,
        cached: false,
      },
    }
  })
  return () => act(async () => { finish() })
}

function widgetProps(): DashboardWidgetComponentProps<AiInsightsSettings> {
  return {
    mode: 'view',
    layout: { id: 'insights', widgetId: 'dashboards.analytics.aiInsights', order: 0 },
    settings: DEFAULT_SETTINGS,
    context: {
      userId: 'user-1',
      dateRange: { preset: 'custom', from: '2026-07-01', to: '2026-07-31', compare: 'none' },
    },
    onSettingsChange: jest.fn(),
    refreshToken: 0,
    onRefreshStateChange: jest.fn(),
  }
}

beforeEach(() => { mockApiCall.mockReset() })

it('keeps the latest range loading and visible when superseded requests finish out of order', async () => {
  const finishOldSuccess = queueResponse(11)
  const finishOldError = queueResponse(new Error('Previous range failed'))
  const finishCurrent = queueResponse(42)
  const props = widgetProps()
  const { rerender } = renderWithProviders(<AiInsightsWidget {...props} />)
  rerender(<AiInsightsWidget {...props} refreshToken={1} />)
  const context = {
    ...props.context,
    dateRange: { preset: 'custom', from: '2026-07-15', to: '2026-07-31', compare: 'none' } as const,
  }
  rerender(<AiInsightsWidget {...props} context={context} refreshToken={1} />)

  await finishOldError()
  expect(screen.getByRole('status')).toBeInTheDocument()
  expect(props.onRefreshStateChange).not.toHaveBeenCalledWith(false)

  await finishCurrent()
  expect(screen.getByText('42')).toBeInTheDocument()
  await finishOldSuccess()
  expect(screen.getByText('42')).toBeInTheDocument()
  expect(screen.queryByText('11')).not.toBeInTheDocument()
  expect(props.onRefreshStateChange).toHaveBeenCalledTimes(4)
})

it('aborts on unmount and ignores the pending response', async () => {
  const finish = queueResponse(11)
  const props = widgetProps()
  const { unmount } = renderWithProviders(<AiInsightsWidget {...props} />)
  const signal = mockApiCall.mock.calls[0][1].signal as AbortSignal
  unmount()
  expect(signal.aborted).toBe(true)
  await finish()
  expect(props.onRefreshStateChange).not.toHaveBeenCalledWith(false)
})

it.each([
  { currency: 'GBP', current: '£25.50', previous: '£20.75', unlabelled: false },
  { currency: null, current: '25.50', previous: '20.75', unlabelled: true },
  { currency: undefined, current: '25.50', previous: '20.75', unlabelled: true },
])('formats revenue and AOV with their verified currency ($currency)', async ({ currency, current, previous, unlabelled }) => {
  mockApiCall.mockResolvedValue({
    ok: true,
    result: {
      metrics: [
        { key: 'aov', label: 'aov', value: 25.5, previousValue: 20.75, currency, deltaPct: null },
        { key: 'revenue', label: 'revenue', value: 255, previousValue: null, currency, deltaPct: null },
      ],
      digest: null, cached: false, aiAvailable: true,
    },
  })
  renderWithProviders(<AiInsightsWidget {...widgetProps()} />)
  expect(await screen.findByTitle(`${current}, Previous: ${previous}`)).toBeInTheDocument()
  expect(screen.getByTitle(unlabelled ? '255' : '£255')).toBeInTheDocument()
  expect(screen.queryAllByText('Amounts shown without a currency')).toHaveLength(unlabelled ? 1 : 0)
})
