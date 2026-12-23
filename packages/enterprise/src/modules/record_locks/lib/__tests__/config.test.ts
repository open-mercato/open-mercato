import { DEFAULT_RECORD_LOCK_SETTINGS, isRecordLockingEnabledForResource } from '../config'

describe('isRecordLockingEnabledForResource', () => {
  it('matches canonical dotted and underscored resource kinds equivalently', () => {
    const settings = { ...DEFAULT_RECORD_LOCK_SETTINGS, enabledResources: ['staff.timesheets.time_entry'] }
    expect(isRecordLockingEnabledForResource(settings, 'staff.timesheets.time_entry')).toBe(true)
    expect(isRecordLockingEnabledForResource(settings, 'staff.timesheets.time.entry')).toBe(true)
    expect(isRecordLockingEnabledForResource(settings, 'staff.timesheets.task')).toBe(false)
  })

  it('keeps wildcard prefix matching exact without widening underscored sibling prefixes', () => {
    const settings = { ...DEFAULT_RECORD_LOCK_SETTINGS, enabledResources: ['staff.time_entries.*'] }
    expect(isRecordLockingEnabledForResource(settings, 'staff.time_entries.note')).toBe(true)
    expect(isRecordLockingEnabledForResource(settings, 'staff.time.entries.note')).toBe(false)
    expect(isRecordLockingEnabledForResource(settings, 'staff.time_entries_other.note')).toBe(false)
  })
})
