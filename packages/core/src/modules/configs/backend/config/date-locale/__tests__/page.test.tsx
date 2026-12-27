/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged, getCurrentOrganizationScope } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readApiResultOrThrow, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import DateLocaleSettingsPage from '../page'

let grantedFeatures = ['configs.date_locale.view']

jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  usePathname: () => '/backend/config/date-locale',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures } }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/crud'),
  updateCrud: jest.fn(),
}))

const payload = {
  settings: { locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone: null, firstDayOfWeek: null },
  envDefaults: {},
  updatedAt: null,
}

describe('Date locale settings page permissions and errors', () => {
  const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

  beforeAll(() => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: jest.fn() })
  })

  afterAll(() => {
    if (scrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  })

  beforeEach(() => {
    grantedFeatures = ['configs.date_locale.view']
    jest.mocked(readApiResultOrThrow).mockReset().mockResolvedValue(payload)
  })

  it('does not expose a save action to a view-only user', async () => {
    renderWithProviders(<DateLocaleSettingsPage />)
    await screen.findByText('You can view these settings but not change them.')
    expect(screen.queryByRole('button', { name: /Save settings/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('date-locale-preview').closest('[aria-disabled="true"]')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Date & time' })).toBeVisible()
  })

  it('keeps the save action available to managers', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    renderWithProviders(<DateLocaleSettingsPage />)
    expect((await screen.findAllByRole('button', { name: /Save settings/ })).length).toBeGreaterThan(0)
  })

  it.each([
    ['Formatting locale', 'locale', 'de-DE'],
    ['First day of the week', 'firstDayOfWeek', 0],
    ['Date format', 'dateFormat', 'dd.MM.yyyy'],
    ['Date and time format', 'dateTimeFormat', 'dd.MM.yyyy HH:mm'],
    ['Time format', 'timeFormat', 'HH:mm'],
  ])('only offers Automatic to reset %s and saves null', async (label, field, value) => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      ...payload,
      settings: { ...payload.settings, [field]: value },
    })
    jest.mocked(updateCrud).mockClear()
    renderWithProviders(<DateLocaleSettingsPage />)

    const trigger = await screen.findByRole('combobox', { name: (name) => name.replace(/ \*$/, '') === label })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const options = within(await screen.findByRole('listbox'))
    expect(options.queryByText(/Clear/)).not.toBeInTheDocument()
    fireEvent.keyDown(options.getByRole('option', { name: 'Automatic' }), { key: 'Enter' })

    fireEvent.click(screen.getAllByRole('button', { name: /Save settings/ })[0])
    await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
      'configs/date-locale',
      expect.objectContaining({ [field]: null }),
      expect.any(Object),
    ))
  })

  it.each([
    ['it-IT', '31 dicembre 2026'],
    ['fr-FR', '31 décembre 2026'],
  ])('previews a custom pattern in %s', async (locale, expected) => {
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      ...payload,
      settings: { ...payload.settings, locale, dateFormat: 'd MMMM yyyy', timeZone: 'UTC' },
    })
    renderWithProviders(<DateLocaleSettingsPage />)
    const preview = await screen.findByTestId('date-locale-preview')
    expect(within(preview).getByText(expected)).toBeVisible()
  })

  it('translates transport failures instead of showing browser error text and recovers on retry', async () => {
    const plDict = await import('../../../../i18n/pl.json')
    jest.mocked(readApiResultOrThrow)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(payload)
    renderWithProviders(<DateLocaleSettingsPage />, {
      locale: 'pl',
      dict: plDict.default,
    })
    expect(await screen.findByText('Nie udało się wczytać ustawień daty i godziny.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Spróbuj ponownie' }))
    expect(await screen.findByTestId('date-locale-preview')).toBeVisible()
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('translates 5xx server failures instead of showing raw server text and recovers on retry', async () => {
    const plDict = await import('../../../../i18n/pl.json')
    jest.mocked(readApiResultOrThrow)
      .mockRejectedValueOnce(new Error('Internal Server Error'))
      .mockResolvedValueOnce(payload)
    renderWithProviders(<DateLocaleSettingsPage />, {
      locale: 'pl',
      dict: plDict.default,
    })
    expect(await screen.findByText('Nie udało się wczytać ustawień daty i godziny.')).toBeInTheDocument()
    expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Spróbuj ponownie' }))
    expect(await screen.findByTestId('date-locale-preview')).toBeVisible()
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('sends version zero only until the first successful save', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    const versions: string[] = []
    const updatedAt = '2026-11-02T09:00:00.000Z'
    const save = async () => {
      versions.push(readScopedApiRequestHeaders()[OPTIMISTIC_LOCK_HEADER_NAME])
      return { ok: true, result: { ...payload, updatedAt } } as Awaited<ReturnType<typeof updateCrud>>
    }
    jest.mocked(updateCrud).mockImplementationOnce(save).mockImplementationOnce(save)
    renderWithProviders(<DateLocaleSettingsPage />)
    const submit = (await screen.findAllByRole('button', { name: /Save settings/ }))[0]
    fireEvent.click(submit)
    await waitFor(() => expect(submit).not.toBeInTheDocument())
    fireEvent.click(screen.getAllByRole('button', { name: /Save settings/ })[0])
    await waitFor(() => expect(versions).toEqual([OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION, updatedAt]))
  })

  it('ignores a delayed save from the previous tenant after switching scope', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    const originalScope = getCurrentOrganizationScope()
    const settings = { ...payload.settings, dateFormat: 'd MMMM yyyy', timeZone: 'UTC' }
    const previous = { ...payload, settings: { ...settings, locale: 'it-IT' }, updatedAt: '2026-11-02T09:00:00.000Z' }
    const current = { ...payload, settings: { ...settings, locale: 'fr-FR' }, updatedAt: '2026-11-02T10:00:00.000Z' }
    jest.mocked(readApiResultOrThrow).mockResolvedValueOnce(previous).mockResolvedValueOnce(current)
    let finishSave!: () => void
    const pending = new Promise<void>((resolve) => { finishSave = resolve })
    jest.mocked(updateCrud).mockClear().mockImplementationOnce(async () => {
      await pending
      return { ok: true, result: { ...previous, updatedAt: '2026-11-02T11:00:00.000Z' } } as Awaited<ReturnType<typeof updateCrud>>
    })
    const view = renderWithProviders(<DateLocaleSettingsPage />)
    try {
      expect(await screen.findByText('31 dicembre 2026')).toBeVisible()
      fireEvent.click(screen.getAllByRole('button', { name: /Save settings/ })[0])
      await waitFor(() => expect(updateCrud).toHaveBeenCalledTimes(1))
      await act(async () => emitOrganizationScopeChanged({ tenantId: 'other-tenant', organizationId: null }))
      expect(await screen.findByText('31 décembre 2026')).toBeVisible()
      await act(async () => finishSave())
      expect(screen.queryByText('31 dicembre 2026')).not.toBeInTheDocument()
      expect(screen.getByText('31 décembre 2026')).toBeVisible()
    } finally {
      finishSave()
      view.unmount()
      emitOrganizationScopeChanged(originalScope)
    }
  })

  it('saves on Ctrl+Enter and Meta+Enter from select and time zone fields', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(updateCrud).mockClear().mockResolvedValue({ ok: true, result: payload } as Awaited<ReturnType<typeof updateCrud>>)
    renderWithProviders(<DateLocaleSettingsPage />)

    const localeField = await screen.findByRole('combobox', { name: (name) => name.replace(/ \*$/, '') === 'Formatting locale' })
    fireEvent.keyDown(localeField, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(updateCrud).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Save settings/ })[0]).not.toBeDisabled())

    const timeZoneField = screen.getByRole('combobox', { name: (name) => name.replace(/ \*$/, '') === 'Time zone' })
    fireEvent.focus(timeZoneField)
    fireEvent.change(timeZoneField, { target: { value: 'New York' } })
    fireEvent.keyDown(timeZoneField, { key: 'ArrowDown' })
    fireEvent.keyDown(timeZoneField, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(updateCrud).toHaveBeenCalledTimes(2))
    expect(updateCrud).toHaveBeenLastCalledWith(
      'configs/date-locale',
      expect.objectContaining({ timeZone: 'America/New_York' }),
      expect.any(Object),
    )
  })

  it('explains a missing env default clearly even when a tenant time zone is configured', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      ...payload,
      settings: { ...payload.settings, timeZone: 'Europe/Warsaw' },
    })
    renderWithProviders(<DateLocaleSettingsPage />)

    expect(await screen.findByText(/no environment default/)).toBeInTheDocument()
    expect(screen.queryByText(/nothing configured/)).not.toBeInTheDocument()
  })

  it('renders grammatical Polish inheritance hint without colon or accusative slip', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    const plDict = await import('../../../../i18n/pl.json')
    renderWithProviders(<DateLocaleSettingsPage />, {
      locale: 'pl',
      dict: plDict.default,
    })

    expect(
      await screen.findByText(
        'Tryb automatyczny używa strefy czasowej urządzenia każdego użytkownika (brak domyślnego ustawienia środowiska).',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/używa:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/strefę czasową urządzenia/)).not.toBeInTheDocument()
  })
})
