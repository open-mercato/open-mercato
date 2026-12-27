/**
 * @jest-environment jsdom
 *
 * Regression tests for issue #10677: custom-line Unit input placeholder,
 * organization unit dictionary datalist suggestions, and readable UOM error
 * hints when the server rejects an unknown unit with `uom.unit_not_found`.
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  CrudCustomField,
  CrudCustomFieldRenderProps,
  CrudField,
} from '@open-mercato/ui/backend/CrudForm'
import plSalesMessages from '../../../i18n/pl.json'

type FormValues = Record<string, unknown>
type SubmitHandler = (values: FormValues) => Promise<void>

const mockApiCall = jest.fn()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()

let capturedSubmit: SubmitHandler | null = null

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (
    _headers: unknown,
    operation: () => Promise<unknown>,
  ) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  updateCrud: (...args: unknown[]) => mockUpdateCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string) => new Error(message),
  normalizeCrudServerError: (err: unknown) => {
    const error = err as { message?: string; error?: string }
    return { message: error.error ?? error.message ?? '' }
  },
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: () => ({}),
}))

jest.mock('../optimisticLock', () => ({
  ...jest.requireActual('../optimisticLock'),
  handleSectionMutationError: () => false,
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
}))

type ChildrenProps = { children?: React.ReactNode }

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogContent: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogHeader: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogTitle: ({ children }: ChildrenProps) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: ChildrenProps) => <div role="status">{children}</div>,
  AlertDescription: ({ children }: ChildrenProps) => <div>{children}</div>,
  AlertTitle: ({ children }: ChildrenProps) => <strong>{children}</strong>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/select', () => {
  type TriggerProps = ChildrenProps & React.ButtonHTMLAttributes<HTMLButtonElement>
  return {
    __esModule: true,
    Select: ({ children }: ChildrenProps) => <div>{children}</div>,
    SelectTrigger: ({ children, ...props }: TriggerProps) => (
      <button
        type="button"
        role="combobox"
        aria-controls="select-content"
        aria-expanded={false}
        {...props}
      >
        {children}
      </button>
    ),
    SelectValue: ({ placeholder }: { placeholder?: React.ReactNode }) => (
      <span>{placeholder ?? ''}</span>
    ),
    SelectContent: ({ children }: ChildrenProps) => <div>{children}</div>,
    SelectItem: ({ children }: ChildrenProps) => <div>{children}</div>,
  }
})

jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactLib = require('react') as typeof import('react')
  type HarnessProps = {
    fields?: CrudField[]
    initialValues?: FormValues
    onSubmit: SubmitHandler
  }
  const isCustomField = (field: CrudField): field is CrudCustomField =>
    field.type === 'custom' && typeof field.component === 'function'

  const CrudFormHarness = ({ fields = [], initialValues = {}, onSubmit }: HarnessProps) => {
    const [values, setValues] = ReactLib.useState<FormValues>(initialValues)
    ReactLib.useEffect(() => {
      setValues(initialValues)
    }, [initialValues])

    ReactLib.useEffect(() => {
      capturedSubmit = onSubmit
    }, [onSubmit])

    const setFormValue = ReactLib.useCallback((id: string, next: unknown) => {
      setValues((current) => ({ ...current, [id]: next }))
    }, [])

    return (
      <form>
        {fields.filter(isCustomField).map((field) => {
          const renderProps: CrudCustomFieldRenderProps = {
            id: field.id,
            value: values[field.id],
            values,
            setValue: (next: unknown) => setFormValue(field.id, next),
            setFormValue,
          }
          return (
            <div key={field.id} data-testid={`field-${field.id}`}>
              {field.component(renderProps)}
            </div>
          )
        })}
      </form>
    )
  }

  return { __esModule: true, CrudForm: CrudFormHarness }
})

const translate = (key: string, fallback?: unknown, params?: Record<string, unknown>) => {
  const dict = plSalesMessages as Record<string, string>
  const base = dict[key] ?? (typeof fallback === 'string' ? fallback : key)
  if (!params) return base
  return Object.entries(params).reduce(
    (acc, [name, value]) => acc.split(`{{${name}}}`).join(String(value)),
    base,
  )
}

const organizationScope = { organizationId: 'org-1', tenantId: 'tenant-1' }

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  useLocale: () => 'pl-PL',
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => organizationScope,
}))

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return {
    __esModule: true,
    Check: IconStub,
    DollarSign: IconStub,
    Loader2: IconStub,
    Search: IconStub,
    Settings: IconStub,
    X: IconStub,
  }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: () => null,
  renderDictionaryIcon: () => null,
  renderDictionaryColor: () => null,
}))

import { LineItemDialog } from '../LineItemDialog'

const renderDialog = () =>
  render(
    <LineItemDialog
      open
      kind="quote"
      documentId="quote-1"
      currencyCode="USD"
      organizationId="org-1"
      tenantId="tenant-1"
      onOpenChange={() => {}}
      onSaved={async () => {}}
    />,
  )

const customLineValues = (quantityUnit: string): FormValues => ({
  lineMode: 'custom',
  name: 'Test service',
  quantity: '1',
  quantityUnit,
  priceMode: 'gross',
  unitPrice: '100',
  taxRate: 0,
  currencyCode: 'USD',
})

describe('LineItemDialog custom-line unit placeholder and hints (#10677)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedSubmit = null
    mockCreateCrud.mockResolvedValue({ ok: true, result: { id: 'line-1' } })
    mockUpdateCrud.mockResolvedValue({ ok: true, result: { id: 'line-1' } })
  })

  it('loads org unit dictionary options for custom lines, shows canonical placeholder, and hints accepted units on uom.unit_not_found', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/dictionaries') {
        return {
          ok: true,
          result: {
            items: [
              { id: 'dict-other-org', key: 'measurement_units', organizationId: 'org-2', isActive: true, createdAt: '2026-01-01T00:00:00Z' },
              { id: 'dict-units-1', key: 'measurement_units', organizationId: 'org-1', isActive: true, createdAt: '2026-01-02T00:00:00Z' },
            ],
          },
        }
      }
      if (url === '/api/dictionaries/dict-units-1/entries') {
        return {
          ok: true,
          result: {
            items: [
              { value: 'box', label: 'Box' },
              { value: 'pc', label: 'Piece' },
              { value: 'kg', label: 'Kilogram' },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: plSalesMessages['sales.documents.items.lineMode.custom'] }))

    const unitField = screen.getByTestId('field-quantityUnit')
    const unitInput = unitField.querySelector('input')
    expect(unitInput).not.toBeNull()
    expect(unitInput).toHaveAttribute('placeholder', 'np. pc')

    await waitFor(() => {
      const datalistId = unitInput?.getAttribute('list')
      expect(datalistId).toBeTruthy()
      const datalist = datalistId ? document.getElementById(datalistId) : null
      expect(datalist).not.toBeNull()
      const optionValues = Array.from(datalist?.querySelectorAll('option') ?? []).map((el) => el.getAttribute('value'))
      expect(optionValues).toEqual(['box', 'pc', 'kg'])
    })

    mockCreateCrud.mockRejectedValueOnce(
      Object.assign(new Error('uom.unit_not_found'), {
        error: 'uom.unit_not_found',
        status: 400,
      }),
    )

    await act(async () => {
      await expect(capturedSubmit?.(customLineValues('szt.'))).rejects.toThrow(
        'Podany kod jednostki nie został znaleziony. Akceptowane jednostki to m.in.: pc, kg, box.',
      )
    })
  })

  it('uses the first organization unit code in the placeholder when pc is not configured', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/dictionaries') {
        return {
          ok: true,
          result: {
            items: [
              { id: 'dict-custom', key: 'units', organizationId: 'org-1', isActive: true },
            ],
          },
        }
      }
      if (url === '/api/dictionaries/dict-custom/entries') {
        return {
          ok: true,
          result: {
            items: [
              { value: 'crate', label: 'Crate' },
              { value: 'tray', label: 'Tray' },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    renderDialog()
    fireEvent.click(screen.getByRole('button', { name: plSalesMessages['sales.documents.items.lineMode.custom'] }))

    const unitField = screen.getByTestId('field-quantityUnit')
    await waitFor(() => {
      const unitInput = unitField.querySelector('input')
      expect(unitInput).toHaveAttribute('placeholder', 'np. crate')
    })
  })

  it('falls back gracefully to canonical placeholder and helpful unit error when dictionary lookup fails', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/dictionaries') {
        throw new Error('Forbidden')
      }
      return { ok: true, result: { items: [] } }
    })

    renderDialog()
    fireEvent.click(screen.getByRole('button', { name: plSalesMessages['sales.documents.items.lineMode.custom'] }))

    const unitField = screen.getByTestId('field-quantityUnit')
    const unitInput = unitField.querySelector('input')
    expect(unitInput).toHaveAttribute('placeholder', 'np. pc')
    expect(unitInput?.getAttribute('list')).toBeNull()

    mockCreateCrud.mockRejectedValueOnce(
      Object.assign(new Error('uom.unit_not_found'), {
        error: 'uom.unit_not_found',
        status: 400,
      }),
    )

    await act(async () => {
      await expect(capturedSubmit?.(customLineValues('1'))).rejects.toThrow(
        plSalesMessages['sales.documents.items.errors.uom.unitNotFound'],
      )
    })
  })
})
