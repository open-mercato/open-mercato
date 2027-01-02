/** @jest-environment jsdom */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const runMutationSpy = jest.fn(async <T,>({ operation }: { operation: () => Promise<T> }) => operation())
let notesOpts: { runMutation?: (...args: unknown[]) => Promise<unknown> } | undefined
let activitiesOpts: { runMutation?: (...args: unknown[]) => Promise<unknown> } | undefined
let addressesOpts: { runMutation?: (...args: unknown[]) => Promise<unknown> } | undefined

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/staff/team-members/member-1',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  apiCallOrThrow: jest.fn(async () => ({ ok: true, result: {} })),
  withScopedApiRequestHeaders: jest.fn(async (_h: unknown, op: () => Promise<unknown>) => op()),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: runMutationSpy,
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/recordContext', () => ({
  buildRecordInjectionContext: jest.fn(() => null),
  useSetCurrentRecordInjectionContext: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  NotesSection: () => null,
  ActivitiesSection: () => null,
  AddressesSection: () => null,
  ErrorMessage: () => null,
  RecordNotFoundState: () => null,
}))
jest.mock('@open-mercato/ui/backend/messages', () => ({ SendObjectMessageDialog: () => null }))
jest.mock('@open-mercato/core/modules/translations/components/TranslationDrawerAction', () => ({
  TranslationDrawerAction: () => null,
}))
jest.mock('@open-mercato/core/modules/staff/components/MemberAvailabilityRulesEditor', () => ({
  MemberAvailabilityRulesEditor: () => null,
}))
jest.mock('@open-mercato/core/modules/staff/components/TeamMemberForm', () => ({
  TeamMemberForm: () => null,
  buildTeamMemberPayload: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/staff/components/detail/JobHistorySection', () => ({
  JobHistorySection: () => null,
}))
jest.mock('@open-mercato/core/modules/staff/components/detail/dictionaries', () => ({
  loadStaffDictionary: jest.fn(async () => ({ dictionary: null, entries: [] })),
  createStaffDictionaryEntry: jest.fn(async () => null),
  loadStaffDictionaryEntries: jest.fn(async () => []),
}))
jest.mock('@open-mercato/core/modules/staff/components/detail/notesAdapter', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/staff/components/detail/notesAdapter')
  return {
    ...actual,
    createStaffNotesAdapter: (translator: unknown, options: { runMutation?: (...args: unknown[]) => Promise<unknown> }) => {
      notesOpts = options
      return actual.createStaffNotesAdapter(translator, options)
    },
  }
})
jest.mock('@open-mercato/core/modules/staff/components/detail/activitiesAdapter', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/staff/components/detail/activitiesAdapter')
  return {
    ...actual,
    createStaffActivitiesAdapter: (translator: unknown, options: { runMutation?: (...args: unknown[]) => Promise<unknown> }) => {
      activitiesOpts = options
      return actual.createStaffActivitiesAdapter(translator, options)
    },
  }
})
jest.mock('@open-mercato/core/modules/staff/components/detail/addressesAdapter', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/staff/components/detail/addressesAdapter')
  return {
    ...actual,
    createStaffAddressAdapter: (translator: unknown, options: { runMutation?: (...args: unknown[]) => Promise<unknown> }) => {
      addressesOpts = options
      return actual.createStaffAddressAdapter(translator, options)
    },
  }
})

import StaffTeamMemberDetailPage from '../page'

describe('StaffTeamMemberDetailPage — guarded mutation wiring (#11204)', () => {
  beforeEach(() => {
    notesOpts = undefined
    activitiesOpts = undefined
    addressesOpts = undefined
    runMutationSpy.mockClear()
  })

  it('passes useGuardedMutation runner into notes, activities, and addresses adapters', async () => {
    renderWithProviders(<StaffTeamMemberDetailPage params={{ id: 'member-1' }} />)

    await waitFor(() => {
      expect(notesOpts?.runMutation).toBeDefined()
      expect(activitiesOpts?.runMutation).toBeDefined()
      expect(addressesOpts?.runMutation).toBeDefined()
    })

    await notesOpts!.runMutation!(async () => 'ok', { operation: 'createNote' })
    await activitiesOpts!.runMutation!(async () => 'ok', { operation: 'createActivity' })
    await addressesOpts!.runMutation!(async () => 'ok', { operation: 'createAddress' })

    expect(runMutationSpy).toHaveBeenCalledTimes(3)
    for (const op of ['createNote', 'createActivity', 'createAddress']) {
      expect(runMutationSpy).toHaveBeenCalledWith(expect.objectContaining({
        mutationPayload: { operation: op },
        context: expect.objectContaining({
          resourceKind: 'staff.teamMember',
          resourceId: 'member-1',
          retryLastMutation: expect.any(Function),
        }),
      }))
    }
  })
})
