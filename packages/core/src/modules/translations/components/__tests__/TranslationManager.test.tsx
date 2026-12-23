/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { QueryClient } from '@tanstack/react-query'
import polishTranslations from '../../i18n/pl.json'
import { BACKEND_MUTATION_ERROR_EVENT, type BackendMutationErrorEventDetail } from '@open-mercato/ui/backend/injection/mutationEvents'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerTranslatableFields } from '@open-mercato/shared/lib/localization/translatable-fields'
import { TranslationManager, LocaleManager } from '../TranslationManager'
import translatableFields from '../../../catalog/translations'

const apiCallMock = jest.fn()
const withScopedApiRequestHeadersMock = jest.fn(
  async (_headers: unknown, operation: () => Promise<unknown>) => operation(),
)
const buildOptimisticLockHeaderMock = jest.fn((updatedAt?: string) => ({
  'x-om-ext-optimistic-lock-expected-updated-at': updatedAt ?? '',
}))
const runMutationMock = jest.fn(
  async ({ operation, onSuccess }: { operation: () => Promise<unknown>; onSuccess?: () => Promise<void> }) => {
    const result = await operation()
    await onSuccess?.()
    return result
  },
)
const retryLastMutationMock = jest.fn(async () => true)
const flashMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  withScopedApiRequestHeaders: (...args: [unknown, () => Promise<unknown>]) =>
    withScopedApiRequestHeadersMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/optimisticLock'),
  buildOptimisticLockHeader: (...args: [string | undefined]) => buildOptimisticLockHeaderMock(...args),
}))

const showRecordConflictMock = jest.fn<void, [{ onRefresh: () => void }]>()
const surfaceRecordConflictMock = jest.fn((..._args: unknown[]) => false)

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  showRecordConflict: (entry: { onRefresh: () => void }) => showRecordConflictMock(entry),
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...args),
}))

let mockUseRealGuard = false
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: async () => ({ ok: true }) }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: (options: unknown) => mockUseRealGuard
    ? jest.requireActual('@open-mercato/ui/backend/injection/useGuardedMutation').useGuardedMutation(options)
    : ({
    runMutation: runMutationMock,
    retryLastMutation: retryLastMutationMock,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

const mockInvalidateCustomFieldDefs = jest.fn(async () => undefined)

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefs: () => ({ data: [], isLoading: false }),
  invalidateCustomFieldDefs: (...args: unknown[]) => mockInvalidateCustomFieldDefs(...args),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

const mockPickerCallbacks = new Map<string, (value: string) => void>()

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  ComboboxInput: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string
    onChange: (value: string) => void
    placeholder?: string
  }) => {
    if (placeholder) mockPickerCallbacks.set(placeholder, onChange)
    return <input
      aria-label="combobox"
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => onChange(value)}
    />
  },
}))

beforeEach(() => {
  jest.clearAllMocks()
  apiCallMock.mockImplementation(
    async (url: string, init?: { method?: string; body?: string }) => {
      if (!init?.method) {
        if (url === '/api/translations/locales') {
          return { ok: true, result: { locales: ['en', 'de'], servable: ['en', 'de'] } }
        }
        // entity-translation GET
        return {
          ok: true,
          result: {
            entityType: 'catalog:product',
            entityId: 'rec-1',
            translations: {},
            updatedAt: '2026-01-02T00:00:00Z',
          },
        }
      }
      // mutating writes (PUT)
      const parsed = init.body ? JSON.parse(init.body) : {}
      return { ok: true, result: { locales: parsed.locales ?? [] } }
    },
  )
})

describe('TranslationManager guarded mutations (#3316)', () => {
  it.each([
    [{ en: { name: 'Original' }, de: { name: 'Schuh' }, it: { hidden: null } }, false, 'PUT', { de: { name: 'Schuh' }, it: { hidden: null } }],
    [{ en: { name: 'Original' } }, false, 'DELETE', undefined],
    [{ en: { name: 'Original' } }, true, 'PUT', {}],
  ] as const)('clears persisted fields with an editor precondition', async (translations, hasHiddenFields, method, body) => {
    const defaultImpl = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url, init) => {
      if (!init?.method && url.startsWith('/api/translations/catalog')) {
        return { ok: true, result: { translations, editorVersion: 'original-version', hasHiddenFields } }
      }
      return defaultImpl?.(url, init)
    })
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1"
      baseValues={{ name: 'Name' }} translatableFields={['name']} />)
    const input = await screen.findByDisplayValue('Original')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('translations-save'))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Translations removed', 'success'))
    const write = apiCallMock.mock.calls.find(([, init]) => init?.method === method)?.[1]
    expect(write.headers['x-om-translation-editor-version']).toBe('original-version')
    expect(write.body).toBe(body === undefined ? undefined : JSON.stringify(body))
  })

  it('keeps the original version when a background refetch observes a new revision while editing', async () => {
    let version = 'initial'
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const fallback = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url, init) => {
      if (!init?.method && url.startsWith('/api/translations/catalog')) {
        return { ok: true, result: { translations: { en: { name: version } }, editorVersion: version } }
      }
      return fallback?.(url, init)
    })
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1"
      baseValues={{ name: 'Name' }} translatableFields={['name']} />, { queryClient })
    const input = await screen.findByDisplayValue('initial')
    fireEvent.change(input, { target: { value: '' } })
    version = 'later'
    await act(() => queryClient.refetchQueries({ queryKey: ['entity-translation'] }))
    expect(input).toHaveValue('')
    fireEvent.click(screen.getByTestId('translations-save'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/translations/catalog%3Aproduct/rec-1',
      expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({
        'x-om-translation-editor-version': 'initial',
      }) })))
  })

  it.each(['PUT', 'DELETE'])('recovers the editor version when the first read after a successful %s fails', async (firstMethod) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let version = 'initial'
    let name = 'Original'
    let failNextRead = false
    const attempts: Array<[string, string]> = []
    const fallback = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url, init) => {
      if (!url.startsWith('/api/translations/catalog')) return fallback?.(url, init)
      if (!init?.method) {
        if (failNextRead) { failNextRead = false; throw new Error('Read unavailable') }
        return name ? { ok: true, result: { translations: { en: { name } }, editorVersion: version } }
          : { ok: false, response: new Response(null, { status: 404 }) }
      }
      const submittedVersion = init.headers['x-om-translation-editor-version']
      attempts.push([init.method, submittedVersion])
      if (submittedVersion !== version) throw new Error('Stale editor version')
      name = init.method === 'DELETE' ? '' : JSON.parse(init.body).en.name
      version = name ? 'updated' : 'absent'
      failNextRead = attempts.length === 1
      return { ok: true }
    })
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1"
      translatableFields={['name']} />, { queryClient })
    const input = await screen.findByDisplayValue('Original')
    fireEvent.change(input, { target: { value: firstMethod === 'DELETE' ? '' : 'First edit' } })
    fireEvent.click(screen.getByTestId('translations-save'))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    const recovered = await screen.findByRole('textbox')
    expect(recovered).toHaveValue(name)
    fireEvent.change(recovered, { target: { value: 'Next edit' } })
    fireEvent.click(screen.getByTestId('translations-save'))
    await waitFor(() => expect(attempts).toEqual([[firstMethod, 'initial'], ['PUT', firstMethod === 'DELETE' ? 'absent' : 'updated']]))
    expect(name).toBe('Next edit')
  })

  it('refreshes the draft version after a transient error is retried by the guarded hook', async () => {
    mockUseRealGuard = true
    let retry: BackendMutationErrorEventDetail['retryMutation']
    const captureRetry = (event: Event) => { retry = (event as CustomEvent<BackendMutationErrorEventDetail>).detail.retryMutation }
    window.addEventListener(BACKEND_MUTATION_ERROR_EVENT, captureRetry)
    try {
      let version = 1
      let saved = 'Initial'
      const attempts: string[] = []
      const fallback = apiCallMock.getMockImplementation()
      apiCallMock.mockImplementation(async (url, init) => {
        if (!url.startsWith('/api/translations/catalog')) return fallback?.(url, init)
        if (!init?.method) return { ok: true, result: { translations: { en: { name: saved } }, editorVersion: String(version) } }
        attempts.push(init.headers['x-om-translation-editor-version'])
        if (attempts.length === 1) throw new Error('Temporarily unavailable')
        if (attempts.at(-1) !== String(version)) throw new Error('Stale editor version')
        saved = JSON.parse(init.body).en.name
        version += 1
        return { ok: true }
      })
      renderEmbeddedProductEditor()
      const input = await screen.findByDisplayValue('Initial')
      fireEvent.change(input, { target: { value: 'First edit' } })
      fireEvent.click(screen.getByTestId('translations-save'))
      await waitFor(() => expect(retry).toEqual(expect.any(Function)))
      await act(async () => { expect(await retry?.()).toBe(true) })
      await waitFor(() => expect(screen.getByTestId('translations-save')).toBeDisabled())
      fireEvent.change(input, { target: { value: 'Second edit' } })
      fireEvent.click(screen.getByTestId('translations-save'))
      await waitFor(() => expect(saved).toBe('Second edit'))
      expect(attempts).toEqual(['1', '1', '2'])
    } finally {
      window.removeEventListener(BACKEND_MUTATION_ERROR_EVENT, captureRetry)
      mockUseRealGuard = false
    }
  })

  it.each(['Select an entity', 'Search records...'])('keeps a pending removal when %s reconfirms its current selection on blur', async (picker) => {
    const fallback = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url, init) => {
      if (!init?.method && url.startsWith('/api/translations/catalog')) {
        return { ok: true, result: { translations: { en: { name: 'Original' } }, editorVersion: 'original' } }
      }
      return fallback?.(url, init)
    })
    renderWithProviders(<TranslationManager translatableFields={['name']} />)
    const entityPicker = screen.getByPlaceholderText('Select an entity')
    const confirmEntity = mockPickerCallbacks.get('Select an entity')!
    fireEvent.change(entityPicker, { target: { value: 'catalog:product' } })
    const recordPicker = screen.getByPlaceholderText('Search records...')
    const confirmRecord = mockPickerCallbacks.get('Search records...')!
    fireEvent.change(recordPicker, { target: { value: 'rec-1' } })
    const input = await screen.findByDisplayValue('Original')
    fireEvent.change(input, { target: { value: '' } })
    // The blur timer can retain the callback from before selection committed.
    act(() => picker === 'Select an entity' ? confirmEntity('catalog:product') : confirmRecord('rec-1'))
    expect(screen.getByPlaceholderText('Search records...')).toHaveValue('rec-1')
    expect(screen.getByTestId('translations-save')).toBeEnabled()
    expect(input).toHaveValue('')
  })

  it('keeps an untouched empty form from writing', async () => {
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1"
      baseValues={{ name: 'Name' }} translatableFields={['name']} />)
    await screen.findByRole('textbox')
    expect(screen.getByTestId('translations-save')).toBeDisabled()
    fireEvent.click(screen.getByTestId('translations-save'))
    expect(runMutationMock).not.toHaveBeenCalled()
  })

  it('routes the entity-translation save through useGuardedMutation, not a raw mutation', async () => {
    renderWithProviders(
      <TranslationManager
        mode="embedded"
        entityType="catalog:product"
        recordId="rec-1"
        baseValues={{ name: 'Base name' }}
        translatableFields={['name']}
      />,
    )

    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'Nazwa testowa' } })

    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(1))

    const runInput = runMutationMock.mock.calls[0][0] as {
      context: { retryLastMutation: () => Promise<boolean> }
      mutationPayload?: Record<string, unknown>
    }
    expect(runInput.context).toMatchObject({ entityType: 'catalog:product', recordId: 'rec-1' })
    // the conflict-resolution retry handle MUST be carried in the injection context
    expect(await runInput.context.retryLastMutation()).toBe(true)
    expect(retryLastMutationMock).toHaveBeenCalledTimes(1)
    expect(runInput.mutationPayload).toEqual({ en: { name: 'Nazwa testowa' } })

    // optimistic-lock header is still built + applied on the guarded write
    await waitFor(() =>
      expect(buildOptimisticLockHeaderMock).toHaveBeenCalledWith('2026-01-02T00:00:00Z'),
    )
    expect(withScopedApiRequestHeadersMock).toHaveBeenCalled()
    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/translations/catalog%3Aproduct/rec-1',
      expect.objectContaining({ method: 'PUT' }),
    )

    // flash behavior preserved
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Translations saved', 'success'))
  })

  function renderEmbeddedProductEditor() {
    renderWithProviders(
      <TranslationManager
        mode="embedded"
        entityType="catalog:product"
        recordId="rec-1"
        baseValues={{ name: 'Base name' }}
        translatableFields={['name']}
      />,
    )
  }

  it('checks the opening scope again immediately before sending a guarded save', async () => {
    document.cookie = 'om_selected_org=original-organization; path=/'
    runMutationMock.mockImplementationOnce(async ({ operation }) => {
      document.cookie = 'om_selected_org=__all__; path=/'
      return operation()
    })
    try {
      renderEmbeddedProductEditor()
      const input = await screen.findByRole('textbox')
      fireEvent.change(input, { target: { value: 'Old-scope draft' } })
      fireEvent.click(screen.getByTestId('translations-save'))

      await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
        'The organization selection changed. Close and reopen the translation editor to continue.',
        'error',
      ))
      expect(apiCallMock).not.toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ method: 'PUT' }),
      )
      expect(input).toHaveValue('Old-scope draft')

      document.cookie = 'om_selected_org=original-organization; path=/'
      fireEvent.click(screen.getByTestId('translations-save'))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Translations saved', 'success'))
    } finally {
      document.cookie = 'om_selected_org=; Max-Age=0; path=/'
    }
  })

  it.each([
    ['tenant-only switch', 'om_selected_tenant', '=original-tenant', '=other-tenant'],
    ['blank organization selection', 'om_selected_org', '=; Max-Age=0', '='],
  ])('blocks a %s before save preflight and retry', async (_scenario, cookie, initial, changed) => {
    document.cookie = `${cookie}${initial}; path=/`
    try {
      failTranslationSaveWith(400, { error: 'Initial save rejected' })
      renderEmbeddedProductEditor()
      const input = await screen.findByRole('textbox')
      fireEvent.change(input, { target: { value: 'Original draft' } })
      fireEvent.click(screen.getByTestId('translations-save'))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Initial save rejected', 'error'))
      const { context } = runMutationMock.mock.calls[0][0] as {
        context: { retryLastMutation: () => Promise<boolean> }
      }
      runMutationMock.mockClear()
      flashMock.mockClear()

      document.cookie = `${cookie}${changed}; path=/`
      expect(await context.retryLastMutation()).toBe(false)
      expect(retryLastMutationMock).not.toHaveBeenCalled()
      expect(flashMock).toHaveBeenCalledWith(
        'The organization selection changed. Close and reopen the translation editor to continue.',
        'error',
      )
      flashMock.mockClear()

      fireEvent.click(screen.getByTestId('translations-save'))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
        'The organization selection changed. Close and reopen the translation editor to continue.',
        'error',
      ))
      expect(runMutationMock).not.toHaveBeenCalled()
    } finally {
      document.cookie = `${cookie}=; Max-Age=0; path=/`
    }
  })

  it('refuses to refill the old translation cache after a tenant-only switch', async () => {
    document.cookie = 'om_selected_tenant=original-tenant; path=/'
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const translationKey = ['entity-translation', 'catalog:product', 'rec-1']
    const endpoint = '/api/translations/catalog%3Aproduct/rec-1'
    const editor = (
      <TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1" translatableFields={['name']} />
    )
    try {
      const openEditor = renderWithProviders(editor, { queryClient })
      expect(await screen.findByRole('textbox')).toBeVisible()
      apiCallMock.mockClear()

      document.cookie = 'om_selected_tenant=other-tenant; path=/'
      await act(() => queryClient.refetchQueries({ queryKey: translationKey }))
      expect(await screen.findByText(
        'The organization selection changed. Close and reopen the translation editor to continue.',
      )).toBeVisible()
      expect(apiCallMock).not.toHaveBeenCalledWith(endpoint)

      openEditor.unmount()
      renderWithProviders(editor, { queryClient })
      expect(await screen.findByRole('textbox')).toBeVisible()
      expect(apiCallMock).toHaveBeenCalledWith(endpoint)
      expect(queryClient.getQueriesData({ queryKey: translationKey })).toHaveLength(2)
    } finally {
      document.cookie = 'om_selected_tenant=; Max-Age=0; path=/'
    }
  })

  function failTranslationSaveWith(status: number, body: Record<string, unknown>) {
    const defaultImplementation = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PUT' && url.startsWith('/api/translations/catalog')) {
        return { ok: false, status, result: body, response: new Response(JSON.stringify(body), { status }) }
      }
      return defaultImplementation?.(url, init)
    })
  }

  it('hands a 409 optimistic-lock conflict to the shared conflict surface with a draft-preserving refresh callback', async () => {
    let serverName = 'Initial'
    let serverDescription = 'Original description'
    let version = 'v1'
    let conflictOnce = true
    const fallback = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (!url.startsWith('/api/translations/catalog')) return fallback?.(url, init)
      if (!init?.method) {
        return {
          ok: true,
          result: {
            translations: { en: { name: serverName, description: serverDescription } },
            updatedAt: version === 'v1' ? '2026-01-02T00:00:00Z' : '2026-01-03T00:00:00Z',
            editorVersion: version,
          },
        }
      }
      if (init.method === 'PUT' && conflictOnce) {
        conflictOnce = false
        serverName = 'Other edit'
        serverDescription = 'Updated on server'
        version = 'v2'
        return {
          ok: false,
          status: 409,
          result: {
            error: 'Record modified',
            code: 'optimistic_lock_conflict',
            currentUpdatedAt: '2026-01-03T00:00:00Z',
            expectedUpdatedAt: '2026-01-02T00:00:00Z',
          },
          response: new Response(JSON.stringify({
            error: 'Record modified',
            code: 'optimistic_lock_conflict',
            currentUpdatedAt: '2026-01-03T00:00:00Z',
            expectedUpdatedAt: '2026-01-02T00:00:00Z',
          }), { status: 409 }),
        }
      }
      return { ok: true, result: {} }
    })
    surfaceRecordConflictMock.mockReturnValueOnce(true)
    renderWithProviders(
      <TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1" translatableFields={['name', 'description']} />,
    )

    const nameInput = await screen.findByDisplayValue('Initial')
    fireEvent.change(nameInput, { target: { value: 'Nazwa testowa' } })
    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(surfaceRecordConflictMock).toHaveBeenCalledTimes(1))
    const [error, , options] = surfaceRecordConflictMock.mock.calls[0] as [
      Record<string, unknown>,
      unknown,
      { onRefresh?: () => void },
    ]
    expect(error).toMatchObject({ status: 409, code: 'optimistic_lock_conflict' })
    expect(options?.onRefresh).toEqual(expect.any(Function))
    expect(flashMock).not.toHaveBeenCalledWith(expect.anything(), 'error')

    await act(async () => { options.onRefresh?.() })
    expect(await screen.findByDisplayValue('Updated on server')).toBeInTheDocument()
    expect(nameInput).toHaveValue('Nazwa testowa')
  })

  it('flashes saved rather than removed when clearing one field while editing another', async () => {
    const fallback = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (!init?.method && url.startsWith('/api/translations/catalog')) {
        return {
          ok: true,
          result: {
            translations: { en: { name: 'Initial', description: 'Keep or clear' } },
            editorVersion: 'v1',
          },
        }
      }
      return fallback?.(url, init)
    })
    renderWithProviders(
      <TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1" translatableFields={['name', 'description']} />,
    )
    const nameInput = await screen.findByDisplayValue('Initial')
    const descInput = screen.getByDisplayValue('Keep or clear')
    fireEvent.change(nameInput, { target: { value: 'Updated' } })
    fireEvent.change(descInput, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Translations saved', 'success'))
  })

  it('refreshes a first-save conflict and keeps the draft alongside untouched server fields', async () => {
    let saved = false
    const fallback = apiCallMock.getMockImplementation()
    const attempts: Array<{ headers: Record<string, string>; body: string }> = []
    apiCallMock.mockImplementation(async (url, init) => {
      if (!url.startsWith('/api/translations/catalog')) return fallback?.(url, init)
      if (init?.method === 'PUT') {
        attempts.push(init)
        if (attempts.length > 1) return { ok: true }
        saved = true
        return { ok: false, response: new Response(JSON.stringify({
          code: 'translation_editor_conflict', error: 'Translations changed',
        }), { status: 409 }) }
      }
      return saved
        ? { ok: true, result: { translations: { en: { name: 'Other edit', description: 'Keep me' } }, editorVersion: 'winner' } }
        : { ok: false, response: new Response(null, { status: 404 }) }
    })
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1"
      translatableFields={['name', 'description']} />)
    const input = await screen.findByRole('textbox', { name: /name/i })
    fireEvent.change(input, { target: { value: 'My draft' } })
    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(showRecordConflictMock).toHaveBeenCalled())
    expect(attempts[0].headers['x-om-translation-editor-version']).toBe('absent')
    await act(async () => showRecordConflictMock.mock.lastCall?.[0].onRefresh())
    expect(await screen.findByDisplayValue('Keep me')).toBeInTheDocument()
    expect(input).toHaveValue('My draft')
    fireEvent.click(screen.getByTestId('translations-save'))
    await waitFor(() => expect(attempts).toHaveLength(2))
    expect(attempts[1].headers['x-om-translation-editor-version']).toBe('winner')
    expect(JSON.parse(attempts[1].body)).toEqual({ en: { name: 'My draft', description: 'Keep me' } })
  })

  it('shows the server rejection message instead of a generic save failure', async () => {
    failTranslationSaveWith(400, { error: 'Invalid payload.', code: 'unregistered_translation_field' })
    renderEmbeddedProductEditor()

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Nazwa testowa' } })
    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Invalid payload.', 'error'))
  })

  it('serializes same-tick Save clicks and keyboard submission until the saved version reloads', async () => {
    const original = apiCallMock.getMockImplementation()
    let releaseWrite: (() => void) | undefined
    const write = new Promise<void>((resolve) => { releaseWrite = resolve })
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PUT') {
        await write
        return { ok: true, result: {} }
      }
      return original?.(url, init)
    })
    renderEmbeddedProductEditor()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Translated name' } })
    const save = screen.getByTestId('translations-save')
    act(() => {
      fireEvent.click(save)
      fireEvent.click(save)
      fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })
    })
    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(1))
    await act(async () => { releaseWrite?.() })
    await waitFor(() => expect(save).toHaveTextContent('Save translations'))
    expect(save).toBeDisabled()
    fireEvent.click(save)
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })
    expect(runMutationMock).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Another translation' } })
    fireEvent.click(save)
    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(2))
  })

  it('blocks writes after a failed translation load and recovers through Retry', async () => {
    const original = apiCallMock.getMockImplementation()
    let loadFails = true
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (!init?.method && url.startsWith('/api/translations/catalog') && loadFails) {
        return { ok: false, response: new Response('{}', { status: 503 }) }
      }
      return original?.(url, init)
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<TranslationManager mode="embedded" entityType="catalog:product" recordId="rec-1" translatableFields={['name']} />, { queryClient })
    expect(await screen.findByText('Failed to load translations')).toBeVisible()
    expect(screen.getByTestId('translations-save')).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })
    expect(runMutationMock).not.toHaveBeenCalled()
    loadFails = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('textbox')).toBeVisible()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Recovered translation' } })
    await waitFor(() => expect(screen.getByTestId('translations-save')).not.toBeDisabled())
  })

  it('localizes built-in property captions in Polish without translating stored values', async () => {
    renderWithProviders(
      <TranslationManager mode="embedded" entityType="entities:custom_field_def" recordId="field-1" baseValues={{ label: 'Custom caption', description: 'Custom help' }} translatableFields={['label', 'description']} />,
      { locale: 'pl', dict: polishTranslations },
    )
    expect(await screen.findByRole('cell', { name: 'Etykieta', exact: true })).toBeVisible()
    expect(screen.getByRole('cell', { name: 'Opis', exact: true })).toBeVisible()
    expect(screen.getByText('Custom caption')).toBeVisible()
    expect(screen.getByText('Custom help')).toBeVisible()
  })

  it('names each translation input after its field and the active target locale (#10517)', async () => {
    renderWithProviders(
      <TranslationManager mode="embedded" compact entityType="entities:custom_field_def" recordId="field-1" baseValues={{ label: 'Custom caption', description: 'Custom help', 'options.new.label': 'New status' }} translatableFields={['label', 'description', 'options.new.label']} />,
    )
    expect(await screen.findByRole('textbox', { name: 'Label translation (EN)', exact: true })).toHaveAttribute('placeholder', 'Custom caption')
    expect(screen.getByRole('textbox', { name: 'Description translation (EN)', exact: true })).toHaveAttribute('placeholder', 'Custom help')
    expect(screen.getAllByRole('textbox')).toHaveLength(3)
    for (const textbox of screen.getAllByRole('textbox')) {
      expect(textbox).toHaveAccessibleName(/translation \(EN\)$/)
    }

    fireEvent.click(screen.getByRole('tab', { name: 'DE' }))
    expect(await screen.findByRole('textbox', { name: 'Label translation (DE)', exact: true })).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'Label translation (EN)', exact: true })).toBeNull()
  })

  it('refreshes loaded field definitions after a field translation is saved', async () => {
    renderWithProviders(
      <TranslationManager mode="embedded" entityType="entities:custom_field_def" recordId="customers:customer_person_profile:nickname" baseValues={{ label: 'Nickname' }} translatableFields={['label']} />,
    )
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Pseudonim' } })
    await waitFor(() => expect(screen.getByTestId('translations-save')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('translations-save'))

    await waitFor(() => expect(mockInvalidateCustomFieldDefs).toHaveBeenCalledWith(
      expect.anything(), 'customers:customer_person_profile',
    ))
  })

  it('localizes the translation input names in Polish', async () => {
    renderWithProviders(
      <TranslationManager mode="embedded" entityType="entities:custom_field_def" recordId="field-1" baseValues={{ label: 'Custom caption' }} translatableFields={['label']} />,
      { locale: 'pl', dict: polishTranslations },
    )
    expect(await screen.findByRole('textbox', { name: 'Etykieta: tłumaczenie (EN)', exact: true })).toBeVisible()
  })

})

describe('LocaleManager guarded mutations (#3316)', () => {
  it('routes the supported-locales save through useGuardedMutation, not a raw mutation', async () => {
    renderWithProviders(<LocaleManager />)

    await screen.findByRole('button', { name: 'Add' })

    // click a locale remove "X" button -> removeLocale -> guarded save.
    // German, not English: the default locale is always served, so its remove
    // control is deliberately disabled.
    fireEvent.click(screen.getByRole('button', { name: 'Remove German' }))

    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(1))

    const runInput = runMutationMock.mock.calls[0][0] as {
      context: Record<string, unknown>
      mutationPayload?: Record<string, unknown>
    }
    expect(runInput.context.retryLastMutation).toBe(retryLastMutationMock)
    expect(runInput.mutationPayload).toEqual({ locales: ['en'] })
    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/translations/locales',
      expect.objectContaining({ method: 'PUT' }),
    )

    // flash behavior preserved
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Locales updated', 'success'))
  })
})

describe('TranslationManager standalone record loading for option schema templates', () => {
  const templateId = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    registerTranslatableFields(translatableFields)
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method) return { ok: true, result: {} }
      if (url === '/api/translations/locales') {
        return { ok: true, result: { locales: ['en', 'de'], servable: ['en', 'de'] } }
      }
      if (url.startsWith('/api/catalog/option-schemas?')) {
        return {
          ok: true,
          result: {
            items: [
              {
                id: templateId,
                name: 'Apparel options',
                schema: {
                  options: [
                    { code: 'color', label: 'Color', choices: [{ code: 'red', label: 'Red' }] },
                  ],
                },
              },
            ],
          },
        }
      }
      return { ok: true, result: { entityType: 'catalog:catalog_option_schema_template', entityId: templateId, translations: {} } }
    })
  })

  it('loads the record from the registered list route and renders option and choice rows with base values', async () => {
    renderWithProviders(
      <TranslationManager entityType="catalog:catalog_option_schema_template" recordId={templateId} />,
    )

    expect(await screen.findByText('Color › Red')).toBeTruthy()
    expect(screen.getAllByText('Color')).toHaveLength(2)
    expect(screen.getByText('Red')).toBeTruthy()

    const requestedUrls = apiCallMock.mock.calls.map((call) => String(call[0]))
    expect(requestedUrls.some((url) => url.startsWith(`/api/catalog/option-schemas?id=${templateId}`))).toBe(true)
    expect(requestedUrls.some((url) => url.includes('option-schema-templates'))).toBe(false)
  })
})
