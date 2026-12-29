/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { ConfirmStep, type ConfirmStepProps } from '../components/ConfirmStep'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string | number>) => {
    let text = fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v))
      }
    }
    return text
  },
}))

const baseProps: ConfirmStepProps = {
  hasOrderId: true,
  rates: [{ serviceCode: 'standard', serviceName: 'Standard', amount: 12.5, currencyCode: 'USD' }],
  ratesError: null,
  selectedRate: { serviceCode: 'standard', serviceName: 'Standard', amount: 12.5, currencyCode: 'USD' },
  selectedProvider: 'mock_carrier',
  origin: { countryCode: 'US', postalCode: '10001', city: 'New York', line1: '123 Sender St' },
  destination: { countryCode: 'US', postalCode: '90210', city: 'Beverly Hills', line1: '456 Receiver Ave' },
  packages: [{ weightKg: 1, lengthCm: 20, widthCm: 15, heightCm: 10 }],
  labelFormat: 'pdf',
  senderContact: { phone: '', email: '' },
  receiverContact: { phone: '', email: '' },
  targetPoint: '',
  c2cSendingMethod: '',
  historyStatus: 'loaded',
  existingShipmentCount: 0,
  historyError: null,
  repeatAcknowledged: false,
  historyChangedNotice: false,
  isSubmitting: false,
  onRateSelect: jest.fn(),
  onRepeatAcknowledgedChange: jest.fn(),
  onRetryHistory: jest.fn(),
  onBack: jest.fn(),
  onSubmit: jest.fn(),
}

describe('ConfirmStep repeat-shipment warning', () => {
  beforeEach(() => jest.clearAllMocks())

  it('allows submit without warning when existingShipmentCount is 0', () => {
    render(<ConfirmStep {...baseProps} />)

    expect(screen.queryByTestId('repeat-shipment-warning')).toBeNull()
    const submit = screen.getByRole('button', { name: 'Create shipment' })
    expect((submit as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables submit while shipment history is loading', () => {
    render(<ConfirmStep {...baseProps} historyStatus="loading" existingShipmentCount={null} />)

    expect(screen.getByText('Loading carrier shipments…')).toBeTruthy()
    const submit = screen.getByRole('button', { name: 'Create shipment' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows retryable error and disables submit when history load fails', () => {
    const onRetryHistory = jest.fn()
    render(
      <ConfirmStep
        {...baseProps}
        historyStatus="error"
        existingShipmentCount={null}
        historyError="Could not load carrier shipments."
        onRetryHistory={onRetryHistory}
      />,
    )

    expect(screen.getByTestId('repeat-shipment-error')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create shipment' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryHistory).toHaveBeenCalledTimes(1)
  })

  it('requires explicit acknowledgement when existing shipments exist', () => {
    const onRepeatAcknowledgedChange = jest.fn()
    const { rerender } = render(
      <ConfirmStep
        {...baseProps}
        existingShipmentCount={2}
        repeatAcknowledged={false}
        onRepeatAcknowledgedChange={onRepeatAcknowledgedChange}
      />,
    )

    expect(screen.getByTestId('repeat-shipment-warning')).toBeTruthy()
    expect(screen.getByText(/Existing carrier shipments for this order: 2/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create shipment' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox'))
    expect(onRepeatAcknowledgedChange).toHaveBeenCalledWith(true)

    rerender(
      <ConfirmStep
        {...baseProps}
        existingShipmentCount={2}
        repeatAcknowledged={true}
        historyChangedNotice={false}
        onRepeatAcknowledgedChange={onRepeatAcknowledgedChange}
      />,
    )
    expect((screen.getByRole('button', { name: 'Create shipment' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('displays changed-count notice when count changed during pre-submit recheck', () => {
    render(
      <ConfirmStep
        {...baseProps}
        existingShipmentCount={3}
        repeatAcknowledged={false}
        historyChangedNotice={true}
      />,
    )

    expect(screen.getByTestId('repeat-shipment-count-changed')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create shipment' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
