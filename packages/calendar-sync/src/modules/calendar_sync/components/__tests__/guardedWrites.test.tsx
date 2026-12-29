/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { CalendarSyncOrgSettings } from '../CalendarSyncOrgSettings'
import { ExternalEventDetails } from '../ExternalEventDetails'

let mockGrantedFeatures: string[] = []
const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: mockGrantedFeatures }, isLoading: false }),
}))
const mockModuleEnabled = jest.fn()
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: (id: string) => mockModuleEnabled(id) }))
const mockTrigger = jest.fn()
const mockWrite = jest.fn()
const mockRead = jest.fn()
const mockSettings = jest.fn()
const mockScopedHeaders = jest.fn()
const mockFlash = jest.fn()
let mockScopeVersion = 0
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1' }),
  useOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTrigger }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockRead(...args),
  apiCallOrThrow: (...args: unknown[]) => mockWrite(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockSettings(...args),
  withScopedApiRequestHeaders: (headers: Record<string, string>, operation: () => Promise<unknown>) => {
    mockScopedHeaders(headers)
    return operation()
  },
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => null, ErrorMessage: () => null }))
jest.mock('@open-mercato/ui/backend/inputs/TagsInput', () => ({ TagsInput: () => null }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }) }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))

beforeEach(() => {
  mockGrantedFeatures = ['customers.people.manage']
  mockScopeVersion = 0
  jest.clearAllMocks()
  mockModuleEnabled.mockReturnValue(true)
  mockTrigger.mockReset().mockResolvedValue({ ok: true }).mockResolvedValueOnce({ ok: false })
})

it.each([null, '2026-12-15T10:00:00.000Z'])('preserves settings revision %s on retry and advances it after saving', async updatedAt => {
  const settings = {
    autoCreateEnabled: false,
    autoCreateExcludedDomains: [],
    autoCreateMaxAttendees: 15,
    updatedAt,
  }
  mockSettings.mockResolvedValue(settings)
  mockWrite.mockResolvedValue({ result: { ...settings, updatedAt: '2026-12-15T11:00:00.000Z' } })
  render(<CalendarSyncOrgSettings />)
  fireEvent.click(await screen.findByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(expect.any(String), 'error'))
  expect(mockWrite).not.toHaveBeenCalled()
  const context = mockTrigger.mock.calls[0][2]
  expect(context).toMatchObject({ resourceKind: 'calendar_sync.settings', resourceId: 'org-1' })
  await act(async () => { expect(await context.retryLastMutation()).toBe(true) })
  expect(mockWrite).toHaveBeenCalledTimes(1)
  expect(mockScopedHeaders).toHaveBeenCalledWith(buildOptimisticLockHeader(updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(mockScopedHeaders).toHaveBeenLastCalledWith(buildOptimisticLockHeader('2026-12-15T11:00:00.000Z')))
})

it('does not replay a blocked settings change in a different organization', async () => {
  mockSettings.mockResolvedValue({ autoCreateEnabled: false, updatedAt: null })
  render(<CalendarSyncOrgSettings />)
  fireEvent.click(await screen.findByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(expect.any(String), 'error'))
  mockScopeVersion += 1
  const context = mockTrigger.mock.calls[0][2]
  await act(async () => { expect(await context.retryLastMutation()).toBe(false) })
  expect(mockWrite).not.toHaveBeenCalled()
})

it('retries creation and promotion independently without creating a second person', async () => {
  const onPromoted = jest.fn()
  mockRead.mockResolvedValue({
    ok: true,
    result: {
      id: 'event-1',
      redacted: false,
      canPromote: true,
      attendees: [{ email: 'person@example.test', canCreatePerson: true }],
    },
  })
  mockWrite.mockResolvedValueOnce({ result: { id: 'person-1' } }).mockResolvedValueOnce({ result: {} })
  render(<ExternalEventDetails
    item={{ id: 'event-1', key: 'event-1', sourceId: 'calendar', kind: 'meeting', redacted: false }}
    onPromoted={onPromoted}
  />)
  fireEvent.click(await screen.findByRole('button', { name: 'Create person' }))
  await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(expect.any(String), 'error'))
  expect(mockWrite).not.toHaveBeenCalled()
  const createContext = mockTrigger.mock.calls[0][2]
  expect(createContext.resourceKind).toBe('customers.person')
  mockTrigger.mockImplementation(async (_event, _payload, context) => ({ ok: context.resourceKind === 'customers.person' }))
  await act(async () => { expect(await createContext.retryLastMutation()).toBe(true) })
  expect(mockWrite).toHaveBeenCalledTimes(1)
  expect(onPromoted).not.toHaveBeenCalled()
  const promoteContext = mockTrigger.mock.calls.at(-1)[2]
  expect(promoteContext).toMatchObject({ resourceKind: 'calendar_sync.external_event', resourceId: 'event-1' })
  mockTrigger.mockResolvedValue({ ok: true })
  await act(async () => { expect(await promoteContext.retryLastMutation()).toBe(true) })
  expect(mockWrite).toHaveBeenCalledTimes(2)
  expect(mockWrite).toHaveBeenLastCalledWith('/api/calendar_sync/events/event-1/promote', expect.objectContaining({
    body: JSON.stringify({ entityId: 'person-1' }),
  }))
  expect(onPromoted).toHaveBeenCalledTimes(1)
})

it('keeps attendees visible without CRM actions when customers is disabled', async () => {
  mockModuleEnabled.mockReturnValue(false)
  mockRead.mockResolvedValue({
    ok: true,
    result: {
      id: 'event-1',
      redacted: false,
      canPromote: true,
      attendees: [{ email: 'person@example.test', personId: 'person-1', canCreatePerson: true }],
    },
  })
  render(<ExternalEventDetails
    item={{ id: 'event-1', key: 'event-1', sourceId: 'calendar', kind: 'meeting', redacted: false }}
    onPromoted={jest.fn()}
  />)
  expect(await screen.findByText('person@example.test')).toBeTruthy()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

it('checks permission and private-event confirmation before creating a person', async () => {
  mockGrantedFeatures = []
  mockConfirm.mockResolvedValue(false)
  mockRead.mockResolvedValue({
    ok: true,
    result: {
      id: 'private', redacted: false, canPromote: true, requiresPrivateConfirmation: true,
      attendees: [{ email: 'guest@example.test', canCreatePerson: true }],
    },
  })
  const item = { id: 'private', key: 'private', sourceId: 'calendar', kind: 'meeting', redacted: false }
  const { rerender } = render(<ExternalEventDetails item={item} />)
  expect(await screen.findByText('guest@example.test')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Create person' })).toBeNull()
  mockGrantedFeatures = ['customers.people.*']
  rerender(<ExternalEventDetails item={item} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Create person' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  expect(mockTrigger).not.toHaveBeenCalled()
  expect(mockWrite).not.toHaveBeenCalled()
})
