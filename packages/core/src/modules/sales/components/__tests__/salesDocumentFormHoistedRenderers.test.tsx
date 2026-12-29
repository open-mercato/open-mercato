/**
 * @jest-environment jsdom
 *
 * Regression coverage for #3173: the sales document form's custom field/group
 * renderers must be hoisted to module scope (stable component identity, hooks in
 * real React component boundaries) rather than defined inside SalesDocumentForm.
 *
 * - The "structural" block fails while the renderers are nested and passes once
 *   they are hoisted (the bug reproduction).
 * - The "behavior" block exercises document-number, billing-address and
 *   customer-selection rendering to prove the refactor preserves behavior.
 */
import * as React from 'react'
import * as fs from 'fs'
import * as path from 'path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { createErrorRevealAttempt, useRevealError } from '@open-mercato/ui/backend/utils/useRevealError'

jest.setTimeout(20000)

const mockApiCall = jest.fn()
let mockScopeVersion = 0

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['sales.documents.number.edit'] }, isReady: true }),
}))

// #5126: the sentinel the mocked CrudForm feeds into the `lines` custom field so the
// duplicate-error regression is observable through the DOM.
const LINES_FIELD_ERROR = 'LINES_FIELD_ERROR_SENTINEL'
let mockInitialLinesError: string | undefined = LINES_FIELD_ERROR

// #5126: the `lines` field declaration as the form handed it to CrudForm, so the tests can
// assert the error-ownership contract on the real object instead of scanning source text.
const mockCapturedLinesField: { current: any } = { current: null }

jest.mock('../useSalesChannelsEnabled', () => ({
  SALES_CHANNELS_TOGGLE_ID: 'sales_channels_enabled',
  useSalesChannelsEnabled: () => ({ enabled: true, isLoading: false }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: any[]) => mockApiCall(...args),
  apiCallOrThrow: jest.fn().mockResolvedValue({ items: [] }),
  readApiResultOrThrow: jest.fn().mockResolvedValue({ items: [] }),
}))

// Render the captured field/group renderers so their behavior is exercised.
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ fields, groups, initialValues, onSubmit }: any) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(initialValues ?? {})
    const [linesError, setLinesError] = React.useState(mockInitialLinesError)
    const [rejection, setRejection] = React.useState<object | null>(null)
    const summaryRef = React.useRef<HTMLDivElement>(null)
    useRevealError(summaryRef, rejection)
    const submit = async (event: React.FormEvent) => {
      event.preventDefault()
      setLinesError(undefined)
      setRejection(null)
      try {
        await onSubmit(values)
      } catch (error) {
        if (!(error instanceof Error)) throw error
        const { fieldErrors } = error as CrudFormError
        setLinesError(fieldErrors?.lines)
        setRejection(createErrorRevealAttempt(error))
      }
    }
    const updateValue = (id: string, value: unknown) => {
      setValues((current) => ({ ...current, [id]: value }))
    }
    const kindField = (fields ?? []).find((f: { id: string }) => f.id === 'documentKind')
    const docField = (fields ?? []).find((f: any) => f.id === 'documentNumber')
    const billingField = (fields ?? []).find((f: any) => f.id === 'billingAddressSection')
    const linesField = (fields ?? []).find((f: any) => f.id === 'lines')
    mockCapturedLinesField.current = linesField ?? null
    const customerGroup = (groups ?? []).find((g: any) => g.id === 'customer')
    const fieldProps = {
      value: '',
      setValue: () => {},
      setFormValue: updateValue,
      values,
    }
    return (
      <form aria-label="Sales document" onSubmit={submit}>
        {kindField?.component({
          ...fieldProps,
          id: 'documentKind',
          value: values.documentKind,
          setValue: (value: unknown) => updateValue('documentKind', value),
        })}
        <div data-testid="doc-number">
          {docField?.component({
            ...fieldProps,
            id: 'documentNumber',
            value: values.documentNumber,
            setValue: (value: unknown) => updateValue('documentNumber', value),
          })}
        </div>
        <input
          aria-label="Shipping delivery instructions"
          value={String((values.shippingAddressCustomValues as Record<string, unknown> | undefined)?.memo ?? '')}
          onChange={(event) => updateValue('shippingAddressCustomValues', { memo: event.target.value })}
        />
        <div data-testid="billing">
          {billingField ? billingField.component({ ...fieldProps, id: 'billingAddressSection' }) : null}
        </div>
        {/* Mirrors the real CrudForm field wrapper (CrudForm.tsx): it renders the custom
            component, then its own error node for the same field error — unless the field
            opted out with `rendersOwnError`, in which case the component owns the node. */}
        <div data-testid="lines" data-crud-field-id="lines">
          {linesField
            ? linesField.component({ ...fieldProps, id: 'lines', value: [], error: linesError })
            : null}
          {linesError && !(linesField?.type === 'custom' && linesField.rendersOwnError) ? (
            <div className="text-xs text-status-error-text">{linesError}</div>
          ) : null}
        </div>
        <div data-testid="customer">
          {customerGroup?.component
            ? customerGroup.component({ values: initialValues ?? {}, setValue: () => {}, errors: {} })
            : null}
        </div>
        <button type="submit">Create</button>
        {rejection && <div ref={summaryRef} data-crud-form-error tabIndex={-1}>Save rejected</div>}
      </form>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn().mockResolvedValue({ ok: true }),
  updateCrud: jest.fn().mockResolvedValue({ ok: true }),
  deleteCrud: jest.fn().mockResolvedValue({ ok: true }),
  buildCrudExportUrl: () => '/export.csv',
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: () => <div data-testid="lookup-select" />,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: any) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/email-input', () => ({
  EmailInput: (props: any) => <input type="email" {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children }: any) => <div>{children}</div>,
  SelectContent: ({ children }: any) => <div>{children}</div>,
  SelectItem: ({ children }: any) => <div>{children}</div>,
  SelectTrigger: ({ children }: any) => <div>{children}</div>,
  SelectValue: ({ placeholder }: any) => <span>{placeholder}</span>,
}))

jest.mock('@open-mercato/ui/primitives/switch-field', () => ({
  SwitchField: ({ label }: any) => <label>{label}</label>,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h3>{children}</h3>,
  DialogTrigger: ({ children }: any) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ emptyState }: any) => <div data-testid="data-table">{emptyState ?? null}</div>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: () => <div data-testid="row-actions" />,
}))

jest.mock('@open-mercato/ui/primitives/empty-state', () => ({
  EmptyState: ({ title }: any) => <div data-testid="empty-state">{title}</div>,
}))

jest.mock('../documents/LineItemDialog', () => ({
  LineItemDialog: () => <div data-testid="line-item-dialog" />,
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: jest.fn().mockReturnValue({}),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
  createCrudFormError: jest.requireActual('@open-mercato/ui/backend/utils/serverErrors').createCrudFormError,
  normalizeCrudServerError: (err: any) => ({ message: err?.message ?? 'error' }),
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryEntrySelect: () => <select />,
}))

jest.mock('@open-mercato/core/modules/customers/components/detail/hooks/useCurrencyDictionary', () => ({
  useCurrencyDictionary: () => ({ data: { entries: [] }, refetch: jest.fn() }),
}))

jest.mock('@open-mercato/core/modules/customers/backend/hooks/useEmailDuplicateCheck', () => ({
  useEmailDuplicateCheck: () => ({ checking: false, duplicate: false, check: jest.fn() }),
}))

jest.mock('@open-mercato/core/modules/customers/components/formConfig', () => ({
  createPersonFormFields: () => [],
  createPersonFormGroups: () => [],
  createPersonFormSchema: () => ({}),
  createCompanyFormFields: () => [],
  createCompanyFormGroups: () => [],
  createCompanyFormSchema: () => ({}),
  buildPersonPayload: jest.fn(),
  buildCompanyPayload: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customers/components/AddressEditor', () => ({
  AddressEditor: () => <div data-testid="address-editor" />,
}))

jest.mock('@open-mercato/core/modules/customers/utils/addressFormat', () => ({
  formatAddressString: () => '',
}))

// `useLocale` belongs in this partial mock even though nothing here asserts a formatted
// string: the `lines` custom field renders the real `SalesOrderDraftLines`, which reads the
// application locale to format money (#5105), and a partial mock returns `undefined` for
// every hook it omits — so the component throws on render rather than failing an assertion.
// The pin is a non-en locale so a future money assertion in this suite cannot be satisfied
// by a component that ignores the locale on an en-default runner.
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate, useLocale: () => 'pl-PL' }
})

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
  useOrganizationScopeDetail: () => ({ organizationId: 'org', tenantId: 'tenant' }),
}))

jest.mock('@open-mercato/shared/lib/custom-fields/normalize', () => ({
  normalizeCustomFieldResponse: (input: any) => input,
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: { sales_quote: 'sales:sales_quote', sales_order: 'sales:sales_order' },
    customers: { customer_entity: 'customers:customer_entity', customer_company_profile: 'customers:company' },
  },
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: any) => <a {...props}>{children}</a>,
}))

jest.mock('lucide-react', () => ({
  Building2: () => <span />,
  Mail: () => <span />,
  Plus: () => <span />,
  Store: () => <span />,
  UserRound: () => <span />,
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SalesDocumentForm } = require('../documents/SalesDocumentForm')

describe('SalesDocumentForm hoisted renderers — structural (#3173)', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'documents', 'SalesDocumentForm.tsx'),
    'utf8',
  )

  it('declares DocumentNumberField at module scope, not nested in the form', () => {
    expect(source).toMatch(/^function DocumentNumberField\b/m)
    expect(source).not.toMatch(/\n[ \t]+function DocumentNumberField\b/)
  })

  it('declares BillingAddressSectionField at module scope, not as an inline renderer', () => {
    expect(source).toMatch(/^function BillingAddressSectionField\b/m)
    expect(source).not.toMatch(/component:\s*function BillingAddressSectionField\b/)
  })

  it('declares CustomerGroupComponent at module scope, not as an inline renderer', () => {
    expect(source).toMatch(/^function CustomerGroupComponent\b/m)
    expect(source).not.toMatch(/component:\s*function CustomerGroupComponent\b/)
  })

  it('passes the hoisted renderers to CrudForm as stable element references', () => {
    expect(source).toMatch(/<DocumentNumberField\b/)
    expect(source).toMatch(/<BillingAddressSectionField\b/)
    expect(source).toMatch(/<CustomerGroupComponent\b/)
  })
})

describe('SalesDocumentForm hoisted renderers — behavior (#3173)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/catalog/price-kinds')) {
        return Promise.resolve({
          ok: true,
          result: {
            items: [{ id: 'pk-1', code: 'regular', title: 'Regular', currency_code: 'EUR', is_promotion: false, is_active: true }],
          },
        })
      }
      return Promise.resolve({ ok: true, result: { items: [], number: 'ORD-001' } })
    })
  })

  it('renders the document-number field and auto-requests a number on mount', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/sales/document-numbers',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })

  it('generates a fresh number for each document type selected', async () => {
    let orderSequence = 0
    mockApiCall.mockImplementation((url: string, request?: RequestInit) => {
      if (url !== '/api/sales/document-numbers') return Promise.resolve({ ok: true, result: { items: [] } })
      const kind = JSON.parse(String(request?.body)).kind
      const number = kind === 'order' ? `ORD-${++orderSequence}` : 'QUOTE-1'
      return Promise.resolve({ ok: true, result: { number } })
    })
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)
    const input = within(screen.getByTestId('doc-number')).getByRole<HTMLInputElement>('textbox')
    await waitFor(() => expect(input.value).toBe('ORD-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Quote' }))
    await waitFor(() => expect(input.value).toBe('QUOTE-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Order' }))
    await waitFor(() => expect(input.value).toBe('ORD-2'))
  })

  it('ignores an older number response after the user changes document type', async () => {
    let resolveOrder = () => {}
    const pendingOrder = new Promise((resolve) => {
      resolveOrder = () => resolve({ ok: true, result: { number: 'ORD-1' } })
    })
    mockApiCall.mockImplementation((url: string, request?: RequestInit) => {
      if (url !== '/api/sales/document-numbers') return Promise.resolve({ ok: true, result: { items: [] } })
      return JSON.parse(String(request?.body)).kind === 'order'
        ? pendingOrder
        : Promise.resolve({ ok: true, result: { number: 'QUOTE-1' } })
    })
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)
    const input = within(screen.getByTestId('doc-number')).getByRole<HTMLInputElement>('textbox')
    expect(input.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Quote' }))
    await waitFor(() => expect(input.value).toBe('QUOTE-1'))
    await act(async () => resolveOrder())

    expect(input.value).toBe('QUOTE-1')
    expect(input.disabled).toBe(false)
  })

  it('clears an obsolete number when generation fails and lets the user retry', async () => {
    let quoteAttempts = 0
    mockApiCall.mockImplementation((url: string, request?: RequestInit) => {
      if (url !== '/api/sales/document-numbers') return Promise.resolve({ ok: true, result: { items: [] } })
      if (JSON.parse(String(request?.body)).kind === 'order') {
        return Promise.resolve({ ok: true, result: { number: 'ORD-1' } })
      }
      return Promise.resolve(++quoteAttempts === 1
        ? { ok: false }
        : { ok: true, result: { number: 'QUOTE-1' } })
    })
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)
    const field = within(screen.getByTestId('doc-number'))
    const input = field.getByRole<HTMLInputElement>('textbox')
    await waitFor(() => expect(input.value).toBe('ORD-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Quote' }))
    expect(input.value).toBe('')
    await field.findByText('Could not generate a document number.')

    fireEvent.click(field.getByRole('button', { name: 'Generate' }))
    await waitFor(() => expect(input.value).toBe('QUOTE-1'))
  })

  it('preserves a manually edited number when changing document type', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)
    const input = within(screen.getByTestId('doc-number')).getByRole<HTMLInputElement>('textbox')
    await waitFor(() => expect(input.value).toBe('ORD-001'))

    fireEvent.change(input, { target: { value: 'MANUAL-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Quote' }))

    expect(input.value).toBe('MANUAL-1')
    expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/sales/document-numbers')).toHaveLength(1)
  })

  it('discards the previous organization’s private address draft when switching scope', async () => {
    const form = () => <SalesDocumentForm onCreated={jest.fn()} initialKind="order" />
    const view = render(form())
    const memo = () => view.getByRole<HTMLInputElement>('textbox', { name: 'Shipping delivery instructions' })
    fireEvent.change(memo(), { target: { value: 'Previous organization instructions' } })
    expect(memo().value).toBe('Previous organization instructions')
    mockScopeVersion++
    view.rerender(form())
    expect(memo().value).toBe('')
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
  })

  it('renders the billing address section', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(screen.getByText('Billing address')).toBeTruthy()
    })
  })

  it('renders the customer selection group with its email input', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Email used for the document')).toBeTruthy()
    })
  })
})

describe('SalesDocumentForm lines error ownership (#5126)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCapturedLinesField.current = null
    mockInitialLinesError = LINES_FIELD_ERROR
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [], number: 'ORD-001' } })
  })

  it('renders the lines validation message exactly once, from the component that owns it', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(screen.getByTestId('lines')).toBeTruthy()
    })

    // Guards against a vacuous pass: without this the assertion below is satisfied by the
    // wrapper's own node even when SalesOrderDraftLines never rendered at all.
    expect(screen.getByTestId('data-table')).toBeTruthy()

    const rendered = screen.getAllByText(LINES_FIELD_ERROR)
    expect(rendered).toHaveLength(1)
    expect(rendered[0].getAttribute('role')).toBe('alert')
  })

  it('keeps the message above the line-items table where the user is acting', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(screen.getByTestId('data-table')).toBeTruthy()
    })

    const message = screen.getByText(LINES_FIELD_ERROR)
    const table = screen.getByTestId('data-table')

    expect(message.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('declares the lines field as the owner of its error node', async () => {
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)

    await waitFor(() => {
      expect(mockCapturedLinesField.current).toBeTruthy()
    })

    // The contract the fix rests on: the field opts out of CrudForm's wrapper error node,
    // so SalesOrderDraftLines' own `role="alert"` node is the single renderer.
    expect(mockCapturedLinesField.current.type).toBe('custom')
    expect(mockCapturedLinesField.current.rendersOwnError).toBe(true)
  })

  it('focuses the missing-lines alert after each rejected submission', async () => {
    mockInitialLinesError = undefined
    const onCreated = jest.fn()
    const form = () => <SalesDocumentForm onCreated={onCreated} initialKind="order" />
    const { rerender } = render(form())
    const message = 'Add at least one line item before creating the order.'
    const numberInput = within(screen.getByTestId('doc-number')).getByRole('textbox')
    await waitFor(() => expect(numberInput).toHaveValue('ORD-001'))
    const submit = screen.getByRole('button', { name: 'Create' })
    const clickCreate = async () => {
      submit.focus()
      await act(async () => { fireEvent.click(submit) })
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    }

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getAllByText(message)).toHaveLength(1)
    await clickCreate()
    expect(screen.getAllByText(message)).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('alert')).toHaveFocus()

    const emailInput = screen.getByPlaceholderText('Email used for the document')
    emailInput.focus()
    rerender(form())
    expect(document.activeElement).toBe(emailInput)

    await clickCreate()
    expect(screen.getByRole('alert')).toHaveFocus()
    expect(onCreated).not.toHaveBeenCalled()

    fireEvent.change(numberInput, { target: { value: '' } })
    await clickCreate()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Save rejected')).toHaveFocus()
  })
})
