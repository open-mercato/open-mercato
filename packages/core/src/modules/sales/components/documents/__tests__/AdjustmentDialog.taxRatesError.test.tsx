/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AdjustmentDialog } from '../AdjustmentDialog'

const mockApiCall = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en',
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div role="status">{label}</div>,
}))
jest.mock('@open-mercato/ui/primitives/select', () => {
  const SelectContext = React.createContext<{
    disabled?: boolean
    value?: string
    onValueChange?: (value: string) => void
  }>({})
  return {
    Select: ({
      children,
      disabled,
      value,
      onValueChange,
    }: {
      children: React.ReactNode
      disabled?: boolean
      value?: string
      onValueChange?: (value: string) => void
    }) => (
      <SelectContext.Provider value={{ disabled, value, onValueChange }}>
        <div data-testid="tax-rate-select" data-disabled={disabled ? 'true' : 'false'}>
          {children}
        </div>
      </SelectContext.Provider>
    ),
    SelectTrigger: React.forwardRef<
      HTMLButtonElement,
      { children: React.ReactNode; 'aria-labelledby'?: string }
    >(function MockSelectTrigger({ children, 'aria-labelledby': ariaLabelledBy }, ref) {
      const ctx = React.useContext(SelectContext)
      return (
        <button
          ref={ref}
          type="button"
          role="combobox"
          aria-expanded="false"
          aria-labelledby={ariaLabelledBy}
          disabled={ctx.disabled}
        >
          {children}
        </button>
      )
    }),
    SelectValue: ({
      children,
      placeholder,
    }: {
      children?: React.ReactNode
      placeholder?: string
    }) => <span>{children ?? placeholder}</span>,
    SelectContent: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="tax-rate-options">{children}</div>
    ),
    SelectItem: ({
      children,
      value,
    }: {
      children: React.ReactNode
      value: string
    }) => <div data-value={value}>{children}</div>,
  }
})
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    fields,
    initialValues,
  }: {
    fields: Array<{
      id: string
      component?: (props: {
        labelId?: string
        value: unknown
        setValue: (value: unknown) => void
        setFormValue?: (key: string, value: unknown) => void
        values: Record<string, unknown>
      }) => React.ReactNode
    }>
    initialValues: Record<string, unknown>
  }) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(initialValues)
    const setFormValue = React.useCallback((key: string, value: unknown) => {
      setValues((prev) => ({ ...prev, [key]: value }))
    }, [])
    const taxRateField = fields.find((field) => field.id === 'taxRateId')
    return (
      <div>
        <input
          aria-label="Adjustment label"
          value={String(values.label ?? '')}
          onChange={(event) => setFormValue('label', event.target.value)}
        />
        <span id="tax-rate-label">Tax class</span>
        {taxRateField?.component?.({
          labelId: 'tax-rate-label',
          value: values.taxRateId,
          setValue: (next) => setFormValue('taxRateId', next),
          setFormValue,
          values,
        })}
      </div>
    )
  },
}))

const options = [{ value: 'custom', label: 'Custom', color: null, icon: null }]
const labels = {
  addTitle: 'Add adjustment',
  editTitle: 'Edit adjustment',
  submitCreate: 'Add adjustment',
  submitUpdate: 'Save changes',
}
const baseProps = {
  open: true,
  onOpenChange: jest.fn(),
  kind: 'order' as const,
  currencyCode: 'USD',
  kindOptions: options,
  loadKindOptions: jest.fn(async () => options),
  labels,
  onSubmit: jest.fn(),
}

let mockTaxRatesHandler: (url: string) => Promise<unknown> | unknown = async () => ({
  ok: true,
  result: { items: [], pageSize: 100, totalPages: 0 },
})

beforeEach(() => {
  mockApiCall.mockReset()
  mockReportTelemetryError.mockReset()
  baseProps.onSubmit.mockClear()
  baseProps.onOpenChange.mockClear()
  mockTaxRatesHandler = async () => ({
    ok: true,
    result: { items: [], pageSize: 100, totalPages: 0 },
  })
  mockApiCall.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.startsWith('/api/sales/tax-rates')) {
      return mockTaxRatesHandler(url)
    }
    return { ok: true, result: { items: [] } }
  })
})

describe('AdjustmentDialog tax-rate fetch error and retry handling', () => {
  it('shows a retryable alert on page-1 failure instead of "No tax classes available" and recovers while preserving draft', async () => {
    let shouldFail = true
    mockTaxRatesHandler = async () => {
      if (shouldFail) {
        shouldFail = false
        return { ok: false, status: 500, result: { items: [] } }
      }
      return {
        ok: true,
        result: {
          items: [{ id: 'tax-23', name: '23% VAT', code: 'vat-23', rate: 23, isDefault: true }],
          pageSize: 100,
          totalPages: 1,
        },
      }
    }

    render(<AdjustmentDialog {...baseProps} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load tax classes.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(screen.queryByText('No tax classes available')).toBeNull()
    expect(screen.getByRole('combobox')).toBeDisabled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'sales', code: 'sales.tax_rates_fetch_failed' },
    )

    const labelInput = screen.getByRole('textbox', { name: 'Adjustment label' })
    fireEvent.change(labelInput, { target: { value: 'Unsaved fee' } })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })

    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(screen.getByRole('combobox')).toBeEnabled()
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('23% VAT')
    expect(screen.getByRole('textbox', { name: 'Adjustment label' })).toHaveValue('Unsaved fee')
  })

  it('preserves page-1 tax classes when page 2 fails, shows retry, and loads all pages on retry', async () => {
    let attempt = 0
    mockTaxRatesHandler = async (url: string) => {
      const page = Number(/page=(\d+)/.exec(url)?.[1] ?? '1')
      if (page === 1) attempt += 1
      if (attempt === 1) {
        if (page === 1) {
          return {
            ok: true,
            result: {
              items: [{ id: 'tax-p1', name: 'Standard 23%', code: 'vat-23', rate: 23, isDefault: true }],
              pageSize: 100,
              totalPages: 2,
            },
          }
        }
        return { ok: false, status: 500, result: { items: [] } }
      }
      if (attempt === 2) {
        return { ok: false, status: 503, result: { items: [] } }
      }
      if (page === 1) {
        return {
          ok: true,
          result: {
            items: [{ id: 'tax-p1', name: 'Standard 23%', code: 'vat-23', rate: 23, isDefault: true }],
            pageSize: 100,
            totalPages: 2,
          },
        }
      }
      return {
        ok: true,
        result: {
          items: [{ id: 'tax-p2', name: 'Reduced 8%', code: 'vat-8', rate: 8, isDefault: false }],
          pageSize: 100,
          totalPages: 2,
        },
      }
    }

    render(<AdjustmentDialog {...baseProps} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load tax classes.')
    expect(screen.getByRole('combobox')).toBeEnabled()
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Standard 23%')
    expect(screen.queryByText('No tax classes available')).toBeNull()

    // Even if the next retry fails on page 1, keep the already-loaded page-1 options
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load tax classes.')
    })
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Standard 23%')

    // Successful retry loads both pages and clears the error
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })

    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Standard 23%')
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Reduced 8%')
  })

  it('shows no alert on a healthy multi-page load', async () => {
    mockTaxRatesHandler = async (url: string) => {
      const page = Number(/page=(\d+)/.exec(url)?.[1] ?? '1')
      if (page === 1) {
        return {
          ok: true,
          result: {
            items: [{ id: 'tax-1', name: 'Standard 23%', code: 'vat-23', rate: 23, isDefault: true }],
            pageSize: 100,
            totalPages: 2,
          },
        }
      }
      return {
        ok: true,
        result: {
          items: [{ id: 'tax-2', name: 'Zero 0%', code: 'vat-0', rate: 0, isDefault: false }],
          pageSize: 100,
          totalPages: 2,
        },
      }
    }

    render(<AdjustmentDialog {...baseProps} />)

    await waitFor(() => {
      expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Zero 0%')
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('keeps the empty-state message when the organization genuinely has no tax classes', async () => {
    mockTaxRatesHandler = async () => ({
      ok: true,
      result: { items: [], pageSize: 100, totalPages: 0 },
    })

    render(<AdjustmentDialog {...baseProps} />)

    await screen.findByText('No tax classes available')
    expect(screen.getByRole('combobox')).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('surfaces a retryable error when pagination truncates at maxPages', async () => {
    mockTaxRatesHandler = async (url: string) => {
      const match = /page=(\d+)/.exec(url)
      const page = match ? Number(match[1]) : 1
      return {
        ok: true,
        result: {
          items: Array.from({ length: 100 }, (_, idx) => ({
            id: `tax-${page}-${idx}`,
            name: `Tax ${page}-${idx}`,
            code: `t-${page}-${idx}`,
            rate: 10,
            isDefault: page === 1 && idx === 0,
          })),
          pageSize: 100,
          totalPages: 50,
          totalIsCapped: true,
        },
      }
    }

    render(<AdjustmentDialog {...baseProps} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load tax classes.')
    expect(screen.getByRole('combobox')).toBeEnabled()
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Tax 1-0')
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'sales', code: 'sales.tax_rates_fetch_failed' },
    )
  })

  it('disables the retry button while a retry request is in flight and handles rejected promises', async () => {
    let attempt = 0
    let resolveRetry: ((value: unknown) => void) | null = null
    mockTaxRatesHandler = () => {
      attempt += 1
      if (attempt === 1) {
        return Promise.reject(new Error('Network offline'))
      }
      return new Promise((resolve) => {
        resolveRetry = resolve
      })
    }

    render(<AdjustmentDialog {...baseProps} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load tax classes.')
    expect(screen.getByRole('combobox', { name: 'Tax class' })).toBeDisabled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'sales', code: 'sales.tax_rates_fetch_failed' },
    )

    const retryButton = screen.getByRole('button', { name: 'Try again' })
    fireEvent.click(retryButton)
    expect(retryButton).toBeDisabled()

    await act(async () => {
      resolveRetry?.({
        ok: true,
        result: {
          items: [{ id: 'tax-net', name: 'Standard 20%', code: 'vat-20', rate: 20, isDefault: true }],
          pageSize: 100,
          totalPages: 1,
        },
      })
    })

    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(screen.getByRole('combobox', { name: 'Tax class' })).toBeEnabled()
    expect(screen.getByTestId('tax-rate-options')).toHaveTextContent('Standard 20%')
  })

  it('stops paginating and skips error reporting when the dialog closes mid-fetch', async () => {
    let resolvePage1: ((value: unknown) => void) | null = null
    const requestedPages: number[] = []
    mockTaxRatesHandler = (url: string) => {
      const page = Number(/page=(\d+)/.exec(url)?.[1] ?? '1')
      requestedPages.push(page)
      if (page === 1) {
        return new Promise((resolve) => {
          resolvePage1 = resolve
        })
      }
      return Promise.resolve({ ok: false, status: 500, result: { items: [] } })
    }

    const { rerender } = render(<AdjustmentDialog {...baseProps} />)
    await waitFor(() => {
      expect(requestedPages).toEqual([1])
    })

    rerender(<AdjustmentDialog {...baseProps} open={false} />)
    await act(async () => {
      resolvePage1?.({
        ok: true,
        result: {
          items: [{ id: 'tax-p1', name: 'Standard 23%', code: 'vat-23', rate: 23, isDefault: true }],
          pageSize: 100,
          totalPages: 2,
        },
      })
    })

    expect(requestedPages).toEqual([1])
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })
})
