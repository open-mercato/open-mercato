/**
 * @jest-environment jsdom
 *
 * The workflow-command settings page.
 *
 * The properties that matter are structural rather than cosmetic: the page
 * offers TICK-BOXES OVER A CODE-DECLARED CATALOGUE and nothing else — there is
 * no free-text command field, because an administrator who could type an id
 * would reach commands nobody designed for unattended execution. Each row must
 * name the command id and the permission it requires, and the save must send
 * the complete set through the guarded mutation path.
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { CommandSettingsPageClient } from '../settings/CommandSettingsPageClient'

const mockChromePolicy = jest.fn()
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: () => mockChromePolicy(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: unknown, run: () => Promise<unknown>) => run()),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const apiCallMock = apiCallOrThrow as jest.Mock
const readApiResultOrThrowMock = readApiResultOrThrow as jest.Mock

const items = [
  {
    commandId: 'sales.orders.update',
    requiredFeatures: ['sales.orders.manage'],
    labelKey: null,
    enabled: true,
    defaultEnabled: true,
  },
  {
    commandId: 'customers.deals.update',
    requiredFeatures: ['customers.deals.manage'],
    labelKey: null,
    enabled: false,
    defaultEnabled: false,
  },
]

async function renderPage(configured = false, updatedAt?: string) {
  readApiResultOrThrowMock.mockResolvedValue({ configured, items, updatedAt })
  await act(async () => {
    renderWithProviders(<CommandSettingsPageClient />)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChromePolicy.mockReturnValue({ state: 'ready', features: ['workflows.*'] })
  dismissRecordConflict()
  apiCallMock.mockReset()
  readApiResultOrThrowMock.mockReset()
  apiCallMock.mockResolvedValue({ ok: true, result: { configured: true, items } })
})

describe('CommandSettingsPageClient', () => {
  it('disables save and command toggles for a reader and while grants are unknown', async () => {
    mockChromePolicy.mockReturnValue({ state: 'ready', features: ['workflows.definitions.view'] })
    await renderPage()
    expect(screen.getByRole('button', { name: 'workflows.commandSettings.save' })).toBeDisabled()
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'workflows.commandSettings.save' }))
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('sends one mutation for two same-tick clicks and permits another save after completion', async () => {
    let finish: ((response: unknown) => void) | undefined
    apiCallMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await renderPage()
    const save = screen.getByRole('button', { name: 'workflows.commandSettings.save' })
    act(() => { fireEvent.click(save); fireEvent.click(save) })
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(save).toBeDisabled()
    await act(async () => { finish?.({ ok: true, result: { configured: true, items } }) })
    await waitFor(() => expect(save).not.toBeDisabled())
    await act(async () => { fireEvent.click(save) })
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('renders one tick-box per candidate, grouped by the owning module', async () => {
    await renderPage()

    expect(screen.getByText('customers')).toBeInTheDocument()
    expect(screen.getByText('sales')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  })

  it('shows each command id and the permission it requires', async () => {
    await renderPage()

    expect(screen.getAllByText('customers.deals.update').length).toBeGreaterThan(0)
    expect(screen.getByText(/customers\.deals\.manage/)).toBeInTheDocument()
    expect(screen.getByText(/sales\.orders\.manage/)).toBeInTheDocument()
  })

  it('reflects the tenant answers: grandfathered on, new candidate off', async () => {
    await renderPage()

    const checkboxes = screen.getAllByRole('checkbox')
    const states = checkboxes.map((box) => box.getAttribute('data-state') ?? box.getAttribute('aria-checked'))
    expect(states).toContain('checked')
    expect(states).toContain('unchecked')
  })

  it('offers no free-text field for a command id', async () => {
    await renderPage()

    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('sends the complete enabled set on save', async () => {
    await renderPage()

    const deals = screen
      .getAllByRole('checkbox')
      .find((box) => box.closest('div')?.textContent?.includes('customers.deals.update'))
    await act(async () => {
      fireEvent.click(deals as HTMLElement)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'workflows.commandSettings.save' }))
    })

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/workflows/command-settings',
        expect.objectContaining({ method: 'PUT' }),
        expect.objectContaining({ errorMessage: 'workflows.commandSettings.saveError' }),
      )
    })
    const [, init] = apiCallMock.mock.calls[0]
    expect(JSON.parse(init.body).enabledCommandIds.sort()).toEqual([
      'customers.deals.update',
      'sales.orders.update',
    ])
  })

  it('sends the loaded token and adopts the version returned by the first save', async () => {
    const updatedAt = '2026-07-29T14:00:00.000Z'
    await renderPage(false)
    apiCallMock.mockResolvedValue({ ok: true, result: { configured: true, items, updatedAt } })
    for (const token of ['1970-01-01T00:00:00.000Z', updatedAt]) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'workflows.commandSettings.save' }))
      })
      expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith({
        'x-om-ext-optimistic-lock-expected-updated-at': token,
      }, expect.any(Function))
    }
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('surfaces a stale save through the shared conflict banner and reloads on refresh', async () => {
    const updatedAt = '2026-07-29T14:00:00.000Z'
    const newVersion = '2026-07-29T14:05:00.000Z'
    await renderPage(true, updatedAt)
    apiCallMock.mockRejectedValueOnce({
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: newVersion, expectedUpdatedAt: updatedAt },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'workflows.commandSettings.save' }))
    })
    expect(withScopedApiRequestHeaders).toHaveBeenCalledWith({
      'x-om-ext-optimistic-lock-expected-updated-at': updatedAt,
    }, expect.any(Function))
    const conflict = getRecordConflictForTest()
    expect(conflict?.currentUpdatedAt).toBe(newVersion)
    expect(flash).not.toHaveBeenCalled()
    readApiResultOrThrowMock.mockResolvedValueOnce({ configured: true, items, updatedAt: newVersion })
    await act(async () => { await conflict?.onRefresh?.() })
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'workflows.commandSettings.save' }))
    })
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith({
      'x-om-ext-optimistic-lock-expected-updated-at': newVersion,
    }, expect.any(Function))
  })

  it('says so when the tenant has never saved the setting', async () => {
    await renderPage(false)
    expect(screen.getByText('workflows.commandSettings.notConfiguredHint')).toBeInTheDocument()
  })

  it('hides that note once the tenant has saved', async () => {
    await renderPage(true)
    expect(screen.queryByText('workflows.commandSettings.notConfiguredHint')).toBeNull()
  })
})
