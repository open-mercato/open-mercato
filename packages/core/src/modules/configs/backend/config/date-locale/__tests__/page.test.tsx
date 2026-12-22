/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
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

  it('translates transport failures instead of showing browser error text', async () => {
    jest.mocked(readApiResultOrThrow).mockRejectedValue(new TypeError('Failed to fetch'))
    renderWithProviders(<DateLocaleSettingsPage />, {
      locale: 'pl',
      dict: { 'configs.dateLocale.errors.load': 'Nie udało się załadować ustawień daty i czasu.' },
    })
    expect(await screen.findByText('Nie udało się załadować ustawień daty i czasu.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
  })

  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Cmd+Enter', { metaKey: true }],
  ])('submits on %s from a focused field for managers', async (_name, modifiers) => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(updateCrud).mockClear().mockResolvedValue({ ok: true, result: {} } as Awaited<ReturnType<typeof updateCrud>>)
    renderWithProviders(<DateLocaleSettingsPage />)

    const trigger = await screen.findByRole('combobox', { name: /Formatting locale/ })
    fireEvent.keyDown(trigger, { key: 'Enter', ...modifiers })

    await waitFor(() => expect(updateCrud).toHaveBeenCalledTimes(1))
  })

  it('does not submit on Ctrl+Enter while composing or for view-only users', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(updateCrud).mockClear()
    const { unmount } = renderWithProviders(<DateLocaleSettingsPage />)

    const trigger = await screen.findByRole('combobox', { name: /Formatting locale/ })
    fireEvent.keyDown(trigger, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(updateCrud).not.toHaveBeenCalled()
    unmount()

    grantedFeatures = ['configs.date_locale.view']
    renderWithProviders(<DateLocaleSettingsPage />)
    await screen.findByText('You can view these settings but not change them.')
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Formatting locale/ }), { key: 'Enter', ctrlKey: true })
    expect(updateCrud).not.toHaveBeenCalled()
  })

  it('clarifies that no deployment default is configured even when a tenant time zone is saved', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      ...payload,
      settings: { ...payload.settings, timeZone: 'Europe/Warsaw' },
    })
    renderWithProviders(<DateLocaleSettingsPage />)

    expect(await screen.findByText(/Automatic uses each viewer’s device time zone \(no deployment default\)\./)).toBeInTheDocument()
    expect(screen.queryByText(/nothing configured/)).not.toBeInTheDocument()
  })

  it('matches time zones with spaces in place of underscores', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    renderWithProviders(<DateLocaleSettingsPage />)

    const picker = await screen.findByRole('combobox', { name: 'Time zone' })
    fireEvent.focus(picker)
    fireEvent.change(picker, { target: { value: 'New York' } })
    expect(await screen.findByRole('option', { name: 'America/New_York' })).toBeInTheDocument()
  })

  it('formats date option samples in the configured formatting locale', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      ...payload,
      settings: { ...payload.settings, locale: 'pl-PL', timeZone: 'UTC' },
    })
    renderWithProviders(<DateLocaleSettingsPage />, { locale: 'en' })

    const trigger = await screen.findByRole('combobox', { name: (name) => name.replace(/ \*$/, '') === 'Date format' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const options = within(await screen.findByRole('listbox'))
    expect(options.getByRole('option', { name: /31 gru 2026/ })).toBeInTheDocument()
  })

  it('saves a space-typed time zone directly on Ctrl+Enter without clicking an option', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(updateCrud).mockClear().mockResolvedValue({ ok: true, result: {} } as Awaited<ReturnType<typeof updateCrud>>)
    renderWithProviders(<DateLocaleSettingsPage />)

    const picker = await screen.findByRole('combobox', { name: 'Time zone' })
    fireEvent.focus(picker)
    fireEvent.change(picker, { target: { value: 'America/New York' } })
    fireEvent.keyDown(picker, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
      'configs/date-locale',
      expect.objectContaining({ timeZone: 'America/New_York' }),
      expect.any(Object),
    ))
  })

  it('rejects an invalid time zone draft on Ctrl+Enter without saving the previous value', async () => {
    grantedFeatures = ['configs.date_locale.view', 'configs.date_locale.manage']
    jest.mocked(updateCrud).mockClear()
    renderWithProviders(<DateLocaleSettingsPage />)

    const picker = await screen.findByRole('combobox', { name: 'Time zone' })
    fireEvent.focus(picker)
    fireEvent.change(picker, { target: { value: 'Mars/Olympus' } })
    fireEvent.keyDown(picker, { key: 'Enter', ctrlKey: true })

    expect(await screen.findByText('Choose a time zone from the list, for example Europe/Warsaw.')).toBeInTheDocument()
    expect(updateCrud).not.toHaveBeenCalled()
  })
})
