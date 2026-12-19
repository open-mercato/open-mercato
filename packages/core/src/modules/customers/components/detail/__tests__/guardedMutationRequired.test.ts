import type { ComponentProps } from 'react'
import { createCustomerNotesAdapter } from '../notesAdapter'
import { createResourceNotesAdapter } from '../../../../resources/components/detail/notesAdapter'
import { createResourceActivitiesAdapter } from '../../../../resources/components/detail/activitiesAdapter'
import { createStaffNotesAdapter } from '../../../../staff/components/detail/notesAdapter'
import { createStaffActivitiesAdapter } from '../../../../staff/components/detail/activitiesAdapter'
import { createStaffAddressAdapter } from '../../../../staff/components/detail/addressesAdapter'
import type { TasksSection } from '../TasksSection'
import type { DealsSection } from '../DealsSection'
import type { CompanyPeopleSection } from '../CompanyPeopleSection'
import type { PersonCompaniesSection } from '../PersonCompaniesSection'
import type { ActivitiesSection } from '../ActivitiesSection'
import type { ActivityLogTab } from '../ActivityLogTab'

type IsRequired<T, K extends keyof T> = undefined extends T[K] ? false : true
type AssertTrue<T extends true> = T

// Compile-time checks verifying omitting the guarded mutation runner is a type error (#11204).
type _TasksRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof TasksSection>, 'runGuardedMutation'>>
type _DealsRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof DealsSection>, 'runGuardedMutation'>>
type _CompanyPeopleRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof CompanyPeopleSection>, 'runGuardedMutation'>>
type _PersonCompaniesRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof PersonCompaniesSection>, 'runGuardedMutation'>>
type _ActivitiesRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof ActivitiesSection>, 'runGuardedMutation'>>
type _ActivityLogRequiresRunner = AssertTrue<IsRequired<ComponentProps<typeof ActivityLogTab>, 'runGuardedMutation'>>

function _adapterTypeGuards(translator: (key: string, fallback?: string) => string) {
  // @ts-expect-error options with runMutation is required
  createCustomerNotesAdapter(translator)
  // @ts-expect-error runMutation is required
  createCustomerNotesAdapter(translator, {})
  // @ts-expect-error options with runMutation is required
  createResourceNotesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createResourceActivitiesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createStaffNotesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createStaffActivitiesAdapter(translator)
  // @ts-expect-error options with runMutation is required
  createStaffAddressAdapter(translator)
}

describe('guarded mutation runner type contract (#11204)', () => {
  test('enforces required runner types at compile time', () => {
    const typeChecks: Array<
      | _TasksRequiresRunner
      | _DealsRequiresRunner
      | _CompanyPeopleRequiresRunner
      | _PersonCompaniesRequiresRunner
      | _ActivitiesRequiresRunner
      | _ActivityLogRequiresRunner
    > = [true, true, true, true, true, true]
    expect(typeChecks.every(Boolean)).toBe(true)
    expect(typeof _adapterTypeGuards).toBe('function')
  })
})
