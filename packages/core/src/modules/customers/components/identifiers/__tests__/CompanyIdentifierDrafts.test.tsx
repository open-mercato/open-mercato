/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, type ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import CreateCompanyPage from '../../../backend/customers/companies/create/page'
import en from '../../../i18n/en.json'
import type { CompanyFormValues } from '../../formConfig'
import { readIdentifierDrafts } from '../CompanyIdentifierDrafts'

let form: CrudFormProps<CompanyFormValues>
let mockValues: CompanyFormValues | undefined

jest.mock('next/navigation', () => ({ useSearchParams: () => ({ get: () => null }) }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChromePolicy: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CrudFormProps<CompanyFormValues>) => {
    form = props
    const values = mockValues
    const field = props.fields.find(({ id }) => id === 'identifiers')
    if (!values || field?.type !== 'custom') return <input aria-label="Lookup" />
    return (
      <form aria-label="Company" onSubmit={(event) => {
        event.preventDefault()
        void props.onSubmit?.(values)
      }}>
        {field.component({ id: field.id, value: values.identifiers, values, setValue: jest.fn(), disabled: field.disabled === true })}
      </form>
    )
  },
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'company-org', tenantId: 'company-tenant' }),
  useOrganizationScopeVersion: jest.requireActual('@open-mercato/shared/lib/frontend/useOrganizationScope').useOrganizationScopeVersion,
}))
jest.mock('../../detail/hooks/useCustomerAddressCustomFields', () => ({
  useCustomerAddressCustomFields: () => ({
    structure: { definitions: [], fields: [], status: 'ready' },
  }),
}))

const draft = { category: 'tax', type: 'eu_vat', country: 'PL', value: 'PL 001-23' }
const company = { displayName: 'Example', identifiers: [{ ...draft, draftId: 'local-only' }] }
const created = { result: { id: 'created-company' }, ok: true, status: 201, cacheStatus: null, response: new Response() }

describe('Company create duplicate checks', () => {
  const match = { companyEntityId: '9610a642-a34c-487c-9059-fec205a3da0a', displayName: 'Related company' }
  const duplicate = { ...created, status: 200, result: { matches: [match], truncated: false } }
  async function renderDraftForm() {
    const view = renderWithProviders(<CreateCompanyPage />, { dict: en })
    await screen.findAllByRole('textbox', { name: 'Value' })
    return view
  }

  beforeEach(() => {
    jest.useFakeTimers()
    jest.mocked(apiCall).mockReset()
    jest.mocked(createCrud).mockReset().mockResolvedValue(created)
    mockValues = company
  })
  afterEach(() => {
    mockValues = undefined
    jest.useRealTimers()
  })

  it('lets manage-only users create identifiers without calling the view-protected preview', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.manage'] })
    await renderDraftForm()
    expect(screen.getByRole('textbox', { name: 'Value' })).toBeEnabled()
    await act(() => jest.advanceTimersByTimeAsync(350))
    await act(async () => { fireEvent.submit(screen.getByRole('form')) })
    expect(apiCall).not.toHaveBeenCalled()
    expect(createCrud).toHaveBeenCalledWith('customers/companies', expect.objectContaining({ identifiers: [draft] }))
  })

  it('rejects a stale company submission when the identifier changes while a guard is pending', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.manage'] })
    await renderDraftForm()
    const startSubmit = form.onSubmit
    const changed = { ...draft, value: 'PL 001-99' }
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: changed.value } })
    await expect(startSubmit?.({ ...company, identifiers: [changed] })).rejects.toMatchObject({
      message: en['customers.identifiers.errors.draftChanged'],
    })
    expect(createCrud).not.toHaveBeenCalled()
    await act(async () => { await form.onSubmit?.({ ...company, identifiers: [changed] }) })
    expect(createCrud).toHaveBeenCalledWith('customers/companies', expect.objectContaining({ identifiers: [changed] }))
  })

  it.each(['debounced', 'pending'])('discards the %s preview if another tab changes the request organization', async (stage) => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.*'] })
    const pending = Promise.withResolvers<typeof duplicate>()
    jest.mocked(apiCall).mockReturnValueOnce(pending.promise)
    document.cookie = 'om_selected_org=company-org'
    try {
      await renderDraftForm()
      if (stage === 'pending') await act(() => jest.advanceTimersByTimeAsync(350))
      document.cookie = 'om_selected_org=other-org'
      await act(() => jest.advanceTimersByTimeAsync(350))
      await act(async () => pending.resolve(duplicate))
      expect(apiCall).toHaveBeenCalledTimes(stage === 'pending' ? 1 : 0)
      expect(screen.queryByText(match.displayName)).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.errors.scopeChanged'])
      expect(createCrud).not.toHaveBeenCalled()
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
    }
  })

  it('hides old matches on focus and checks again before submitting when the original cookie returns', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.*'] })
    jest.mocked(apiCall).mockResolvedValue(duplicate)
    document.cookie = 'om_selected_org=company-org'
    try {
      await renderDraftForm()
      await act(() => jest.advanceTimersByTimeAsync(350))
      expect(screen.getByText(match.displayName)).toBeInTheDocument()
      document.cookie = 'om_selected_org=other-org'
      fireEvent.focus(window)
      expect(screen.queryByText(match.displayName)).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.errors.scopeChanged'])
      expect(apiCall).toHaveBeenCalledTimes(1)
      document.cookie = 'om_selected_org=company-org'
      await act(async () => { fireEvent.submit(screen.getByRole('form')) })
      expect(apiCall).toHaveBeenCalledTimes(2)
      expect(screen.getByText(match.displayName)).toBeInTheDocument()
      expect(createCrud).not.toHaveBeenCalled()
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
    }
  })

  it('keeps the first selection when a cookie changes before the first scope event commits', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.*'] })
    const pending = Promise.withResolvers<typeof duplicate>()
    jest.mocked(apiCall).mockReturnValueOnce(pending.promise)
    const selection = { organizationId: 'company-org', tenantId: 'company-tenant' }
    document.cookie = 'om_selected_org=company-org'
    document.cookie = 'om_selected_tenant=company-tenant'
    try {
      await renderDraftForm()
      const startSubmit = form.onSubmit
      await act(() => jest.advanceTimersByTimeAsync(350))
      act(() => {
        emitOrganizationScopeChanged(selection, selection)
        document.cookie = 'om_selected_org=other-org'
      })
      await act(async () => pending.resolve(duplicate))
      expect(screen.queryByText(match.displayName)).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.errors.scopeChanged'])
      await expect(startSubmit?.(company)).rejects.toMatchObject({ message: en['customers.identifiers.errors.scopeChanged'] })
      expect(createCrud).not.toHaveBeenCalled()
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
      document.cookie = 'om_selected_tenant=; max-age=0'
    }
  })

  it('never sends a surviving draft under a different organization after a successful preview', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.*'] })
    jest.mocked(apiCall).mockResolvedValue({ ...created, status: 200, result: { matches: [], truncated: false } })
    await renderDraftForm()
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(apiCall).toHaveBeenCalledTimes(1)
    const startSubmit = form.onSubmit
    act(() => emitOrganizationScopeChanged({ organizationId: 'other-org', tenantId: 'company-tenant' }))
    await expect(startSubmit?.(company)).rejects.toMatchObject({
      message: en['customers.identifiers.errors.scopeChanged'],
    })
    expect(createCrud).not.toHaveBeenCalled()
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(apiCall).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.errors.scopeChanged'])
    await expect(form.onSubmit?.(company)).rejects.toMatchObject({ message: en['customers.identifiers.errors.scopeChanged'] })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('freezes drafts until the company request fails or the page redirects', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.manage'] })
    const pending = Promise.withResolvers<typeof created>()
    jest.mocked(createCrud).mockReturnValueOnce(pending.promise)
    await renderDraftForm()
    const value = screen.getByRole('textbox', { name: 'Value' })
    const remove = screen.getByRole('button', { name: 'Remove identifier 1' })
    const add = screen.getByRole('button', { name: 'Add identifier' })
    let request: unknown
    await act(async () => { request = form.onSubmit?.(company) })
    for (const control of [value, remove, add]) expect(control).toBeDisabled()
    await act(async () => {
      pending.reject({ status: 422, message: 'Rejected' })
      await expect(request).rejects.toBeDefined()
    })
    for (const control of [value, remove, add]) expect(control).toBeEnabled()
    await act(async () => { await form.onSubmit?.(company) })
    for (const control of [value, remove, add]) expect(control).toBeDisabled()
  })

  it('honors wildcards and drops prior warnings while the new scope has no grants', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.companies.*'] })
    jest.mocked(apiCall).mockResolvedValueOnce(duplicate)
    const view = await renderDraftForm()
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    view.rerender(<CreateCompanyPage />)
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(apiCall).toHaveBeenCalledTimes(1)
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'pending' })
    view.rerender(<CreateCompanyPage />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue(draft.value)
    await act(async () => { fireEvent.submit(screen.getByRole('form')) })
    expect(apiCall).toHaveBeenCalledTimes(1)
    expect(createCrud).toHaveBeenCalledTimes(1)
  })

  it('cancels a delayed submit if the company name changes without repeating the identifier check', async () => {
    const pending = Promise.withResolvers<ApiCallResult<unknown>>()
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.*'] })
    jest.mocked(apiCall).mockReturnValueOnce(pending.promise)
    const view = await renderDraftForm()
    const createForm = screen.getByRole<HTMLFormElement>('form')
    fireEvent.submit(createForm)
    expect(apiCall).toHaveBeenCalledTimes(1)
    mockValues = { ...company, displayName: 'Renamed company' }
    view.rerender(<CreateCompanyPage />)
    await act(async () => pending.resolve({ ...duplicate, result: { matches: [], truncated: false } }))
    expect(createCrud).not.toHaveBeenCalled()
    await act(async () => createForm.requestSubmit())
    expect(createCrud).toHaveBeenCalledWith('customers/companies', expect.objectContaining({ displayName: 'Renamed company' }))
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('checks all pending drafts on rapid save and allows one retry even if another check failed', async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({
      state: 'ready', features: ['customers.companies.manage', 'customers.companies.view'],
    })
    const identifiers = [draft, { ...draft, value: 'PL 001-24' }]
    mockValues = { ...company, identifiers }
    jest.mocked(apiCall).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(duplicate)
    await renderDraftForm()
    const createForm = screen.getByRole<HTMLFormElement>('form')
    await act(async () => createForm.requestSubmit())
    expect(apiCall).toHaveBeenCalledTimes(2)
    expect(screen.getByText(match.displayName)).toBeInTheDocument()
    expect(createCrud).not.toHaveBeenCalled()
    await act(async () => createForm.requestSubmit())
    expect(createCrud).toHaveBeenCalledWith('customers/companies', expect.objectContaining({ identifiers }))
    expect(apiCall).toHaveBeenCalledTimes(2)
  })

  it.each([0, 350])('saves the company once when a preview fails and submit happens after %i ms', async (delay) => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['customers.*'] })
    jest.mocked(apiCall).mockRejectedValueOnce(new Error('Offline'))
    await renderDraftForm()
    await act(() => jest.advanceTimersByTimeAsync(delay))
    await act(async () => { fireEvent.submit(screen.getByRole('form')) })
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(apiCall).toHaveBeenCalledTimes(1)
    expect(createCrud).toHaveBeenCalledTimes(1)
    expect(createCrud).toHaveBeenCalledWith('customers/companies', expect.objectContaining({ identifiers: [draft] }))
  })
})

describe('Company create identifier drafts', () => {
  beforeEach(async () => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready' })
    jest.mocked(createCrud).mockReset()
    renderWithProviders(<CreateCompanyPage />, { dict: en })
    await screen.findByRole('textbox', { name: 'Lookup' })
  })

  it('pins scope without rerendering the form on the first input in an injected lookup', async () => {
    const initialSubmit = form.onSubmit
    fireEvent.input(screen.getByRole('textbox', { name: 'Lookup' }), { target: { value: '5252344078' } })
    expect(form.onSubmit).toBe(initialSubmit)
    act(() => emitOrganizationScopeChanged({ organizationId: 'another-org', tenantId: 'company-tenant' }))
    await expect(form.onSubmit?.({ displayName: company.displayName, identifiers: [] })).rejects.toMatchObject({
      message: en['customers.identifiers.errors.scopeChanged'],
    })
  })

  it('keeps company changes made without a native input event in their original organization', async () => {
    act(() => form.onDirtyChange?.(true))
    act(() => emitOrganizationScopeChanged({ organizationId: 'new-company-org', tenantId: 'company-tenant' }))
    await expect(form.onSubmit?.({ displayName: company.displayName, identifiers: [] })).rejects.toMatchObject({
      message: en['customers.identifiers.errors.scopeChanged'],
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('omits empty drafts so legacy create payloads remain unchanged', async () => {
    jest.mocked(createCrud).mockResolvedValue(created)
    await act(async () => { await form.onSubmit?.({ displayName: company.displayName, identifiers: [] }) })
    expect(createCrud).toHaveBeenCalledWith('customers/companies', { displayName: company.displayName, organizationId: 'company-org' })
  })

  it('keeps entered values intact on duplicate or invalid input and submits corrected drafts once', async () => {
    const duplicate = { ...draft, value: 'pl00123' }
    const identifiers = [draft, duplicate]
    await expect(form.onSubmit?.({ ...company, identifiers })).rejects.toMatchObject({
      fieldErrors: { identifiers: expect.stringContaining(en['customers.identifiers.errors.duplicate']) },
    })
    expect(identifiers[0].value).toBe('PL 001-23')
    await expect(form.onSubmit?.({ ...company, identifiers: [{ ...draft, country: '' }] })).rejects.toMatchObject({
      fieldErrors: { identifiers: expect.stringContaining(en['customers.identifiers.errors.country']) },
    })
    expect(createCrud).not.toHaveBeenCalled()
    jest.mocked(createCrud).mockResolvedValue(created)
    await act(async () => { await form.onSubmit?.(company) })
    expect(createCrud).toHaveBeenCalledTimes(1)
    expect(createCrud).toHaveBeenCalledWith('customers/companies', {
      displayName: company.displayName, organizationId: 'company-org', identifiers: [draft],
    })
  })

  it('saves identifiers inside the parent request and never replays them during address recovery', async () => {
    expect(form.groups?.find(({ id }) => id === 'identifiers')?.fields).toEqual(['identifiers'])
    expect(form.fields.some(({ id }) => id === 'identifiers')).toBe(true)
    jest.mocked(createCrud)
      .mockResolvedValueOnce(created)
      .mockRejectedValueOnce({ status: 422, message: 'Address rejected' })
      .mockResolvedValueOnce({ ...created, result: { id: 'new-address' } })
    const values = { ...company, taxId: 'Legacy', addresses: [{ id: 'local-address', addressLine1: 'Example Street' }] }
    await act(async () => {
      await expect(form.onSubmit?.(values)).rejects.toMatchObject({ fieldErrors: { addresses: 'Address rejected' } })
    })
    expect(form.hiddenGroupIds).toContain('identifiers')
    await expect(form.onSubmit?.(values)).resolves.toEqual({ resourceId: 'created-company' })
    expect(jest.mocked(createCrud).mock.calls.map(([path]) => path)).toEqual([
      'customers/companies', 'customers/addresses', 'customers/addresses',
    ])
    expect(createCrud).toHaveBeenNthCalledWith(1, 'customers/companies', {
      displayName: company.displayName, organizationId: 'company-org', taxId: 'Legacy', identifiers: [draft],
    })
    expect(jest.mocked(createCrud).mock.calls[2][1]).not.toHaveProperty('identifiers')
  })

  it('rejects malformed or oversized collections and preserves distinct case for unknown types', () => {
    const t = (key: string) => key
    expect(() => readIdentifierDrafts({}, t)).toThrow('customers.identifiers.drafts.invalid')
    expect(() => readIdentifierDrafts(Array(33).fill(draft), t)).toThrow('customers.identifiers.drafts.invalid')
    const first = { ...draft, type: 'custom:vat', value: 'Pl00123' }
    const second = { ...first, value: 'PL00123' }
    expect(readIdentifierDrafts([first, second], t)).toEqual([first, second])
  })
})
