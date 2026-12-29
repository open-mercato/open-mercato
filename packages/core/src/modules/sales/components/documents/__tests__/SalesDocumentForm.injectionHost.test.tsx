/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { extensionSpotChildId } from '@open-mercato/shared/modules/widgets/extension-points'
import { registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { extensionPoints as customersExtensionPoints } from '@open-mercato/core/modules/customers/extension-points'

jest.setTimeout(20000)

type CapturedCrudFormProps = {
  injectionSpotId?: string
  legacyInjectionSpotId?: string
  entityIds?: string[]
  initialValues?: { id?: string }
  versionHistory?: unknown
  fields?: Array<{ id: string; component?: (props: Record<string, unknown>) => React.ReactElement<{ addressFormat: string }> }>
  onSubmit?: (values: Record<string, unknown>) => Promise<void>
}

const capturedCrudFormProps: CapturedCrudFormProps[] = []
const mockApiCall = jest.fn()
const mockSetValue = jest.fn()
const mockUseBackendChrome = jest.fn(() => ({ payload: { grantedFeatures: [] as string[] }, isReady: true }))
const mockT = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => mockUseBackendChrome(),
}))

jest.mock('../../useSalesChannelsEnabled', () => ({
  SALES_CHANNELS_TOGGLE_ID: 'sales_channels_enabled',
  useSalesChannelsEnabled: () => ({ enabled: true, isLoading: false }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: any[]) => mockApiCall(...args),
  apiCallOrThrow: jest.fn().mockResolvedValue({ items: [] }),
  readApiResultOrThrow: jest.fn().mockResolvedValue({ items: [] }),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: any) => {
    capturedCrudFormProps.push(props)
    const customerGroup = (props.groups ?? []).find((group: any) => group.id === 'customer')
    if (!customerGroup?.component) return <div data-testid="crud-form" />
    return (
      <div data-testid="crud-form">
        {customerGroup.component({
          values: props.initialValues ?? {},
          setValue: mockSetValue,
          errors: {},
        })}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn().mockResolvedValue({ ok: true, result: {} }),
  updateCrud: jest.fn().mockResolvedValue({ ok: true }),
  deleteCrud: jest.fn().mockResolvedValue({ ok: true }),
  buildCrudExportUrl: () => '/export.csv',
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: ({ actionSlot, onChange }: { actionSlot?: React.ReactNode; onChange: (id: string) => void }) => (
    <div>
      {actionSlot}
      {actionSlot && ['first', 'second', 'empty'].map(id => (
        <button key={id} onClick={() => onChange(id)}>{id}</button>
      ))}
    </div>
  ),
}))
jest.mock('@open-mercato/ui/primitives/input', () => ({ Input: (props: any) => <input {...props} /> }))
jest.mock('@open-mercato/ui/primitives/email-input', () => ({ EmailInput: (props: any) => <input {...props} /> }))
jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}))
jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children }: any) => <div>{children}</div>,
  SelectContent: ({ children }: any) => <div>{children}</div>,
  SelectItem: ({ children }: any) => <div>{children}</div>,
  SelectTrigger: ({ children }: any) => <div>{children}</div>,
  SelectValue: () => <span />,
}))
jest.mock('@open-mercato/ui/primitives/switch-field', () => ({ SwitchField: () => <div /> }))
jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h3>{children}</h3>,
  DialogTrigger: ({ children }: any) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: jest.fn().mockReturnValue({}),
}))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/serverErrors'),
  createCrudFormError: (message: string) => new Error(message),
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
  buildPersonPayload: () => ({}),
  buildCompanyPayload: () => ({}),
}))
jest.mock('@open-mercato/core/modules/customers/components/AddressEditor', () => ({ AddressEditor: () => <div /> }))
jest.mock('@open-mercato/core/modules/customers/utils/addressFormat', () => ({ formatAddressString: () => '' }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockT,
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
  useOrganizationScopeDetail: () => ({ organizationId: 'organization-1', tenantId: 'tenant-1' }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const createLogger = () => {
    const logger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: () => logger,
    }
    return logger
  }
  return { createLogger }
})
jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: { sales_quote: 'sales:sales_quote', sales_order: 'sales:sales_order' },
    customers: {
      customer_entity: 'customers:customer_entity',
      customer_person_profile: 'customers:customer_person_profile',
      customer_company_profile: 'customers:customer_company_profile',
    },
  },
}))
jest.mock('lucide-react', () => ({
  Building2: () => <span />,
  Mail: () => <span />,
  Plus: () => <span />,
  Store: () => <span />,
  UserRound: () => <span />,
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SalesDocumentForm } = require('../SalesDocumentForm')

async function renderQuickCreateDialogs(): Promise<{
  person: CapturedCrudFormProps
  company: CapturedCrudFormProps
}> {
  capturedCrudFormProps.length = 0
  render(<SalesDocumentForm onCreated={jest.fn()} initialKind="order" />)
  await waitFor(() => expect(mockApiCall).toHaveBeenCalled())

  const person = capturedCrudFormProps.find((props) =>
    props.entityIds?.includes('customers:customer_person_profile'),
  )
  const company = capturedCrudFormProps.find((props) =>
    props.entityIds?.includes('customers:customer_company_profile'),
  )
  expect(person).toBeDefined()
  expect(company).toBeDefined()
  return { person: person as CapturedCrudFormProps, company: company as CapturedCrudFormProps }
}

describe('SalesDocumentForm customer quick-create injection hosts', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    registerEnabledModuleIds(['customers', 'sales'])
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [], number: 'ORD-001' } })
  })

  it('clears the previous recipient immediately and ignores a late customer lookup', async () => {
    let finishLookup!: (value: unknown) => void
    const first = new Promise(resolve => { finishLookup = resolve })
    mockApiCall.mockImplementation(async (path: string) => {
      if (path.includes('/people?id=first')) return first
      const items = path.includes('/people?id=second') ? [{ primary_email: 'new@example.test' }] : []
      return { ok: true, result: { items } }
    })
    await renderQuickCreateDialogs()
    fireEvent.click(screen.getByText('first'))
    fireEvent.click(screen.getByText('second'))
    await waitFor(() => expect(mockSetValue).toHaveBeenCalledWith('customerEmail', 'new@example.test'))
    await act(async () => finishLookup({ ok: true, result: { items: [{ primary_email: 'old@example.test' }] } }))
    expect(mockSetValue).not.toHaveBeenCalledWith('customerEmail', 'old@example.test')
    mockSetValue.mockClear()
    fireEvent.click(screen.getByText('empty'))
    expect(mockSetValue).toHaveBeenCalledWith('customerEmail', '')
  })

  it('keeps a recipient entered while the customer lookup is pending', async () => {
    let finishLookup!: (value: unknown) => void
    const pending = new Promise(resolve => { finishLookup = resolve })
    mockApiCall.mockImplementation(async (path: string) => (
      path.includes('/people?id=first') ? pending : { ok: true, result: { items: [] } }
    ))
    await renderQuickCreateDialogs()
    fireEvent.click(screen.getByText('first'))
    fireEvent.change(screen.getByPlaceholderText('Email used for the document'), { target: { value: 'manual@example.test' } })
    await act(async () => finishLookup({ ok: true, result: { items: [{ primary_email: 'old@example.test' }] } }))
    expect(mockSetValue).toHaveBeenCalledWith('customerEmail', 'manual@example.test')
    expect(mockSetValue).not.toHaveBeenCalledWith('customerEmail', 'old@example.test')
  })

  it('binds the declared customers hosts rather than the entity-derived fallback', async () => {
    const { person, company } = await renderQuickCreateDialogs()

    expect(person.injectionSpotId).toBe(customersExtensionPoints.hosts.personForm.spotId)
    expect(person.injectionSpotId).toBe('crud-form:customers.person')
    expect(company.injectionSpotId).toBe(customersExtensionPoints.hosts.companyForm.spotId)
    expect(company.injectionSpotId).toBe('crud-form:customers.company')

    expect(person.injectionSpotId).not.toBe('crud-form:customers.customer_entity')
    expect(company.injectionSpotId).not.toBe('crud-form:customers.customer_entity')
  })

  it('bridges the previously auto-derived legacy spot id so its widgets keep rendering', async () => {
    const { person, company } = await renderQuickCreateDialogs()

    // Before this change, CrudForm had no `injectionSpotId` here and derived one from
    // `entityIds[0]` (`E.customers.customer_entity`), publishing this exact id. Declaring
    // the canonical host above would otherwise remove it as a live surface on these two
    // dialogs — a FROZEN-surface break under BACKWARD_COMPATIBILITY.md §6. Passing it as
    // `legacyInjectionSpotId` keeps any widget still targeting it rendering here.
    expect(person.legacyInjectionSpotId).toBe('crud-form:customers.customer_entity')
    expect(company.legacyInjectionSpotId).toBe('crud-form:customers.customer_entity')
  })

  it('exposes the same field-widget slots the customers edit surfaces expose', async () => {
    const { person, company } = await renderQuickCreateDialogs()

    expect(extensionSpotChildId(person.injectionSpotId as string, 'fields')).toBe(
      'crud-form:customers.person:fields',
    )
    expect(extensionSpotChildId(company.injectionSpotId as string, 'fields')).toBe(
      'crud-form:customers.company:fields',
    )
  })

  it('leaves the dialogs in create mode with no initial record id', async () => {
    const { person, company } = await renderQuickCreateDialogs()

    // `CrudForm` derives `operation: 'create'` and an undefined injection-context
    // `recordId` from the absence of `initialValues.id`, which is what lets a group
    // widget registered on the newly bound host render its empty state instead of
    // querying for a record that does not exist yet. `recordId` itself is internal
    // to `CrudForm` (not a prop), so we assert the input that actually drives it.
    for (const props of [person, company]) {
      expect(props.initialValues?.id).toBeUndefined()
      expect(props.versionHistory).toBeUndefined()
    }
  })

  it('keeps the existing entity ids so custom-field resolution is unchanged', async () => {
    const { person, company } = await renderQuickCreateDialogs()

    expect(person.entityIds).toEqual([
      'customers:customer_entity',
      'customers:customer_person_profile',
    ])
    expect(company.entityIds).toEqual([
      'customers:customer_entity',
      'customers:customer_company_profile',
    ])
  })
})

describe('SalesDocumentForm numbering', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedCrudFormProps.length = 0
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'document-id' } } as Awaited<ReturnType<typeof createCrud>>)
  })

  it.each([
    { grantedFeatures: [], expectedNumber: undefined },
    { grantedFeatures: ['sales.documents.number.edit'], expectedNumber: 'QUOTE-1' },
  ])('submits a quote with the number allowed by its feature grants', async ({ grantedFeatures, expectedNumber }) => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures }, isReady: true })
    const onCreated = jest.fn()
    render(<SalesDocumentForm onCreated={onCreated} initialKind="quote" />)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    const form = capturedCrudFormProps.findLast((props) => props.entityIds?.includes('sales:sales_quote'))!
    expect(form.fields?.some((field) => field.id === 'documentNumber')).toBe(expectedNumber !== undefined)

    await act(async () => {
      await form.onSubmit!({ documentKind: 'quote', currencyCode: 'USD', documentNumber: ' QUOTE-1 ' })
    })

    const [path, payload] = jest.mocked(createCrud).mock.calls[0]
    expect(path).toBe('sales/quotes')
    if (expectedNumber) {
      expect(payload).toHaveProperty('quoteNumber', expectedNumber)
    } else {
      expect(payload).not.toHaveProperty('quoteNumber')
    }
    expect(onCreated).toHaveBeenCalledWith({ id: 'document-id', kind: 'quote' })
  })
})


describe('SalesDocumentForm optional address format permissions', () => {
  const realApi = jest.requireActual<typeof import('@open-mercato/ui/backend/utils/apiCall')>('@open-mercato/ui/backend/utils/apiCall')
  const realCrud = jest.requireActual<typeof import('@open-mercato/ui/backend/utils/crud')>('@open-mercato/ui/backend/utils/crud')
  const mockFetch = jest.fn()

  function documentForm() {
    return capturedCrudFormProps.findLast((props) => props.entityIds?.includes('sales:sales_quote'))!
  }

  function billingFormat() {
    return documentForm().fields?.find((field) => field.id === 'billingAddressSection')?.component?.({}).props.addressFormat
  }

  beforeEach(() => {
    jest.clearAllMocks()
    capturedCrudFormProps.length = 0
    registerEnabledModuleIds(['customers', 'sales'])
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['sales.quotes.create'] }, isReady: true })
    window.history.replaceState({}, '', '/backend/sales/documents/create?kind=quote')
    Object.assign(window, { __omOriginalFetch: mockFetch })
    mockApiCall.mockImplementation(realApi.apiCall)
    jest.mocked(createCrud).mockImplementation(realCrud.createCrud)
  })

  afterEach(() => {
    Object.assign(window, { __omOriginalFetch: undefined })
  })

  function respondWithFormat(status: number, addressFormat?: string) {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/customers/settings/address-format') {
        return new Response(JSON.stringify(status === 403
          ? { error: 'Forbidden', requiredFeatures: ['customers.settings.manage'] }
          : { addressFormat }), { status })
      }
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'Forbidden', requiredFeatures: ['sales.quotes.create'] }), { status: 403 })
      }
      return new Response(JSON.stringify({ items: [], number: 'QUOTE-1' }))
    })
  }

  it('keeps the fallback without a permission flash for a restricted quote creator', async () => {
    respondWithFormat(403)
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="quote" />)
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/api/customers/settings/address-format', expect.anything()))
    await act(async () => {})
    expect(billingFormat()).toBe('line_first')
    expect(flash).not.toHaveBeenCalled()
  })

  it('loads the configured address format when the optional read succeeds', async () => {
    respondWithFormat(200, 'street_first')
    render(<SalesDocumentForm onCreated={jest.fn()} initialKind="quote" />)
    await waitFor(() => expect(billingFormat()).toBe('street_first'))
    expect(flash).not.toHaveBeenCalled()
  })

  it('still surfaces a real quote creation denial after the optional lookup was forbidden', async () => {
    respondWithFormat(403)
    const onCreated = jest.fn()
    render(<SalesDocumentForm onCreated={onCreated} initialKind="quote" />)
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/api/customers/settings/address-format', expect.anything()))
    await act(async () => {})
    expect(flash).not.toHaveBeenCalled()
    await act(async () => {
      await expect(documentForm().onSubmit!({ documentKind: 'quote', currencyCode: 'USD' })).rejects.toThrow()
    })
    expect(flash).toHaveBeenCalledWith(expect.stringContaining('sales.quotes.create'), 'warning')
    expect(onCreated).not.toHaveBeenCalled()
  })
})
