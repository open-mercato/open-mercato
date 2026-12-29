/**
 * @jest-environment jsdom
 */
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import ProfileTimeZonePage from '../page'

jest.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/backend/profile/time-zone',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/crud'),
  updateCrud: jest.fn(),
}))

const router = { refresh: jest.fn() }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ timezone: 'Europe/Warsaw', updatedAt: null })
  jest.mocked(updateCrud).mockResolvedValue({ ok: true, result: { updatedAt: '2026-11-22T06:00:00Z' } } as Awaited<ReturnType<typeof updateCrud>>)
})

async function typeAndSave(text: string) {
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.focus(picker)
  fireEvent.change(picker, { target: { value: text } })
  fireEvent.blur(picker)
  fireEvent.click(screen.getAllByRole('button', { name: 'Save time zone' })[0])
}

test('saves a supported time zone typed without selecting a suggestion', async () => {
  await typeAndSave(' asia/tokyo ')
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: 'Asia/Tokyo' }, expect.anything(),
  ))
  expect(flash).toHaveBeenCalledWith('Time zone saved.', 'success')
})

test('asks for a valid selection before saving unmatched text', async () => {
  await typeAndSave('Asia/Tok')
  const picker = screen.getByRole('combobox', { name: 'Time zone' })
  await waitFor(() => expect(picker).toHaveAttribute('aria-invalid', 'true'))
  expect(picker).toHaveAccessibleDescription('Choose a time zone from the list.')
  expect(updateCrud).not.toHaveBeenCalled()
  expect(flash).not.toHaveBeenCalledWith('Time zone saved.', 'success')

  fireEvent.change(picker, { target: { value: 'Asia/Tokyo' } })
  fireEvent.click(await screen.findByRole('option', { name: 'Asia/Tokyo' }))
  fireEvent.click(screen.getAllByRole('button', { name: 'Save time zone' })[0])
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: 'Asia/Tokyo' }, expect.anything(),
  ))
})

test('clears the personal time zone when the picker is cleared', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Clear value' }))
  fireEvent.click(screen.getAllByRole('button', { name: 'Save time zone' })[0])
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: null }, expect.anything(),
  ))
})


test.each([
  [null, 'Organization default'],
  ['America/New_York', 'America/New_York'],
])('saves the displayed %s after an invalid draft reverts on blur', async (timezone, displayed) => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ timezone, updatedAt: null })
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.focus(picker)
  fireEvent.change(picker, { target: { value: 'Mars/Invalid' } })
  fireEvent.blur(picker)
  await waitFor(() => expect(picker).toHaveValue(displayed))
  fireEvent.click(screen.getAllByRole('button', { name: 'Save time zone' })[0])
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone }, expect.anything(),
  ))
  expect(picker).not.toHaveAttribute('aria-invalid', 'true')
})

test('saves on Ctrl+Enter and Meta+Enter from the time zone field', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.keyDown(picker, { key: 'Enter', ctrlKey: true })
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: 'Europe/Warsaw' }, expect.anything(),
  ))
  const refreshedPicker = await screen.findByRole('combobox', { name: 'Time zone' })
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Save time zone' })[0]).not.toBeDisabled())

  fireEvent.keyDown(refreshedPicker, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(updateCrud).toHaveBeenCalledTimes(2))
})

test('matches a typed time zone with spaces instead of underscores', async () => {
  await typeAndSave('America/New York')
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: 'America/New_York' }, expect.anything(),
  ))
})

test('commits highlighted suggestion when pressing Ctrl+Enter after typing with spaces', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.focus(picker)
  fireEvent.change(picker, { target: { value: 'New York' } })
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  fireEvent.keyDown(picker, { key: 'Enter', ctrlKey: true })
  await waitFor(() => expect(updateCrud).toHaveBeenCalledWith(
    'auth/profile', { timezone: 'America/New_York' }, expect.anything(),
  ))
})

test('rejects an underscore-only draft instead of clearing the time zone', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.focus(picker)
  fireEvent.change(picker, { target: { value: '_' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Save time zone' })[0])
  await waitFor(() => expect(picker).toHaveAttribute('aria-invalid', 'true'))
  expect(updateCrud).not.toHaveBeenCalled()
})

test('does not submit when Ctrl+Enter is pressed on a non-field button', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  const clearButton = await screen.findByRole('button', { name: 'Clear value' })
  fireEvent.keyDown(clearButton, { key: 'Enter', ctrlKey: true })
  expect(updateCrud).not.toHaveBeenCalled()
})

test('does not silently save the previous zone when Ctrl+Enter is pressed on an invalid draft', async () => {
  renderWithProviders(<ProfileTimeZonePage />)
  const picker = await screen.findByRole('combobox', { name: 'Time zone' })
  fireEvent.focus(picker)
  fireEvent.change(picker, { target: { value: 'Mars/Invalid' } })
  fireEvent.keyDown(picker, { key: 'Enter', ctrlKey: true })
  expect(picker).toHaveValue('Europe/Warsaw')
  expect(updateCrud).not.toHaveBeenCalled()
})

test('shows localized load error without leaking raw Failed to fetch and recovers on retry', async () => {
  const plDict = await import('../../../../i18n/pl.json')
  jest.mocked(readApiResultOrThrow)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ timezone: 'Europe/Warsaw', updatedAt: null })

  renderWithProviders(<ProfileTimeZonePage />, {
    locale: 'pl',
    dict: plDict.default,
  })

  expect(await screen.findByText('Nie udało się wczytać Twojej strefy czasowej.')).toBeInTheDocument()
  expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'Spróbuj ponownie' }))
  expect(await screen.findByRole('combobox', { name: 'Strefa czasowa' })).toHaveValue('Europe/Warsaw')
  expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
})

test('shows localized load error on 5xx server failure without leaking raw server text and recovers on retry', async () => {
  const plDict = await import('../../../../i18n/pl.json')
  jest.mocked(readApiResultOrThrow)
    .mockRejectedValueOnce(new Error('Internal Server Error'))
    .mockResolvedValueOnce({ timezone: 'Europe/Warsaw', updatedAt: null })

  renderWithProviders(<ProfileTimeZonePage />, {
    locale: 'pl',
    dict: plDict.default,
  })

  expect(await screen.findByText('Nie udało się wczytać Twojej strefy czasowej.')).toBeInTheDocument()
  expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'Spróbuj ponownie' }))
  expect(await screen.findByRole('combobox', { name: 'Strefa czasowa' })).toHaveValue('Europe/Warsaw')
  expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
})
