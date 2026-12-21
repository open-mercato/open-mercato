import type { ComponentProps } from 'react'
import { loadConfiguredMutationWidgetsForSpot } from '@open-mercato/shared/modules/widgets/injection-loader'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { dispatchBackendMutationError } from '@open-mercato/ui/backend/injection/mutationEvents'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import {
  createCustomerNotesAdapter,
  createGuardedCustomerNotesAdapter,
} from '../notesAdapter'
import {
  createResourceNotesAdapter,
  createGuardedResourceNotesAdapter,
} from '../../../../resources/components/detail/notesAdapter'
import {
  createResourceActivitiesAdapter,
  createGuardedResourceActivitiesAdapter,
} from '../../../../resources/components/detail/activitiesAdapter'
import {
  createStaffNotesAdapter,
  createGuardedStaffNotesAdapter,
} from '../../../../staff/components/detail/notesAdapter'
import {
  createStaffActivitiesAdapter,
  createGuardedStaffActivitiesAdapter,
} from '../../../../staff/components/detail/activitiesAdapter'
import {
  createStaffAddressAdapter,
  createGuardedStaffAddressAdapter,
} from '../../../../staff/components/detail/addressesAdapter'
import type { TasksSection } from '../TasksSection'
import type { DealsSection } from '../DealsSection'
import type { CompanyPeopleSection } from '../CompanyPeopleSection'
import type { PersonCompaniesSection } from '../PersonCompaniesSection'
import type { ActivitiesSection } from '../ActivitiesSection'
import type { ActivityLogTab } from '../ActivityLogTab'

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  loadConfiguredMutationWidgetsForSpot: jest.fn(async () => []),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(async () => ({ ok: true, status: 200, result: { id: 'saved-1', updatedAt: '2026-12-19T12:00:00.000Z' } })),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, fn: () => Promise<unknown>) => fn()),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(async () => ({ id: 'act-1' })),
  updateCrud: jest.fn(async () => ({ ok: true })),
  deleteCrud: jest.fn(async () => ({ ok: true })),
}))

jest.mock('@open-mercato/ui/backend/injection/mutationEvents', () => ({
  GLOBAL_MUTATION_INJECTION_SPOT_ID: 'backend:record:current',
  dispatchBackendMutationError: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

type IsOptional<T, K extends keyof T> = undefined extends T[K] ? true : false
type AssertTrue<T extends true> = T

// Backward-compatibility compile-time checks: exported CRM detail components keep
// `runGuardedMutation` optional during deprecation (earliest-removal=0.14.0).
type _TasksCompat = AssertTrue<IsOptional<ComponentProps<typeof TasksSection>, 'runGuardedMutation'>>
type _DealsCompat = AssertTrue<IsOptional<ComponentProps<typeof DealsSection>, 'runGuardedMutation'>>
type _CompanyPeopleCompat = AssertTrue<IsOptional<ComponentProps<typeof CompanyPeopleSection>, 'runGuardedMutation'>>
type _PersonCompaniesCompat = AssertTrue<IsOptional<ComponentProps<typeof PersonCompaniesSection>, 'runGuardedMutation'>>
type _ActivitiesCompat = AssertTrue<IsOptional<ComponentProps<typeof ActivitiesSection>, 'runGuardedMutation'>>
type _ActivityLogCompat = AssertTrue<IsOptional<ComponentProps<typeof ActivityLogTab>, 'runGuardedMutation'>>

function _consumingAppTypeCompatibility(translator: (key: string, fallback?: string) => string) {
  // Legacy call shapes MUST continue to type-check without options or runMutation:
  createCustomerNotesAdapter(translator)
  createCustomerNotesAdapter(translator, {})
  createResourceNotesAdapter(translator)
  createResourceNotesAdapter(translator, {})
  createResourceActivitiesAdapter(translator)
  createResourceActivitiesAdapter(translator, {})
  createStaffNotesAdapter(translator)
  createStaffNotesAdapter(translator, {})
  createStaffActivitiesAdapter(translator)
  createStaffActivitiesAdapter(translator, {})
  createStaffAddressAdapter(translator)
  createStaffAddressAdapter(translator, {})

  // Additive strict factories MUST enforce options.runMutation at compile time:
  // @ts-expect-error options with runMutation is required
  createGuardedCustomerNotesAdapter(translator)
  // @ts-expect-error runMutation is required
  createGuardedCustomerNotesAdapter(translator, {})
  // @ts-expect-error options with runMutation is required
  createGuardedResourceNotesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createGuardedResourceActivitiesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createGuardedStaffNotesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createGuardedStaffActivitiesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createGuardedStaffAddressAdapter(translator)
}

const translator = (key: string, fallback?: string) => fallback ?? key
const mockLoadWidgets = jest.mocked(loadConfiguredMutationWidgetsForSpot)
const mockApiCallOrThrow = jest.mocked(apiCallOrThrow)
const mockWithScopedHeaders = jest.mocked(withScopedApiRequestHeaders)
const mockCreateCrud = jest.mocked(createCrud)
const mockUpdateCrud = jest.mocked(updateCrud)
const mockDeleteCrud = jest.mocked(deleteCrud)
const mockDispatchError = jest.mocked(dispatchBackendMutationError)
const mockSurfaceConflict = jest.mocked(surfaceRecordConflict)

describe('guarded detail adapter compatibility bridge and strict factories (#11204)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLoadWidgets.mockResolvedValue([])
  })

  test('preserves legacy component prop optionality and enforces strict factories at compile time', () => {
    const compatChecks: Array<
      | _TasksCompat
      | _DealsCompat
      | _CompanyPeopleCompat
      | _PersonCompaniesCompat
      | _ActivitiesCompat
      | _ActivityLogCompat
    > = [true, true, true, true, true, true]
    expect(compatChecks.every(Boolean)).toBe(true)
    expect(typeof _consumingAppTypeCompatibility).toBe('function')
  })

  test('legacy createCustomerNotesAdapter(t) without runMutation routes writes through global mutation guards and blocks on guard refusal', async () => {
    const onBeforeSave = jest.fn(async () => ({
      ok: false,
      message: 'Blocked by record lock guard',
      details: { code: 'record_locked' },
    }))
    const onAfterSave = jest.fn()
    mockLoadWidgets.mockResolvedValue([
      {
        moduleId: 'record_locks',
        key: 'record-lock-guard',
        metadata: { id: 'record-lock-guard', title: 'Lock guard' },
        eventHandlers: { onBeforeSave, onAfterSave },
      } as never,
    ])

    const legacyAdapter = createCustomerNotesAdapter(translator)
    await expect(
      legacyAdapter.create({
        entityId: 'person-1',
        body: 'Should be blocked',
        appearanceIcon: null,
        appearanceColor: null,
      }),
    ).rejects.toThrow('Blocked by record lock guard')

    expect(onBeforeSave).toHaveBeenCalledTimes(1)
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
    expect(onAfterSave).not.toHaveBeenCalled()
    expect(mockDispatchError).toHaveBeenCalledWith(
      expect.objectContaining({
        contextId: 'customers.notes.adapter.compat',
        error: { code: 'record_locked' },
        retryMutation: expect.any(Function),
      }),
    )
    expect(mockSurfaceConflict).toHaveBeenCalled()
  })

  test('legacy factories without runMutation propagate guard requestHeaders and trigger onAfterSave across all 6 adapters', async () => {
    const onBeforeSave = jest.fn(async () => ({
      ok: true,
      requestHeaders: { 'x-om-guard-token': 'guarded-1' },
    }))
    const onAfterSave = jest.fn(async () => undefined)
    mockLoadWidgets.mockResolvedValue([
      {
        moduleId: 'enterprise',
        key: 'global-guard',
        metadata: { id: 'global-guard', title: 'Global guard' },
        eventHandlers: { onBeforeSave, onAfterSave },
      } as never,
    ])

    await createCustomerNotesAdapter(translator).create({
      entityId: 'p-1',
      body: 'hi',
      appearanceIcon: null,
      appearanceColor: null,
    })
    await createResourceNotesAdapter(translator).update({
      id: 'rn-1',
      patch: { body: 'updated' },
      updatedAt: '2026-12-19T12:00:00.000Z',
    })
    await createResourceActivitiesAdapter(translator).create({
      entityId: 'res-1',
      activityType: 'call',
      subject: 'Check',
      body: 'Details',
    })
    await createStaffNotesAdapter(translator).delete({
      id: 'sn-1',
      updatedAt: '2026-12-19T12:00:00.000Z',
    })
    await createStaffActivitiesAdapter(translator).update({
      id: 'sa-1',
      patch: { entityId: 'tm-1', activityType: 'note', subject: 'Updated' },
    })
    await createStaffAddressAdapter(translator).delete({
      id: 'addr-1',
      updatedAt: '2026-12-19T12:00:00.000Z',
    })

    expect(onBeforeSave).toHaveBeenCalledTimes(6)
    expect(onAfterSave).toHaveBeenCalledTimes(6)
    expect(mockWithScopedHeaders).toHaveBeenCalledWith(
      { 'x-om-guard-token': 'guarded-1' },
      expect.any(Function),
    )
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(mockUpdateCrud).toHaveBeenCalledTimes(1)
  })

  test('legacy factory surfaces write failures via dispatchBackendMutationError + surfaceRecordConflict', async () => {
    const conflictErr = Object.assign(new Error('Conflict'), { status: 409, code: 'optimistic_lock_conflict' })
    mockApiCallOrThrow.mockRejectedValueOnce(conflictErr)

    const legacyAdapter = createStaffNotesAdapter(translator)
    await expect(
      legacyAdapter.update({
        id: 'sn-409',
        patch: { body: 'stale' },
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
    ).rejects.toThrow('Conflict')

    expect(mockDispatchError).toHaveBeenCalledWith(
      expect.objectContaining({
        contextId: 'staff.notes.adapter.compat',
        error: conflictErr,
        retryMutation: expect.any(Function),
      }),
    )
    expect(mockSurfaceConflict).toHaveBeenCalledWith(conflictErr, expect.any(Function))
  })

  test('new strict createGuarded*Adapter factories delegate every write through the caller runMutation', async () => {
    const runMutation = jest.fn(async <T,>(runner: () => Promise<T>) => runner())

    await createGuardedCustomerNotesAdapter(translator, { runMutation }).create({
      entityId: 'p-strict',
      body: 'strict note',
      appearanceIcon: null,
      appearanceColor: null,
    })
    await createGuardedResourceNotesAdapter(translator, { runMutation }).delete({
      id: 'rn-strict',
      updatedAt: '2026-12-19T12:00:00.000Z',
    })
    await createGuardedResourceActivitiesAdapter(translator, { runMutation }).delete({ id: 'ra-strict' })
    await createGuardedStaffNotesAdapter(translator, { runMutation }).create({
      entityId: 'tm-strict',
      body: 'strict staff note',
      appearanceIcon: null,
      appearanceColor: null,
    })
    await createGuardedStaffActivitiesAdapter(translator, { runMutation }).delete({ id: 'sa-strict' })
    await createGuardedStaffAddressAdapter(translator, { runMutation }).create({
      entityId: 'tm-strict',
      payload: { addressLine1: '123 Main St', country: 'pl' },
    })

    expect(runMutation).toHaveBeenCalledTimes(6)
    expect(mockDeleteCrud).toHaveBeenCalledTimes(2)
    expect(mockLoadWidgets).not.toHaveBeenCalled()
  })
})
