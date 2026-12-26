/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { UpgradeActionBanner } from '../UpgradeActionBanner'
import bannerWidget from '../../widgets/injection/banner/widget'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({
      operation,
      onSuccess,
    }: { operation: () => Promise<unknown>; onSuccess?: () => Promise<void> }) => {
      const result = await operation()
      await onSuccess?.()
      return result
    },
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  BackendChromeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useBackendChrome: jest.fn(),
}))

const UPGRADE_ACTIONS_RESPONSE = {
  version: '0.3.4',
  actions: [
    {
      id: 'seed-catalog',
      version: '0.3.4',
      message: 'Install example products',
      ctaLabel: 'Install now',
    },
  ],
}

function mockChrome(opts: { isReady?: boolean; grantedFeatures?: string[] } = {}) {
  const isReady = opts.isReady ?? true
  ;(useBackendChrome as jest.Mock).mockReturnValue({
    payload: opts.grantedFeatures !== undefined ? { grantedFeatures: opts.grantedFeatures } : null,
    isReady,
    isLoading: !isReady,
    refresh: jest.fn(),
  })
}

beforeAll(() => {
  if (typeof globalThis.fetch === 'undefined') {
    Object.defineProperty(globalThis, 'fetch', { value: jest.fn(), writable: true, configurable: true })
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  process.env.NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED = 'true'
  mockChrome()
})

afterEach(() => {
  delete process.env.NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED
})

describe('UpgradeActionBanner — feature guard', () => {
  it('renders null and does not call apiCall when payload is null (no configs.manage)', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })

    renderWithProviders(<UpgradeActionBanner />)

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(screen.queryByText('Install now')).toBeNull()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it('renders null and does not call apiCall when grantedFeatures is empty (no configs.manage)', async () => {
    mockChrome({ isReady: true, grantedFeatures: [] })
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })

    renderWithProviders(<UpgradeActionBanner />)

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(screen.queryByText('Install now')).toBeNull()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it('calls apiCall and renders banner when grantedFeatures includes configs.manage', async () => {
    mockChrome({ isReady: true, grantedFeatures: ['configs.manage'] })
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })

    renderWithProviders(<UpgradeActionBanner />)

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith(
        '/api/upgrade_actions/actions',
        { headers: { 'x-om-forbidden-redirect': '0' } },
      )
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Install now' })).toBeInTheDocument()
    })
  })

  it('calls apiCall when grantedFeatures includes configs.* wildcard', async () => {
    mockChrome({ isReady: true, grantedFeatures: ['configs.*'] })
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })

    renderWithProviders(<UpgradeActionBanner />)

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith(
        '/api/upgrade_actions/actions',
        { headers: { 'x-om-forbidden-redirect': '0' } },
      )
    })
  })

  it('does not call apiCall while chrome is still loading (isReady=false), then fires after ready', async () => {
    mockChrome({ isReady: false })
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })

    const { rerender } = renderWithProviders(<UpgradeActionBanner />)

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(screen.queryByText('Install now')).toBeNull()
    expect(apiCall).not.toHaveBeenCalled()

    mockChrome({ isReady: true, grantedFeatures: ['configs.manage'] })
    rerender(<UpgradeActionBanner />)

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith(
        '/api/upgrade_actions/actions',
        { headers: { 'x-om-forbidden-redirect': '0' } },
      )
    })
  })
})

it('retains the action on a failed write and refreshes after a successful retry', async () => {
  mockChrome({ grantedFeatures: ['configs.manage'] })
  const mockedCall = jest.mocked(apiCall)
  mockedCall
    .mockResolvedValueOnce({ ok: true, result: UPGRADE_ACTIONS_RESPONSE } as Awaited<ReturnType<typeof apiCall>>)
    .mockResolvedValueOnce({ ok: false, result: { error: 'Could not apply.' } } as Awaited<ReturnType<typeof apiCall>>)
    .mockResolvedValueOnce({ ok: true, result: { message: 'Applied.' } } as Awaited<ReturnType<typeof apiCall>>)
    .mockResolvedValueOnce({ ok: true, result: { actions: [] } } as Awaited<ReturnType<typeof apiCall>>)

  renderWithProviders(<UpgradeActionBanner />)
  fireEvent.click(await screen.findByRole('button', { name: 'Install now' }))
  await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not apply.', 'error'))

  fireEvent.click(await screen.findByRole('button', { name: 'Install now' }))
  expect(mockedCall).toHaveBeenNthCalledWith(3, '/api/upgrade_actions/actions', {
    method: 'POST',
    headers: { 'x-om-forbidden-redirect': '0', 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: 'seed-catalog' }),
  })
  await waitFor(() => expect(flash).toHaveBeenCalledWith('Applied.', 'success'))
  expect(screen.queryByRole('button', { name: 'Install now' })).not.toBeInTheDocument()
  expect(mockedCall).toHaveBeenCalledTimes(4)
})

it('renders the upgrade banner through the registered layout injection widget', async () => {
  mockChrome({ grantedFeatures: ['configs.manage'] })
  ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: UPGRADE_ACTIONS_RESPONSE })
  const BannerWidget = bannerWidget.Widget!
  renderWithProviders(<BannerWidget context={{}} />)
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Install now' })).toBeInTheDocument()
  })
})
