/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { CalendarSyncOrgSettings } from '../CalendarSyncOrgSettings'

let mockGrantedFeatures: string[] = ['calendar_sync.configure']
const mockReadApiResultOrThrow = jest.fn()
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isLoading: false, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1' }),
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_h: unknown, op: () => Promise<unknown>) => op(),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => null, ErrorMessage: () => null }))
jest.mock('@open-mercato/ui/backend/inputs/TagsInput', () => ({ TagsInput: () => null }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

describe('CalendarSyncOrgSettings — missing provider configuration alert', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadApiResultOrThrow.mockResolvedValue({
      autoCreateEnabled: false,
      autoCreateExcludedDomains: [],
      autoCreateMaxAttendees: 15,
      updatedAt: null,
      providerStatuses: [
        {
          providerKey: 'google_calendar',
          suiteLabelKey: 'Google Workspace',
          labelKey: 'Google Calendar',
          integrationId: 'channel_google_calendar',
          configured: false,
        },
      ],
    })
  })

  it('shows Contact your administrator without integration link when caller lacks integrations.manage', async () => {
    mockGrantedFeatures = ['calendar_sync.configure', 'integrations.view']
    render(<CalendarSyncOrgSettings />)
    const alert = await screen.findByTestId('calendar-sync-unconfigured-providers-alert')
    expect(alert.textContent).toMatch(/Contact your administrator/i)
    expect(screen.queryByRole('link', { name: /Open integration setup/i })).toBeNull()
  })

  it('shows the integration setup link for authorized admins with integrations.view and integrations.manage', async () => {
    mockGrantedFeatures = ['calendar_sync.configure', 'integrations.view', 'integrations.manage']
    render(<CalendarSyncOrgSettings />)
    await screen.findByTestId('calendar-sync-unconfigured-providers-alert')
    const link = screen.getByRole('link', { name: /Open integration setup/i })
    expect(link.getAttribute('href')).toBe('/backend/integrations/channel_google_calendar')
  })
})
