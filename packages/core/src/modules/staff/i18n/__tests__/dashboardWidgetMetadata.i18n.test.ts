import * as fs from 'node:fs'
import * as path from 'node:path'

const LOCALES = ['en', 'pl', 'de', 'es', 'ko'] as const

const METADATA = [
  ['staff.timesheets.widgets.hoursByProject.title', 'Hours by Project'],
  ['staff.timesheets.widgets.hoursByProject.description', 'Tracked hours grouped by project for a selected period'],
  ['staff.timesheets.widgets.timeReporting.title', 'Time Reporting'],
  ['staff.timesheets.widgets.timeReporting.description', 'Quick start/stop timer for the current work item'],
] as const

function loadLocale(locale: string): Record<string, string> {
  const file = path.join(__dirname, '..', `${locale}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
}

describe('staff dashboard widget metadata translations', () => {
  it.each(LOCALES)('%s provides translated titles and descriptions', (locale) => {
    const messages = loadLocale(locale)

    for (const [key, englishFallback] of METADATA) {
      const value = messages[key]

      expect(typeof value).toBe('string')
      if (typeof value !== 'string') continue

      expect(value.trim()).not.toBe('')

      if (locale === 'en') {
        expect(value).toBe(englishFallback)
      } else {
        expect(value).not.toBe(englishFallback)
      }
    }
  })
})
