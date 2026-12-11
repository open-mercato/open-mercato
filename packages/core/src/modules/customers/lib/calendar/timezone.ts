import { getActiveDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-store'
import {
  calendarTimezoneOptions as sharedCalendarTimezoneOptions,
  defaultCalendarTimezone as sharedDefaultCalendarTimezone,
  isCalendarTimezone,
} from '@open-mercato/core/helpers/calendar/timezone'

export * from '@open-mercato/core/helpers/calendar/timezone'

export function defaultCalendarTimezone(): string {
  const configured = getActiveDateLocaleSettings().timeZone
  return isCalendarTimezone(configured) ? configured : sharedDefaultCalendarTimezone()
}

export function calendarTimezoneOptions(storedTimezone?: string | null): string[] {
  return [...new Set(['UTC', defaultCalendarTimezone(), ...sharedCalendarTimezoneOptions(storedTimezone)])]
}
