/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { GuidedToursConfigResponse } from '../data/validators'
import pl from '../i18n/pl.json'

const apiCallMock = jest.fn()
const reportTelemetryError = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string) => pl[key as keyof typeof pl] ?? key,
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { loadGuidedToursConfig, resetGuidedToursConfigForTests } from '../widgets/injection/guided-tours-bootstrap/widget.client'

import GuidedToursProfileMenu from '../widgets/injection/profile-menu/widget.client'
import profileMenuWidget from '../widgets/injection/profile-menu/widget'
import injectionTable from '../widgets/injection-table'
import { GUIDED_TOURS_OPEN_DIALOG_EVENT } from '../lib/dialog-event'

function config(enabled: boolean, standalone: boolean): GuidedToursConfigResponse {
  return {
    enabled,
    standalone: { enabled: standalone },
    embedded: { enabled: true, allowedOrigins: [], navAllowlist: [] },
    anchorTimeoutMs: 5000,
    moduleVersion: '0.11.0',
  }
}

beforeEach(() => {
  apiCallMock.mockReset()
  resetGuidedToursConfigForTests()
  reportTelemetryError.mockReset()
})

it('registers a feature-gated component in the profile menu slot', () => {
  expect(profileMenuWidget.metadata.features).toEqual(['guided_tours.view'])
  expect(profileMenuWidget.Widget).toBe(GuidedToursProfileMenu)
  expect(injectionTable['backend:topbar:profile-menu']).toEqual([
    expect.objectContaining({ widgetId: profileMenuWidget.metadata.id }),
  ])
  expect(injectionTable['menu:topbar:profile-dropdown']).toBeUndefined()
})

it.each([
  ['instance disabled', config(false, false)],
  ['standalone disabled, including embedded-only instances', config(true, false)],
  ['instance disabled even if standalone reports enabled', config(false, true)],
  ['config endpoint denied access', null],
])('hides the entry when %s', async (_label, response) => {
  apiCallMock.mockResolvedValue({ ok: response !== null, result: response })
  await act(async () => { render(<GuidedToursProfileMenu />) })
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('hides the entry while config is loading and after a failed request', async () => {
  let rejectConfig: (error: Error) => void = () => undefined
  apiCallMock.mockReturnValue(new Promise((_resolve, reject) => { rejectConfig = reject }))
  render(<GuidedToursProfileMenu />)
  expect(screen.queryByRole('menuitem')).toBeNull()
  const error = new Error('network down')
  await act(async () => { rejectConfig(error) })
  expect(screen.queryByRole('menuitem')).toBeNull()
  expect(reportTelemetryError).toHaveBeenCalledWith(error, expect.objectContaining({ module: 'guided_tours' }))
})

it('shows the enabled entry with the dialog name, an icon, matching row spacing, and a working launcher', async () => {
  apiCallMock.mockResolvedValue({ ok: true, result: config(true, true) })
  await act(async () => { render(<GuidedToursProfileMenu />) })
  const entry = screen.getByRole('menuitem', { name: pl['guided_tours.title'] })
  expect(entry.className).toContain('px-2.5')
  expect(entry.className).toContain('gap-3')
  expect(entry.querySelector('svg')).not.toBeNull()
  expect(entry.getAttribute('data-menu-item-id')).toBe('guided-tours-profile-link')
  const listener = jest.fn()
  window.addEventListener(GUIDED_TOURS_OPEN_DIALOG_EVENT, listener)
  try {
    fireEvent.click(entry)
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener(GUIDED_TOURS_OPEN_DIALOG_EVENT, listener)
  }
})

let scopeSequence = 0

async function switchScope(kind: 'tenant' | 'organization' = 'organization') {
  scopeSequence += 1
  await act(async () => {
    emitOrganizationScopeChanged({
      tenantId: kind === 'tenant' ? `tenant-${scopeSequence}` : 'tenant',
      organizationId: kind === 'organization' ? `organization-${scopeSequence}` : 'organization',
    })
  })
}

it.each([true, false])('refreshes real cached availability from enabled=%s after scope changes', async (initialEnabled) => {
  apiCallMock.mockResolvedValue({ ok: true, result: config(true, initialEnabled) })
  const first = render(<GuidedToursProfileMenu />)
  await act(async () => {})
  expect(Boolean(screen.queryByRole('menuitem'))).toBe(initialEnabled)
  first.unmount()
  await act(async () => { render(<GuidedToursProfileMenu />) })
  expect(apiCallMock).toHaveBeenCalledTimes(1)

  let resolveConfig: (value: unknown) => void = () => undefined
  apiCallMock.mockReturnValue(new Promise((resolve) => { resolveConfig = resolve }))
  await switchScope(initialEnabled ? 'tenant' : 'organization')
  expect(apiCallMock).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('menuitem')).toBeNull()
  await act(async () => { resolveConfig({ ok: true, result: config(true, !initialEnabled) }) })
  expect(Boolean(screen.queryByRole('menuitem'))).toBe(!initialEnabled)
})

it.each([true, false])('discards an old in-flight response with enabled=%s after switching scope', async (staleEnabled) => {
  let resolveOld: (value: unknown) => void = () => undefined
  apiCallMock.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve }))
  render(<GuidedToursProfileMenu />)
  const oldRequest = loadGuidedToursConfig()
  apiCallMock.mockResolvedValue({ ok: true, result: config(true, !staleEnabled) })
  await switchScope()
  expect(Boolean(screen.queryByRole('menuitem'))).toBe(!staleEnabled)
  await act(async () => { resolveOld({ ok: true, result: config(true, staleEnabled) }) })
  await expect(oldRequest).resolves.toBeNull()
  expect(Boolean(screen.queryByRole('menuitem'))).toBe(!staleEnabled)
  await expect(loadGuidedToursConfig()).resolves.toEqual(config(true, !staleEnabled))
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})

it('does not evict the current cache when an obsolete request fails', async () => {
  let rejectOld: (error: Error) => void = () => undefined
  apiCallMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject }))
  render(<GuidedToursProfileMenu />)
  apiCallMock.mockResolvedValue({ ok: true, result: config(true, true) })
  await switchScope('tenant')
  await act(async () => { rejectOld(new Error('old scope request failed')) })
  expect(screen.queryByRole('menuitem')).not.toBeNull()
  expect(reportTelemetryError).not.toHaveBeenCalled()
  await expect(loadGuidedToursConfig()).resolves.toEqual(config(true, true))
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})

it('hides a previously enabled entry when the new scope denies access', async () => {
  apiCallMock.mockResolvedValue({ ok: true, result: config(true, true) })
  await act(async () => { render(<GuidedToursProfileMenu />) })
  expect(screen.queryByRole('menuitem')).not.toBeNull()
  apiCallMock.mockResolvedValue({ ok: false, status: 403, result: null })
  await switchScope()
  expect(screen.queryByRole('menuitem')).toBeNull()
})
