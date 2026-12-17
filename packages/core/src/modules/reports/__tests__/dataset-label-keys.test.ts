import * as fs from 'fs'
import * as path from 'path'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { datasets as sales } from '../../sales/reports'
import { datasets as customers } from '../../customers/reports'
import { datasets as catalog } from '../../catalog/reports'
import { datasets as staff } from '../../staff/reports'
import { datasets as wms } from '../../wms/reports'

const LOCALES = ['en', 'de', 'es', 'pl', 'ko'] as const

function labelKeys(dataset: Dataset): string[] {
  const keys = [dataset.labelKey, ...dataset.fields.map((field) => field.labelKey)]
  for (const relation of dataset.relations ?? []) {
    const labelKey = (relation as { labelKey?: string }).labelKey
    if (labelKey) keys.push(labelKey)
  }
  return keys.filter((key): key is string => typeof key === 'string' && key.length > 0)
}

function readDictionary(moduleId: string, locale: string): Record<string, string> {
  const file = path.join(__dirname, '..', '..', moduleId, 'i18n', `${locale}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
}

// DASH-06: tiles showed raw field keys because `customers.fields.*` labels had no translation.
describe('report dataset labels are translated', () => {
  const all: Dataset[] = [...sales, ...customers, ...catalog, ...staff, ...wms]
  it.each(all.map((dataset) => [dataset.id, dataset] as const))('%s has every label key in every locale', (_id, dataset) => {
    for (const locale of LOCALES) {
      const dictionary = readDictionary(dataset.moduleId, locale)
      const missing = labelKeys(dataset).filter((key) => typeof dictionary[key] !== 'string' || dictionary[key].trim() === '')
      expect({ locale, missing }).toEqual({ locale, missing: [] })
    }
  })
})
