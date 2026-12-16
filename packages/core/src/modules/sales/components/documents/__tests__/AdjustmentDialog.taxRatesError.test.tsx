/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AdjustmentDialog } from '../AdjustmentDialog'

type FieldRenderProps = {
  value: unknown
  setValue: (value: unknown) => void
  setFormValue: (key: string, value: unknown) => void
  values: Record<string, unknown>
}
type FieldDef = { id: string; component?: (props: FieldRenderProps) => React.ReactNode }

const mockApiCall = jest.fn()
const mockReportError = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string, fallback?: string) => fallback ?? key, useLocale: () => 'en' }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: ({ label }: { label: string }) => <div role="status">{label}</div> }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ fields }: { fields: FieldDef[] }) => {
    const taxField = fields.find((field) => field.id === 'taxRateId')
    return (
      <div data-testid="tax-field">
        {taxField?.component?.({ value: null, setValue: () => {}, setFormValue: () => {}, values: {} })}
      </div>
    )
  },
}))

const options = [{ value: 'custom', label: 'Custom', color: null, icon: null }]
const labels = { addTitle: 'Add adjustment', editTitle: 'Edit adjustment', submitCreate: 'Add adjustment', submitUpdate: 'Save changes' }
const props = { open: true, onOpenChange: jest.fn(), kind: 'quote' as const, currencyCode: 'USD', kindOptions: options, loadKindOptions: jest.fn(async () => options), labels, onSubmit: jest.fn() }

const vatRate = { id: '11111111-1111-4111-8111-111111111111', name: 'VAT', code: 'vat', rate: 23, isDefault: false }

describe('AdjustmentDialog tax class loading failure', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockReportError.mockReset()
  })

  it('shows an error with a retry action instead of an empty tax class list, and recovers on retry', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 500, result: { items: [] } })
    render(<AdjustmentDialog {...props} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load tax classes.')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'sales', code: 'sales.tax_rates_fetch_failed' })

    mockApiCall.mockResolvedValue({ ok: true, result: { items: [vatRate], totalPages: 1 } })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(mockApiCall).toHaveBeenCalledWith(
      expect.stringContaining('/api/sales/tax-rates?page=1&pageSize=100'),
      undefined,
      expect.anything(),
    )
  })

  it('shows no error when tax classes load', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [vatRate], totalPages: 1 } })
    render(<AdjustmentDialog {...props} />)

    await screen.findByTestId('tax-field')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
