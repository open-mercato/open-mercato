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
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { CommandSettingsPageClient } from '../settings/CommandSettingsPageClient'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: unknown, run: () => Promise<unknown>) => run()),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: jest.fn(),
}))

const chrome = useBackendChromePolicy as jest.Mock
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

async function renderPage(configured = false, updatedAt?: string, canManage = true) {
  readApiResultOrThrowMock.mockResolvedValue({ canManage, configured, items, updatedAt })
  await act(async () => {
    renderWithProviders(<CommandSettingsPageClient />)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  chrome.mockReturnValue({ state: 'ready', features: ['workflows.manage'] })
  dismissRecordConflict()
  apiCallMock.mockReset()
  readApiResultOrThrowMock.mockReset()
  apiCallMock.mockResolvedValue({ ok: true, result: { canManage: true, configured: true, items } })
})

describe('CommandSettingsPageClient', () => {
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

  it.each([
    { isReady: false, grantedFeatures: ['workflows.manage'] },
    { isReady: true, grantedFeatures: ['workflows.definitions.view'] },
  ])('keeps the catalogue read-only without confirmed management permission (%j)', async ({ isReady, grantedFeatures }) => {
    chrome.mockReturnValue({ state: isReady ? 'ready' : 'pending', features: grantedFeatures })
    await renderPage()
    for (const box of screen.getAllByRole('checkbox')) {
      expect(box).toBeDisabled()
      fireEvent.click(box)
    }
    expect(screen.queryByRole('button', { name: 'workflows.commandSettings.save' })).toBeNull()
    if (isReady) expect(screen.getByText('workflows.commandSettings.readOnly')).toBeInTheDocument()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('keeps tenant settings read-only for a manager restricted to some organizations', async () => {
    await renderPage(true, undefined, false)
    expect(screen.getAllByRole('checkbox')[0]).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'workflows.commandSettings.save' })).toBeNull()
  })

  it('locks controls immediately and does not resubmit a saved selection', async () => {
    chrome.mockReturnValue({ state: 'ready', features: ['workflows.*'] })
    await renderPage(true)
    const save = screen.getByRole('button', { name: 'workflows.commandSettings.save' })
    const command = screen.getAllByRole('checkbox')[0]
    expect(save).toBeDisabled()
    fireEvent.click(command)
    expect(save).toBeEnabled()
    let finish!: () => void
    apiCallMock.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({
        ok: true, result: { canManage: true, configured: true, items: items.map((item) => ({ ...item, enabled: true })) },
      })
    }))
    await act(async () => {
      fireEvent.click(save)
      fireEvent.click(save)
    })
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(save).toBeDisabled()
    expect(command).toBeDisabled()
    await act(async () => { finish() })
    expect(command).toBeEnabled()
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    fireEvent.click(command)
    expect(save).toBeEnabled()
    fireEvent.click(command)
    expect(save).toBeDisabled()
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
    apiCallMock.mockResolvedValue({ ok: true, result: { canManage: true, configured: true, items, updatedAt } })
    for (const token of ['1970-01-01T00:00:00.000Z', updatedAt]) {
      if (token === updatedAt) fireEvent.click(screen.getAllByRole('checkbox')[0])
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
    fireEvent.click(screen.getAllByRole('checkbox')[0])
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
    readApiResultOrThrowMock.mockResolvedValueOnce({ canManage: true, configured: true, items, updatedAt: newVersion })
    await act(async () => { await conflict?.onRefresh?.() })
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getAllByRole('checkbox')[0])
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
