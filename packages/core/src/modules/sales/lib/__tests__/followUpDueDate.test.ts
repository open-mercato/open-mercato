import { calendarDayStartInstant } from '@open-mercato/core/helpers/calendar/timezone'
import { serializeFollowUpDueDate } from '../followUpDueDate'

describe('serializeFollowUpDueDate', () => {
  it('returns an all-day follow-up as its calendar day in the task timezone', () => {
    const scheduledAt = calendarDayStartInstant('2027-01-15', 'Europe/Warsaw') as Date
    expect(scheduledAt.toISOString()).toBe('2027-01-14T23:00:00.000Z')

    expect(serializeFollowUpDueDate({ scheduledAt, allDay: true, timezone: 'Europe/Warsaw' })).toEqual({ dueDate: '2027-01-15', allDay: true })
  })

  it('keeps the calendar day for a task created far east of UTC', () => {
    const scheduledAt = calendarDayStartInstant('2027-03-01', 'Pacific/Auckland') as Date
    expect(serializeFollowUpDueDate({ scheduledAt, allDay: true, timezone: 'Pacific/Auckland' })).toEqual({ dueDate: '2027-03-01', allDay: true })
  })

  it('keeps a follow-up with a time as an instant and an unscheduled one as null', () => {
    const scheduledAt = new Date('2027-01-15T09:30:00.000Z')
    expect(serializeFollowUpDueDate({ scheduledAt, allDay: false, timezone: 'Europe/Warsaw' })).toEqual({ dueDate: '2027-01-15T09:30:00.000Z', allDay: false })
    expect(serializeFollowUpDueDate({ scheduledAt: null, allDay: true })).toEqual({ dueDate: null, allDay: true })
  })
})
