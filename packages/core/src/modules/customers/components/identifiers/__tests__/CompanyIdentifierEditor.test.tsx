/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, renderHook, screen } from '@testing-library/react'
import { emitOrganizationScopeChanged, getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, type ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import type { CompanyIdentifierDraft } from '../../../data/validators'
import en from '../../../i18n/en.json'
import { createIdentifierDraftsField } from '../CompanyIdentifierDrafts'
import { CompanyIdentifierEditor, createIdentifierField, readIdentifier, rethrowIdentifierError } from '../CompanyIdentifierEditor'
import { CompanyIdentifierPreview } from '../CompanyIdentifierPreview'
import { useIdentifierPreviews } from '../useIdentifierPreviews'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const companyEntityId = 'c66596d2-1356-42f3-95fd-e00f81bc7e4f'
const match = { companyEntityId: '9610a642-a34c-487c-9059-fec205a3da0a', displayName: 'Related company' }
const input = { category: 'tax', type: 'eu_vat', country: 'PL', value: 'PL 001-23' } as const
const t = (key: string) => key

function response(matches: typeof match[], truncated: boolean): ApiCallResult<unknown> {
  return { ok: true, status: 200, result: { matches, truncated }, response: new Response(), cacheStatus: null }
}

function Drafts() {
  const [value, setValue] = React.useState<unknown>([])
  const field = createIdentifierDraftsField(useIdentifierPreviews().previews)
  if (field.type !== 'custom') return null
  return field.component({ id: 'identifiers', value, setValue })
}

function IdentifierForm({ save, loading = false }: { save: () => void; loading?: boolean }) {
  const [value, setValue] = React.useState<unknown>(input)
  const { previews } = useIdentifierPreviews()
  const field = createIdentifierField(companyEntityId, undefined, previews)
  if (field.type !== 'custom') return null
  return (
    <div onSubmitCapture={previews.onSubmitCapture}>
      <form aria-label="Identifier" onSubmit={(event) => { event.preventDefault(); save() }}>
        {loading ? <div data-company-section-pending role="status" tabIndex={-1} /> : field.component({ id: field.id, value, setValue })}
      </form>
    </div>
  )
}

describe('Company identifier fields', () => {
  const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: jest.fn() })
  })
  afterAll(() => {
    if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollDescriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  })

  it('accepts the initial organization when the switcher persists the server selection after the form mounts', () => {
    const initial = { organizationId: 'company-org', tenantId: 'company-tenant' }
    const version = getCurrentOrganizationScopeVersion()
    const { result } = renderHook(() => useIdentifierPreviews())
    const pendingSubmit = result.current.assertCurrent
    try {
      document.cookie = 'om_selected_org=company-org'
      document.cookie = 'om_selected_tenant=company-tenant'
      act(() => {
        emitOrganizationScopeChanged(initial, initial)
        expect(() => pendingSubmit(t)).not.toThrow()
      })
      expect(getCurrentOrganizationScopeVersion()).toBe(version)
      expect(() => result.current.assertCurrent(t)).not.toThrow()
      expect(() => pendingSubmit(t)).not.toThrow()
      document.cookie = 'om_selected_org=; max-age=0'
      expect(() => pendingSubmit(t)).toThrow('customers.identifiers.errors.scopeChanged')
      document.cookie = 'om_selected_org=another-org'
      expect(() => result.current.assertCurrent(t)).toThrow('customers.identifiers.errors.scopeChanged')
      expect(() => pendingSubmit(t)).toThrow('customers.identifiers.errors.scopeChanged')
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
      document.cookie = 'om_selected_tenant=; max-age=0'
    }
  })

  it('allows an untouched form to adopt the tenant resolved for its organization', () => {
    const selection = { organizationId: 'company-org', tenantId: 'company-tenant' }
    act(() => emitOrganizationScopeChanged({ ...selection, tenantId: null }))
    document.cookie = 'om_selected_org=company-org'
    try {
      const { result } = renderHook(() => useIdentifierPreviews())
      const pendingSubmit = result.current.assertCurrent
      document.cookie = 'om_selected_tenant=company-tenant'
      act(() => emitOrganizationScopeChanged(selection))
      expect(() => pendingSubmit(t)).toThrow('customers.identifiers.errors.scopeChanged')
      expect(() => result.current.assertCurrent(t)).not.toThrow()
      act(() => result.current.previews.recordEdit())
      expect(result.current.previews.isScopeCurrent()).toBe(true)
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
      document.cookie = 'om_selected_tenant=; max-age=0'
    }
  })

  it('keeps the original request scope for a draft if the switcher reports a different organization', () => {
    const initial = { organizationId: 'company-org', tenantId: 'company-tenant' }
    document.cookie = 'om_selected_org=company-org'
    document.cookie = 'om_selected_tenant=company-tenant'
    try {
      const { result, rerender } = renderHook(() => useIdentifierPreviews())
      act(() => result.current.previews.recordEdit())
      expect(result.current.previews.isScopeCurrent()).toBe(true)
      document.cookie = 'om_selected_org=another-org'
      act(() => emitOrganizationScopeChanged({ ...initial, organizationId: 'another-org' }, initial))
      rerender()
      expect(result.current.previews.isScopeCurrent()).toBe(false)
      expect(() => result.current.assertCurrent(t)).toThrow('customers.identifiers.errors.scopeChanged')
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
      document.cookie = 'om_selected_tenant=; max-age=0'
      act(() => emitOrganizationScopeChanged(initial))
    }
  })

  it('does not adopt another tab’s cookie when opening an editor under a known selection', () => {
    const selection = { organizationId: 'company-org', tenantId: 'company-tenant' }
    act(() => emitOrganizationScopeChanged(selection))
    document.cookie = 'om_selected_org=another-org'
    document.cookie = 'om_selected_tenant=company-tenant'
    try {
      const { result } = renderHook(() => useIdentifierPreviews())
      const pendingSubmit = result.current.assertCurrent
      expect(result.current.previews.isScopeCurrent()).toBe(false)
      expect(() => pendingSubmit(t)).toThrow('customers.identifiers.errors.scopeChanged')
      document.cookie = 'om_selected_org=company-org'
      expect(() => pendingSubmit(t)).not.toThrow()
      expect(result.current.previews.isScopeCurrent()).toBe(true)
    } finally {
      document.cookie = 'om_selected_org=; max-age=0'
      document.cookie = 'om_selected_tenant=; max-age=0'
    }
  })

  it('focuses an added identifier only while the user is still on the add button', async () => {
    renderWithProviders(<><input aria-label="Company name" /><Drafts /></>, { dict: en })
    const add = screen.getByRole('button', { name: 'Add identifier' })
    const name = screen.getByRole('textbox', { name: 'Company name' })
    act(() => {
      add.focus()
      fireEvent.click(add)
      name.focus()
    })
    expect(await screen.findByRole('combobox', { name: 'Category' })).toBeVisible()
    expect(name).toHaveFocus()
    add.focus()
    fireEvent.click(add)
    expect(screen.getAllByRole('combobox', { name: 'Category' })[1]).toHaveFocus()
  })

  it('lets users select a localized descriptor, add another row and remove it without losing the first value', async () => {
    renderWithProviders(<Drafts />, { dict: en })
    const add = screen.getByRole('button', { name: 'Add identifier' })
    fireEvent.click(add)
    expect(await screen.findByRole('combobox', { name: 'Category' })).toHaveTextContent('Tax')
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Type' }), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { name: en['customers.identifiers.types.usEin'] }))
    expect(screen.getByRole('combobox', { name: 'Country' })).toHaveTextContent('United States')
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: '001-2' } })
    fireEvent.click(add)
    expect(screen.getAllByRole('textbox', { name: 'Value' })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Remove identifier 2' }))
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('001-2')
  })

  it('limits the country picker to the selected type and submits its ISO code', async () => {
    const onChange = jest.fn()
    renderWithProviders(<CompanyIdentifierEditor draft={{ ...input, country: '' }} onChange={onChange} />, { dict: en })
    fireEvent.click(screen.getByRole('combobox', { name: 'Country' }))
    const country = await screen.findByRole('option', { name: 'Poland' })
    expect(screen.queryByRole('option', { name: 'United States' })).not.toBeInTheDocument()
    fireEvent.click(country)
    expect(onChange).toHaveBeenCalledWith(input)
  })

  it('keeps the custom type code editable when its previous value is cleared', () => {
    function Editable() {
      const [draft, setDraft] = React.useState<CompanyIdentifierDraft>({ ...input, type: 'regional:vat' })
      return <CompanyIdentifierEditor draft={draft} onChange={setDraft} />
    }
    renderWithProviders(<Editable />, { dict: en })
    const code = screen.getByRole('textbox', { name: 'Type code' })
    fireEvent.change(code, { target: { value: '' } })
    expect(code).toBeInTheDocument()
    fireEvent.change(code, { target: { value: 'eu_vat' } })
    fireEvent.change(code, { target: { value: 'eu_vat:custom' } })
    expect(screen.getByRole('textbox', { name: 'Type code' })).toHaveValue('eu_vat:custom')
  })

  it('preserves a removed type and its raw value, and lets the user edit the code', () => {
    const draft = { ...input, type: 'local:tax_id', value: '00-aB 01' }
    const onChange = jest.fn()
    renderWithProviders(<CompanyIdentifierEditor draft={draft} onChange={onChange} />, { dict: en })
    expect(screen.getByRole('textbox', { name: 'Type code' })).toHaveValue(draft.type)
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue(draft.value)
    fireEvent.change(screen.getByRole('textbox', { name: 'Type code' }), { target: { value: 'local:replacement' } })
    expect(onChange).toHaveBeenCalledWith({ ...draft, type: 'local:replacement' })
    expect(readIdentifier(draft, t)).toEqual(draft)
  })

  it('omits a blank legacy country on update only and never truncates the VAT mirror', () => {
    const legacy = { ...input, type: 'generic_tax', country: '' }
    expect(readIdentifier(legacy, t, { legacy: true })).toEqual({ category: 'tax', type: 'generic_tax', value: input.value })
    expect(() => readIdentifier({ ...legacy, value: '' }, t, { legacy: true })).toThrow('customers.identifiers.errors.value')
    expect(() => readIdentifier(legacy, t)).toThrow('customers.identifiers.errors.country')
    expect(() => readIdentifier({ ...input, country: 'US' }, t)).toThrow('customers.identifiers.errors.country')
    const long = { ...input, value: 'a'.repeat(65) }
    expect(() => readIdentifier(long, t, { isPrimary: true })).toThrow('customers.identifiers.errors.primaryLength')
    expect(readIdentifier(long, t)).toEqual(long)
  })

  it('maps identifier failures onto the field without changing genuine optimistic lock errors', () => {
    const duplicate = { code: 'company_identifier_duplicate', fieldErrors: { value: 'Duplicate' }, status: 409 }
    expect(() => rethrowIdentifierError(duplicate, 'identifier'))
      .toThrow(expect.objectContaining({ status: 409, fieldErrors: { identifier: 'Duplicate' } }))
    const conflict = Object.assign(new Error('Modified'), { code: 'record_modified', status: 409 })
    expect(() => rethrowIdentifierError(conflict, 'identifier')).toThrow(conflict)
  })

  it('associates the server duplicate error with the entered value while keeping the value editable', () => {
    const field = createIdentifierField(companyEntityId)
    if (field.type !== 'custom') throw new Error('[internal] Expected the identifier custom field')
    const setValue = jest.fn()
    const error = en['customers.identifiers.errors.duplicate']
    renderWithProviders(<>{field.component({ id: field.id, value: input, setValue, error })}</>, { dict: en })
    const control = screen.getByRole('textbox', { name: 'Value' })
    expect(control).toHaveAccessibleDescription(error)
    expect(control).toHaveValue(input.value)
    fireEvent.change(control, { target: { value: 'PL 001-24' } })
    expect(setValue).toHaveBeenCalledWith({ ...input, value: 'PL 001-24' })
  })
})

describe('Private company identifier duplicate preview', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.mocked(apiCall).mockReset()
  })
  afterEach(() => jest.useRealTimers())

  it('immediately checks the pasted value and pauses once for an unseen match', async () => {
    const save = jest.fn()
    jest.mocked(apiCall).mockResolvedValueOnce(response([match], false))
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: 'PL 001-24' } })
    const form = screen.getByRole<HTMLFormElement>('form')
    await act(async () => form.requestSubmit())
    expect(apiCall).toHaveBeenCalledTimes(1)
    expect(jest.mocked(apiCall).mock.calls[0][1]?.body).toBe(JSON.stringify({ ...input, value: 'PL 001-24', companyEntityId }))
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert').parentElement).toHaveFocus()
    fireEvent.submit(form)
    expect(save).toHaveBeenCalledTimes(1)
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('holds a prefilled value until its editor can register the duplicate check', async () => {
    const save = jest.fn()
    jest.mocked(apiCall).mockResolvedValueOnce(response([match], false))
    const view = renderWithProviders(<IdentifierForm save={save} loading />, { dict: en })
    const form = screen.getByRole<HTMLFormElement>('form')
    fireEvent.submit(form)
    expect(screen.getByRole('status')).toHaveFocus()
    expect(save).not.toHaveBeenCalled()
    view.rerender(<IdentifierForm save={save} />)
    await act(async () => form.requestSubmit())
    expect(apiCall).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    expect(save).not.toHaveBeenCalled()
  })

  it('joins a pending preview and resumes one guarded submit when there is no match', async () => {
    const save = jest.fn()
    const pending = Promise.withResolvers<ApiCallResult<unknown>>()
    jest.mocked(apiCall).mockReturnValueOnce(pending.promise)
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    await act(() => jest.advanceTimersByTimeAsync(350))
    fireEvent.submit(screen.getByRole('form'))
    fireEvent.submit(screen.getByRole('form'))
    expect(save).not.toHaveBeenCalled()
    expect(apiCall).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(response([], false)))
    expect(save).toHaveBeenCalledTimes(1)
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('pauses once to show an unseen truncated check even without matches', async () => {
    const save = jest.fn()
    jest.mocked(apiCall).mockResolvedValueOnce(response([], true))
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    const form = screen.getByRole<HTMLFormElement>('form')
    await act(async () => form.requestSubmit())
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.truncated'])
    fireEvent.submit(form)
    expect(save).toHaveBeenCalledTimes(1)
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('does not save or show stale matches after a draft edit or scope change during submission', async () => {
    const save = jest.fn()
    const edited = Promise.withResolvers<ApiCallResult<unknown>>()
    const switched = Promise.withResolvers<ApiCallResult<unknown>>()
    jest.mocked(apiCall).mockReturnValueOnce(edited.promise).mockReturnValueOnce(switched.promise)
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    const form = screen.getByRole('form')
    fireEvent.submit(form)
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: 'PL 001-25' } })
    await act(async () => edited.resolve(response([], false)))
    expect(save).not.toHaveBeenCalled()
    fireEvent.submit(form)
    act(() => emitOrganizationScopeChanged({ organizationId: 'new-org', tenantId: 'tenant' }))
    await act(async () => switched.resolve(response([match], false)))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.errors.scopeChanged'])
    await act(async () => { fireEvent.submit(form) })
    expect(save).not.toHaveBeenCalled()
    expect(apiCall).toHaveBeenCalledTimes(2)
  })

  it('allows manual submission when the preview times out', async () => {
    const save = jest.fn()
    jest.mocked(apiCall).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    fireEvent.submit(screen.getByRole('form'))
    await act(() => jest.advanceTimersByTimeAsync(5000))
    expect(save).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.failed'])
  })

  it('submits the identifier on the first attempt after preview failure without retrying the preview', async () => {
    const save = jest.fn()
    jest.mocked(apiCall).mockRejectedValueOnce(new Error('Offline'))
    renderWithProviders(<IdentifierForm save={save} />, { dict: en })
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.failed'])
    fireEvent.submit(screen.getByRole('form'))
    expect(save).toHaveBeenCalledTimes(1)
    expect(apiCall).toHaveBeenCalledTimes(1)
  })

  it('debounces requests, discards late results and never puts entered data in the URL', async () => {
    const pending = Promise.withResolvers<ApiCallResult<unknown>>()
    jest.mocked(apiCall).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response([match], true))
    const view = renderWithProviders(<CompanyIdentifierPreview input={input} />, { dict: en })
    await act(() => jest.advanceTimersByTimeAsync(200))
    view.rerender(<CompanyIdentifierPreview input={{ ...input, value: 'PL 01' }} />)
    await act(() => jest.advanceTimersByTimeAsync(200))
    expect(apiCall).not.toHaveBeenCalled()
    await act(() => jest.advanceTimersByTimeAsync(150))
    expect(apiCall).toHaveBeenCalledWith('/api/customers/company-identifiers/duplicates', expect.objectContaining({
      method: 'POST', cache: 'no-store', body: JSON.stringify({ ...input, value: 'PL 01' }),
    }), { inheritScopedHeaders: false })
    const firstSignal = jest.mocked(apiCall).mock.calls[0][1]?.signal
    view.rerender(<CompanyIdentifierPreview input={{ ...input, companyEntityId }} />)
    expect(firstSignal?.aborted).toBe(true)
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(jest.mocked(apiCall).mock.calls[1][1]?.body).toBe(JSON.stringify({ ...input, companyEntityId }))
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.truncated'])
    await act(async () => pending.resolve(response([], false)))
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    view.unmount()
    expect(jest.mocked(apiCall).mock.calls[1][1]?.signal?.aborted).toBe(true)
  })

  it('keeps failure and truncation visible even without matches and supports retry', async () => {
    jest.mocked(apiCall).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(response([], true))
    renderWithProviders(<CompanyIdentifierPreview input={input} />, { dict: en })
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.failed'])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(en['customers.identifiers.preview.truncated'])
    expect(screen.getByRole('alert')).not.toHaveTextContent(en['customers.identifiers.preview.matches'])
  })

  it('removes previous organization matches immediately when the scope changes', async () => {
    jest.mocked(apiCall).mockResolvedValueOnce(response([match], false)).mockResolvedValueOnce(response([], false))
    renderWithProviders(<CompanyIdentifierPreview input={input} />, { dict: en })
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(screen.getByRole('alert')).toHaveTextContent(match.displayName)
    act(() => emitOrganizationScopeChanged({ organizationId: 'other', tenantId: 'tenant' }))
    expect(screen.queryByText(match.displayName)).not.toBeInTheDocument()
    await act(() => jest.advanceTimersByTimeAsync(350))
    expect(apiCall).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not send invalid, unqualified or disabled identifiers for preview', async () => {
    const view = renderWithProviders(<CompanyIdentifierEditor draft={{ ...input, country: 'US' }} onChange={jest.fn()} />)
    await act(() => jest.advanceTimersByTimeAsync(500))
    view.rerender(<CompanyIdentifierEditor draft={{ ...input, type: 'generic_tax', country: '' }} legacy onChange={jest.fn()} />)
    await act(() => jest.advanceTimersByTimeAsync(500))
    view.rerender(<CompanyIdentifierEditor draft={input} disabled onChange={jest.fn()} />)
    await act(() => jest.advanceTimersByTimeAsync(500))
    expect(apiCall).not.toHaveBeenCalled()
  })
})
