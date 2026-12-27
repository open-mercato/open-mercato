/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AdjustmentDialog } from '../AdjustmentDialog'

const mockApiCall = jest.fn()
let mockLocale = 'en'
let mockFormSubmit: ((values: Record<string, unknown>) => Promise<void>) | null = null
let mockFormProps: {
  formId?: string
  resourceKind?: string
  resourceId?: string
  onSubmitSuccess?: () => Promise<void> | void
} | null = null
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string, fallback?: string) => fallback ?? key, useLocale: () => mockLocale }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: ({ label }: { label: string }) => <div role="status">{label}</div> }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    formId,
    resourceKind,
    resourceId,
    initialValues,
    onSubmit,
    onSubmitSuccess,
  }: {
    formId?: string
    resourceKind?: string
    resourceId?: string
    initialValues: Record<string, unknown>
    onSubmit: (values: Record<string, unknown>) => Promise<void>
    onSubmitSuccess?: () => Promise<void> | void
  }) => {
    mockFormSubmit = onSubmit
    mockFormProps = { formId, resourceKind, resourceId, onSubmitSuccess }
    const [label, setLabel] = React.useState(String(initialValues.label ?? ''))
    React.useEffect(() => setLabel(String(initialValues.label ?? '')), [initialValues])
    return <input aria-label="Adjustment label" value={label} onChange={(event) => setLabel(event.target.value)} />
  },
}))

const options = [{ value: 'custom', label: 'Custom', color: null, icon: null }]
const labels = { addTitle: 'Add adjustment', editTitle: 'Edit adjustment', submitCreate: 'Add adjustment', submitUpdate: 'Save changes' }
const props = { open: true, onOpenChange: jest.fn(), kind: 'quote' as const, currencyCode: 'USD', kindOptions: options, loadKindOptions: jest.fn(async () => options), labels, onSubmit: jest.fn() }

beforeEach(() => { mockApiCall.mockReset(); mockLocale = 'en'; mockFormSubmit = null; mockFormProps = null; props.onSubmit.mockClear(); props.onOpenChange.mockClear() })

describe('AdjustmentDialog preparation and draft lifetime', () => {
  it.each([
    { locale: 'pl', net: '1,23', gross: '1,51' },
    { locale: 'en', net: '1.23', gross: '1.51' },
  ])('uses the shared locale input grammar under $locale', async ({ locale, net, gross }) => {
    mockLocale = locale
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    render(<AdjustmentDialog {...props} />)
    await screen.findByRole('textbox', { name: 'Adjustment label' })
    if (!mockFormSubmit) throw new Error('[internal] adjustment form missing')
    await act(async () => mockFormSubmit?.({ label: 'QA amount', kind: 'surcharge', mode: 'amount', amountNet: net, amountGross: gross }))
    expect(props.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ amountNet: 1.23, amountGross: 1.51 }))
  })

  it('keeps full decimal precision of a locale-typed amount', async () => {
    mockLocale = 'pl'
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    render(<AdjustmentDialog {...props} />)
    await screen.findByRole('textbox', { name: 'Adjustment label' })
    if (!mockFormSubmit) throw new Error('[internal] adjustment form missing')
    await act(async () => mockFormSubmit?.({ label: 'QA precise', kind: 'surcharge', mode: 'amount', amountNet: '1,234567891', amountGross: '' }))
    expect(props.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ amountNetExact: '1.234567891', amountGrossExact: null }))
  })

  it('refuses malformed numeric text rather than silently absorbing it', async () => {
    mockLocale = 'pl'
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    render(<AdjustmentDialog {...props} />)
    await screen.findByRole('textbox', { name: 'Adjustment label' })
    if (!mockFormSubmit) throw new Error('[internal] adjustment form missing')
    await expect(mockFormSubmit({ label: 'QA invalid', kind: 'surcharge', mode: 'amount', amountNet: '1 2', amountGross: '' })).rejects.toThrow()
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('keeps fields unavailable until asynchronous metadata preparation completes', async () => {
    let resolveMetadata: (value: unknown) => void = () => undefined
    mockApiCall.mockImplementation(() => new Promise((resolve) => { resolveMetadata = resolve }))
    render(<AdjustmentDialog {...props} />)
    expect(screen.queryByRole('textbox', { name: 'Adjustment label' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Loading adjustments')
    await act(async () => resolveMetadata({ ok: true, result: { items: [] } }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Adjustment label' })).toBeVisible())
  })

  it('preserves an open draft when kind options and loader identities refresh', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    const { rerender } = render(<AdjustmentDialog {...props} />)
    const input = await screen.findByRole('textbox', { name: 'Adjustment label' })
    fireEvent.change(input, { target: { value: 'Unsaved shipping label' } })
    rerender(<AdjustmentDialog {...props} kindOptions={[...options]} loadKindOptions={async () => [...options]} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('textbox', { name: 'Adjustment label' })).toHaveValue('Unsaved shipping label')
    rerender(<AdjustmentDialog {...props} open={false} />)
    rerender(<AdjustmentDialog {...props} />)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Adjustment label' })).toHaveValue(''))
  })

  it('binds CrudForm to canonical record-lock context and runs onSubmitSuccess before closing', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    const onSubmitSuccess = jest.fn().mockResolvedValue(undefined)
    const onOpenChange = jest.fn()
    render(<AdjustmentDialog {...props} kind="order" documentId="order-14013" onOpenChange={onOpenChange} onSubmitSuccess={onSubmitSuccess} />)
    await screen.findByRole('textbox', { name: 'Adjustment label' })

    expect(mockFormProps?.formId).toBe('record-lock:sales.order:order-14013')
    expect(mockFormProps?.resourceKind).toBe('sales.order')
    expect(mockFormProps?.resourceId).toBe('order-14013')

    await act(async () => {
      await mockFormSubmit?.({ label: 'Fee', kind: 'custom', mode: 'amount', amountNet: '10', amountGross: '12.3' })
    })
    expect(onSubmitSuccess).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()

    await act(async () => {
      await mockFormProps?.onSubmitSuccess?.()
    })
    expect(onSubmitSuccess).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
