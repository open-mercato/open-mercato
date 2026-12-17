/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { GuidedToursConfigResponse } from '../data/validators'
import pl from '../i18n/pl.json'

const loadConfig = jest.fn()
const reportTelemetryError = jest.fn()

jest.mock('../widgets/injection/guided-tours-bootstrap/widget.client', () => ({
  loadGuidedToursConfig: () => loadConfig(),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string) => pl[key as keyof typeof pl] ?? key,
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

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
  loadConfig.mockReset()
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
  loadConfig.mockResolvedValue(response)
  await act(async () => { render(<GuidedToursProfileMenu />) })
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('hides the entry while config is loading and after a failed request', async () => {
  let rejectConfig: (error: Error) => void = () => undefined
  loadConfig.mockReturnValue(new Promise((_resolve, reject) => { rejectConfig = reject }))
  render(<GuidedToursProfileMenu />)
  expect(screen.queryByRole('menuitem')).toBeNull()
  const error = new Error('network down')
  await act(async () => { rejectConfig(error) })
  expect(screen.queryByRole('menuitem')).toBeNull()
  expect(reportTelemetryError).toHaveBeenCalledWith(error, expect.objectContaining({ module: 'guided_tours' }))
})

it('shows the enabled entry with the dialog name, an icon, matching row spacing, and a working launcher', async () => {
  loadConfig.mockResolvedValue(config(true, true))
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
