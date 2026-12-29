/** @jest-environment jsdom */
import * as React from 'react'
import { render } from '@testing-library/react'
import CustomerTodosWidget from '../customer-todos/widget.client'
import NewCustomersWidget from '../new-customers/widget.client'
import NewCustomersKpiWidget from '../new-customers-kpi/widget.client'
import NewDealsWidget from '../new-deals/widget.client'
import NextInteractionsWidget from '../next-interactions/widget.client'

const mockApiCall = jest.fn()
const mockFetchWidgetData = jest.fn()
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/ui/backend/dashboard/widgetData', () => ({ useWidgetData: () => mockFetchWidgetData }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate, useLocale: () => 'en-US' }))
jest.mock('@open-mercato/ui/backend/charts', () => ({ KpiCard: () => null }))
jest.mock('@open-mercato/ui/backend/date-range', () => ({
  isValidDateRangePreset: () => true, DateRangeSelect: () => null,
}))

it('does not read customer data when rendering settings or receiving refresh tokens there', () => {
  const props = {
    mode: 'settings' as const,
    layout: { id: 'widget', widgetId: 'widget', order: 0 },
    context: { userId: 'user' },
    onSettingsChange: jest.fn(),
    onRefreshStateChange: jest.fn(),
    settings: { pageSize: 5, kind: 'all', includePast: false, dateRange: 'this_month', showComparison: true } as const,
  }
  const settings = (refreshToken: number) => (
    <>
      <CustomerTodosWidget {...props} refreshToken={refreshToken} />
      <NewCustomersWidget {...props} refreshToken={refreshToken} />
      <NewCustomersKpiWidget {...props} refreshToken={refreshToken} />
      <NewDealsWidget {...props} refreshToken={refreshToken} />
      <NextInteractionsWidget {...props} refreshToken={refreshToken} />
    </>
  )
  const view = render(settings(0))
  view.rerender(settings(1))
  expect(mockApiCall).not.toHaveBeenCalled()
  expect(mockFetchWidgetData).not.toHaveBeenCalled()
  expect(props.onRefreshStateChange).not.toHaveBeenCalled()
})
