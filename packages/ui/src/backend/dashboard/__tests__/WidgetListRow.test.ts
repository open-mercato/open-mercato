import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import type { DateLocaleSettingsInput } from '@open-mercato/shared/lib/date-locale/types'
import { setClientDateLocaleSettings } from '../../../primitives/date-locale-store'
import { formatWidgetRowTimestamp } from '../WidgetListRow'

const noEnv = { locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone: null, firstDayOfWeek: null }
const useTenantSettings = (tenant: DateLocaleSettingsInput) =>
  setClientDateLocaleSettings(resolveDateLocaleSettings({ tenant, env: noEnv }))

describe('formatWidgetRowTimestamp', () => {
  afterEach(() => setClientDateLocaleSettings(null))

  it('shows the date and time in the configured time zone and formats', () => {
    useTenantSettings({ locale: 'en-US', dateFormat: 'yyyy-MM-dd', timeFormat: 'HH:mm', timeZone: 'Asia/Tokyo' })

    expect(formatWidgetRowTimestamp('2026-12-15T22:30:00.000Z', 'en-US')).toEqual({ date: '2026-12-16', time: '07:30' })
  })

  it('returns null for missing or invalid values', () => {
    expect(formatWidgetRowTimestamp(null, 'en-US')).toBeNull()
    expect(formatWidgetRowTimestamp('not a date', 'en-US')).toBeNull()
  })
})
