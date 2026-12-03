/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import FreeMailDomainsSettings from '../FreeMailDomainsSettings'

type ApiResponse = { ok: boolean; status: number; result: unknown }

const SETTINGS_PATH = '/api/customers/settings/free-mail-domains'
const apiCallMock = jest.fn<Promise<ApiResponse>, [string, RequestInit?]>()
const scopedHeaders: Array<Record<string, string>> = []
const runMutationMock = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, init?: RequestInit) => apiCallMock(path, init),
  withScopedApiRequestHeaders: async <T,>(headers: Record<string, string>, run: () => Promise<T>) => {
    scopedHeaders.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => runMutationMock(...(args as [{ operation: () => Promise<unknown> }])),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

let mockScopeVersion = 0

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

const loaded = {
  defaults: ['gmail.com', 'wp.pl'],
  additional: ['posteo.de'],
  excluded: [],
  effective: ['gmail.com', 'wp.pl', 'posteo.de'],
  updatedAt: '2026-12-01T10:00:00.000Z',
}

describe('FreeMailDomainsSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    scopedHeaders.length = 0
    mockScopeVersion = 0
  })

  it('reloads the lists for the new organization and hides Save until they arrive', async () => {
    const otherOrganization = {
      defaults: ['gmail.com'],
      additional: [],
      excluded: [],
      effective: ['gmail.com'],
      updatedAt: '2026-12-02T10:00:00.000Z',
    }
    let resolveOther: (response: ApiResponse) => void = () => {}
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: otherOrganization })
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: loaded })
    apiCallMock.mockImplementationOnce(() => new Promise<ApiResponse>((resolve) => { resolveOther = resolve }))

    const { rerender } = renderWithProviders(<FreeMailDomainsSettings />)
    expect(await screen.findByText('Effective free-mail domains: 3')).toBeTruthy()

    mockScopeVersion = 1
    rerender(<FreeMailDomainsSettings />)

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('button', { name: 'Save free-mail domains' })).toBeNull()
    expect(screen.queryByText('Effective free-mail domains: 3')).toBeNull()

    await act(async () => { resolveOther({ ok: true, status: 200, result: otherOrganization }) })

    expect(await screen.findByText('Effective free-mail domains: 1')).toBeTruthy()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Save free-mail domains' }))
    await waitFor(() => expect(scopedHeaders).toHaveLength(1))
    expect(Object.values(scopedHeaders[0])).toContain('2026-12-02T10:00:00.000Z')
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Free-mail domains saved.', 'success'))
  })

  it('saves additional and excluded domains with the optimistic-lock header', async () => {
    apiCallMock.mockImplementation(async (_path, init) => {
      if (!init?.method) return { ok: true, status: 200, result: loaded }
      return {
        ok: true,
        status: 200,
        result: {
          defaults: loaded.defaults,
          additional: ['posteo.de', 'o2.pl'],
          excluded: ['wp.pl'],
          effective: ['gmail.com', 'posteo.de', 'o2.pl'],
          updatedAt: '2026-12-02T10:00:00.000Z',
        },
      }
    })

    renderWithProviders(<FreeMailDomainsSettings />)

    expect(await screen.findByText('Effective free-mail domains: 3')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Exclude wp.pl' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'posteo.de\no2.pl' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Free-mail domains saved.', 'success'))
    expect(runMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ resourceKind: 'customers.settings', retryLastMutation: expect.any(Function) }),
        mutationPayload: { additional: ['posteo.de', 'o2.pl'], excluded: ['wp.pl'] },
      }),
    )
    expect(apiCallMock).toHaveBeenCalledWith(
      SETTINGS_PATH,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ additional: ['posteo.de', 'o2.pl'], excluded: ['wp.pl'] }),
      }),
    )
    expect(Object.values(scopedHeaders[0])).toContain('2026-12-01T10:00:00.000Z')
    expect(await screen.findByText('Effective free-mail domains: 3')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Include wp.pl again' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('surfaces a stale-version conflict through the shared conflict bar', async () => {
    const conflictBody = {
      error: 'Record was modified',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: '2026-12-02T09:00:00.000Z',
      expectedUpdatedAt: loaded.updatedAt,
    }
    apiCallMock.mockImplementation(async (_path, init) => {
      if (!init?.method) return { ok: true, status: 200, result: loaded }
      return { ok: false, status: 409, result: conflictBody }
    })
    jest.mocked(surfaceRecordConflict).mockReturnValueOnce(true)

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(surfaceRecordConflict).toHaveBeenCalledTimes(1))
    const [error, , options] = jest.mocked(surfaceRecordConflict).mock.calls[0]
    expect(error).toEqual(expect.objectContaining({ status: 409, body: conflictBody }))
    expect(options).toEqual(expect.objectContaining({ onRefresh: expect.any(Function) }))
    expect(flash).not.toHaveBeenCalled()
  })

  it('shows per-domain validation errors returned by the API', async () => {
    apiCallMock.mockImplementation(async (_path, init) => {
      if (!init?.method) return { ok: true, status: 200, result: loaded }
      return {
        ok: false,
        status: 400,
        result: { error: 'Invalid input', fieldErrors: { 'additional.1': 'Enter a valid domain name' } },
      }
    })

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'posteo.de\nbad_domain!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save free-mail domains' }))

    expect(await screen.findByText('bad_domain!: Enter a valid domain name')).toBeTruthy()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('reports a load request that throws', async () => {
    const failure = new TypeError('Failed to fetch')
    apiCallMock.mockRejectedValue(failure)

    renderWithProviders(<FreeMailDomainsSettings />)

    expect(await screen.findByText('Failed to load free-mail domains.')).toBeTruthy()
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'customers',
      code: 'customers.free_mail_settings_ui_failed',
      attributes: { operation: 'load' },
    })
  })

  it('does not report an expected forbidden load', async () => {
    const failure = new Error('Forbidden')
    failure.name = 'ForbiddenError'
    apiCallMock.mockRejectedValue(failure)

    renderWithProviders(<FreeMailDomainsSettings />)

    expect(await screen.findByText('Failed to load free-mail domains.')).toBeTruthy()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('reports a server-side save failure', async () => {
    apiCallMock.mockImplementation(async (_path, init) => {
      if (!init?.method) return { ok: true, status: 200, result: loaded }
      return { ok: false, status: 500, result: { error: 'Internal error' } }
    })

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Internal error', 'error'))
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500 }),
      { module: 'customers', code: 'customers.free_mail_settings_ui_failed', attributes: { operation: 'save' } },
    )
  })

  it('shows the translated save error for a transport failure', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: loaded })
    runMutationMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Failed to save free-mail domains.', 'error'))
  })

  it('does not report a forbidden save', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: loaded })
    const forbidden = new Error('Forbidden')
    forbidden.name = 'ForbiddenError'
    runMutationMock.mockRejectedValueOnce(forbidden)

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(flash).toHaveBeenCalled())
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('shows a mutation-guard block without reporting it', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: loaded })
    runMutationMock.mockRejectedValueOnce(new Error('Blocked by the record lock'))

    renderWithProviders(<FreeMailDomainsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Save free-mail domains' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Blocked by the record lock', 'error'))
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })
})
