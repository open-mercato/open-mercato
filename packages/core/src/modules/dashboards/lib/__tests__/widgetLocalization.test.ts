import * as fs from 'node:fs'
import * as path from 'node:path'
import hoursByProjectWidget from '../../../staff/widgets/dashboard/timesheets-hours-by-project/widget'
import timeReportingWidget from '../../../staff/widgets/dashboard/timesheets-time-reporting/widget'
import eudrComplianceWidget from '../../../eudr/widgets/dashboard/compliance-overview/widget'
import { resolveLocalizedWidgetText } from '../compose'

const LOCALES = ['en', 'pl', 'de', 'es', 'ko'] as const
type Locale = (typeof LOCALES)[number]

const NON_EN_LOCALES = ['pl', 'de', 'es', 'ko'] as const

const TARGET_WIDGETS = [
  {
    moduleDir: 'staff',
    metadata: hoursByProjectWidget.metadata,
    expectedEnTitle: 'Hours by Project',
    expectedPlTitle: 'Godziny wg projektów',
  },
  {
    moduleDir: 'staff',
    metadata: timeReportingWidget.metadata,
    expectedEnTitle: 'Time Reporting',
    expectedPlTitle: 'Raportowanie czasu',
  },
  {
    moduleDir: 'eudr',
    metadata: eudrComplianceWidget.metadata,
    expectedEnTitle: 'EUDR compliance',
    expectedPlTitle: 'Zgodność EUDR',
  },
] as const

function loadModuleLocale(moduleDir: string, locale: Locale): Record<string, string> {
  const file = path.join(__dirname, '..', '..', '..', moduleDir, 'i18n', `${locale}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string, fallback?: string): string => dict[key] ?? fallback ?? key
}

describe('dashboard widget catalog localization (#12085)', () => {
  it('preserves exact English metadata titles and descriptions in en locale', () => {
    for (const target of TARGET_WIDGETS) {
      const enDict = loadModuleLocale(target.moduleDir, 'en')
      const translate = makeTranslator(enDict)
      const resolvedTitle = resolveLocalizedWidgetText(target.metadata.id, 'title', translate)
      const resolvedDescription = resolveLocalizedWidgetText(target.metadata.id, 'description', translate)

      expect(resolvedTitle).toBe(target.expectedEnTitle)
      expect(resolvedTitle).toBe(target.metadata.title)
      expect(resolvedDescription).toBe(target.metadata.description)
    }
  })

  it('resolves expected Polish titles for all three widgets', () => {
    for (const target of TARGET_WIDGETS) {
      const plDict = loadModuleLocale(target.moduleDir, 'pl')
      const translate = makeTranslator(plDict)
      const resolvedTitle = resolveLocalizedWidgetText(target.metadata.id, 'title', translate)
      const resolvedDescription = resolveLocalizedWidgetText(target.metadata.id, 'description', translate)

      expect(resolvedTitle).toBe(target.expectedPlTitle)
      expect(resolvedTitle).not.toBe(target.expectedEnTitle)
      expect(typeof resolvedDescription).toBe('string')
      expect(resolvedDescription?.trim().length).toBeGreaterThan(0)
      expect(resolvedDescription).not.toBe(target.metadata.description)
    }
  })

  it.each(NON_EN_LOCALES)('resolves non-English localized titles and descriptions in %s', (locale) => {
    for (const target of TARGET_WIDGETS) {
      const dict = loadModuleLocale(target.moduleDir, locale)
      const translate = makeTranslator(dict)
      const resolvedTitle = resolveLocalizedWidgetText(target.metadata.id, 'title', translate)
      const resolvedDescription = resolveLocalizedWidgetText(target.metadata.id, 'description', translate)

      expect(typeof resolvedTitle).toBe('string')
      expect(resolvedTitle?.trim().length).toBeGreaterThan(0)
      expect(resolvedTitle).not.toBe(target.metadata.title)

      expect(typeof resolvedDescription).toBe('string')
      expect(resolvedDescription?.trim().length).toBeGreaterThan(0)
      expect(resolvedDescription).not.toBe(target.metadata.description)
    }
  })
})
