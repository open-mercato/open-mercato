/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useLocale: () => 'en-GB', useT: () => translate }
})
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/ui/backend/charts', () => ({ VisualizationPicker: () => null }))
jest.mock('@open-mercato/ui/backend/date-range', () => ({ DateRangeSelect: () => null, isValidDateRangePreset: () => false }))
jest.mock('@open-mercato/ui/backend/dashboard/widgetData', () => ({
  WidgetDataBatchProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('../widget.client', () => ({ __esModule: true, default: () => null }))

import CustomMetricSetupWizard from '../SetupWizard'
import { DEFAULT_SETTINGS } from '../config'
import type { CatalogEntity } from '../lib'

const orders: CatalogEntity = {
  entityType: 'sales:orders',
  label: 'Sales orders',
  dateField: null,
  fields: [{ field: 'id', label: 'ID', kind: 'uuid', aggregates: ['count'], groupable: false }],
}

async function generateWith(aiCall: { ok: boolean; status: number; result: unknown }) {
  mockApiCall.mockImplementation(async (url: string) => (
    url.endsWith('/catalog') ? { ok: true, status: 200, result: { entities: [orders] } } : aiCall
  ))
  render(
    <CustomMetricSetupWizard open initialSettings={DEFAULT_SETTINGS} context={{ userId: 'user-1' }} onComplete={jest.fn()} onCancel={jest.fn()} />,
  )
  fireEvent.click(await screen.findByText('dashboards.widgets.customMetric.ai.cta'))
  fireEvent.change(screen.getByPlaceholderText('dashboards.widgets.customMetric.ai.placeholder'), { target: { value: 'Orders by status' } })
  fireEvent.click(screen.getByRole('button', { name: 'dashboards.widgets.customMetric.ai.generate' }))
}

describe('CustomMetricSetupWizard', () => {
  it('shows the message of the response when the request limit is reached', async () => {
    await generateWith({ ok: false, status: 429, result: { error: 'Too many requests, try again in a minute' } })

    expect(await screen.findByText('Too many requests, try again in a minute')).toBeInTheDocument()
  })

  it('shows the generic message for any other failure', async () => {
    await generateWith({ ok: false, status: 500, result: { error: 'Internal error' } })

    expect(await screen.findByText('dashboards.widgets.customMetric.ai.error')).toBeInTheDocument()
  })
})
