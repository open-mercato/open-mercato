/**
 * @jest-environment jsdom
 */

import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import AutoApprovalSettingsPage from '../backend/settings/auto-approval/page'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, operation: () => Promise<unknown>) =>
    operation(),
  ),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const apiCallMock = apiCall as jest.Mock
const readApiResultMock = readApiResultOrThrow as jest.Mock
const withHeadersMock = withScopedApiRequestHeaders as jest.Mock
const surfaceConflictMock = surfaceRecordConflict as jest.Mock
const flashMock = flash as jest.Mock
const useBackendChromeMock = useBackendChrome as jest.Mock

const VERSION = '2026-12-15T10:00:00.000Z'
const SETTINGS = {
  policy: { enabled: true, maxAutoApproveRisk: 'medium' },
  source: 'tenant',
  riskTiers: ['low', 'medium', 'high'],
  updatedAt: VERSION,
}

function grant(features: string[]) {
  useBackendChromeMock.mockReturnValue({ payload: { grantedFeatures: features } })
}

describe('auto-approval settings page', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    surfaceConflictMock.mockReturnValue(false)
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: SETTINGS, response: {}, cacheStatus: null })
    grant(['agent_orchestrator.*'])
  })

  it('saves with the optimistic-lock version from GET and adopts the new version', async () => {
    const nextVersion = '2026-12-15T10:05:00.000Z'
    readApiResultMock.mockResolvedValue({ ...SETTINGS, policy: { enabled: false, maxAutoApproveRisk: 'medium' }, updatedAt: nextVersion })
    renderWithProviders(<AutoApprovalSettingsPage />)

    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(readApiResultMock).toHaveBeenCalledTimes(1))
    const [url, init] = readApiResultMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/agent_orchestrator/auto-approval/settings')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(String(init.body))).toEqual({ enabled: false, maxAutoApproveRisk: 'medium' })
    expect(withHeadersMock.mock.calls[0][0]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': VERSION })
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Saved.', 'success'))

    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(readApiResultMock).toHaveBeenCalledTimes(2))
    expect(withHeadersMock.mock.calls[1][0]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': nextVersion })
  })

  it('sends the not-yet-saved version when the tenant has no saved policy yet', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ...SETTINGS, source: 'default', updatedAt: null },
      response: {},
      cacheStatus: null,
    })
    readApiResultMock.mockResolvedValue({ ...SETTINGS, policy: { enabled: false, maxAutoApproveRisk: 'medium' } })
    renderWithProviders(<AutoApprovalSettingsPage />)

    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(readApiResultMock).toHaveBeenCalledTimes(1))
    expect(withHeadersMock.mock.calls[0][0]).toEqual({
      'x-om-ext-optimistic-lock-expected-updated-at': OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
  })

  it('hands a save conflict to the shared conflict surface instead of the generic error', async () => {
    const conflict = Object.assign(new Error('conflict'), { status: 409 })
    readApiResultMock.mockRejectedValue(conflict)
    surfaceConflictMock.mockReturnValue(true)
    renderWithProviders(<AutoApprovalSettingsPage />)

    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(surfaceConflictMock).toHaveBeenCalledWith(conflict, expect.any(Function), expect.any(Object)))
    expect(flashMock).not.toHaveBeenCalledWith('Could not save the auto-approval policy.', 'error')
  })

  it('reports a non-conflict failure with the generic save error', async () => {
    readApiResultMock.mockRejectedValue(new Error('boom'))
    renderWithProviders(<AutoApprovalSettingsPage />)

    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(flashMock).toHaveBeenCalledWith('Could not save the auto-approval policy.', 'error'),
    )
  })
})

describe('auto-approval settings page without tenant-wide authority', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { ...SETTINGS, canWrite: false }, response: {}, cacheStatus: null })
    grant(['agent_orchestrator.*'])
  })

  it('renders read-only and says why when the server answers canWrite false', async () => {
    renderWithProviders(<AutoApprovalSettingsPage />)
    expect(await screen.findByTestId('tenant-wide-read-only-notice')).toBeTruthy()
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByText('You can see this policy but not change it.')).toBeNull()
  })

  it('stays editable when the server answers canWrite true', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { ...SETTINGS, canWrite: true }, response: {}, cacheStatus: null })
    renderWithProviders(<AutoApprovalSettingsPage />)
    expect((await screen.findByRole('switch')).hasAttribute('disabled')).toBe(false)
    expect(screen.queryByTestId('tenant-wide-read-only-notice')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })
})
