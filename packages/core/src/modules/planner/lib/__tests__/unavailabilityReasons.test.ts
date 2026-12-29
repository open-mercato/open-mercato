import type { EntityManager } from '@mikro-orm/postgresql'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import enDict from '../../i18n/en.json'
import plDict from '../../i18n/pl.json'
import deDict from '../../i18n/de.json'
import esDict from '../../i18n/es.json'
import koDict from '../../i18n/ko.json'
import { seedPlannerUnavailabilityReasons } from '../seeds'
import {
  DEFAULT_UNAVAILABILITY_REASONS,
  UNAVAILABILITY_REASON_DICTIONARIES,
  localizeUnavailabilityReasonLabel,
} from '../unavailabilityReasons'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function createTranslator(messages: Record<string, string>) {
  return (key: string, fallback?: string) => messages[key] ?? fallback ?? key
}

describe('localizeUnavailabilityReasonLabel', () => {
  const locales = {
    en: {
      dict: enDict as Record<string, string>,
      expected: {
        'Sick leave': 'Sick leave',
        'Sick off': 'Sick leave',
        Holidays: 'Holidays',
        'Work from home': 'Work from home',
        Unspecified: 'Unspecified',
        'In use': 'In use',
        Maintenance: 'Maintenance',
        Failure: 'Failure',
      },
    },
    pl: {
      dict: plDict as Record<string, string>,
      expected: {
        'Sick leave': 'Zwolnienie lekarskie',
        'Sick off': 'Zwolnienie lekarskie',
        Holidays: 'Urlop',
        'Work from home': 'Praca zdalna',
        Unspecified: 'Nieokreślony',
        'In use': 'W użyciu',
        Maintenance: 'Konserwacja',
        Failure: 'Awaria',
      },
    },
    de: {
      dict: deDict as Record<string, string>,
      expected: {
        'Sick leave': 'Krankheitsurlaub',
        'Sick off': 'Krankheitsurlaub',
        Holidays: 'Urlaub',
        'Work from home': 'Homeoffice',
        Unspecified: 'Nicht angegeben',
        'In use': 'In Verwendung',
        Maintenance: 'Wartung',
        Failure: 'Ausfall',
      },
    },
    es: {
      dict: esDict as Record<string, string>,
      expected: {
        'Sick leave': 'Baja médica',
        'Sick off': 'Baja médica',
        Holidays: 'Vacaciones',
        'Work from home': 'Teletrabajo',
        Unspecified: 'Sin especificar',
        'In use': 'En uso',
        Maintenance: 'Mantenimiento',
        Failure: 'Avería',
      },
    },
    ko: {
      dict: koDict as Record<string, string>,
      expected: {
        'Sick leave': '병가',
        'Sick off': '병가',
        Holidays: '휴가',
        'Work from home': '재택근무',
        Unspecified: '미지정',
        'In use': '사용 중',
        Maintenance: '유지보수',
        Failure: '고장',
      },
    },
  } as const

  it.each(Object.entries(locales))('localizes all default seeded reasons for %s', (_locale, { dict, expected }) => {
    const t = createTranslator(dict)
    for (const [rawValue, localized] of Object.entries(expected)) {
      expect(localizeUnavailabilityReasonLabel(t, rawValue, rawValue)).toBe(localized)
      expect(localizeUnavailabilityReasonLabel(t, rawValue)).toBe(localized)
    }
  })

  it('preserves custom user-created reasons verbatim', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizeUnavailabilityReasonLabel(t, 'Parental leave', 'Parental leave')).toBe('Parental leave')
    expect(localizeUnavailabilityReasonLabel(t, 'Delegacja służbowa', 'Delegacja służbowa')).toBe('Delegacja służbowa')
    expect(localizeUnavailabilityReasonLabel(t, 'Custom reason')).toBe('Custom reason')
  })

  it('preserves user-customized labels on seeded dictionary entries verbatim', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizeUnavailabilityReasonLabel(t, 'Holidays', 'Annual PTO')).toBe('Annual PTO')
    expect(localizeUnavailabilityReasonLabel(t, 'Sick off', 'Medical certificate')).toBe('Medical certificate')
    expect(localizeUnavailabilityReasonLabel(t, 'Sick leave', 'Zwolnienie L4')).toBe('Zwolnienie L4')
  })

  it('handles empty and null inputs gracefully', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizeUnavailabilityReasonLabel(t, null, null)).toBe('')
    expect(localizeUnavailabilityReasonLabel(t, undefined, undefined)).toBe('')
    expect(localizeUnavailabilityReasonLabel(t, '   ', '   ')).toBe('')
  })
})

describe('seedPlannerUnavailabilityReasons', () => {
  function createMockEm(existingByKey: Record<string, Array<{ value: string; normalizedValue: string; label: string }>> = {}) {
    const dictionaries = new Map<string, { key: string; name: string }>()
    const createdEntries: Array<{ dictionaryKey: string; value: string; label: string; normalizedValue: string }> = []

    const em = {
      findOne: jest.fn(async (entity: unknown, where: { key?: string }) => {
        if (entity === Dictionary && where.key) {
          const existing = dictionaries.get(where.key)
          if (existing) return existing
          if (where.key in existingByKey) {
            const dict = { key: where.key, name: where.key }
            dictionaries.set(where.key, dict)
            return dict
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: { dictionary?: { key: string } }) => {
        if (entity === DictionaryEntry && where.dictionary?.key) {
          return existingByKey[where.dictionary.key] ?? []
        }
        return []
      }),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        if (entity === Dictionary) {
          const dict = { key: String(data.key), name: String(data.name) }
          dictionaries.set(dict.key, dict)
          return dict
        }
        if (entity === DictionaryEntry) {
          const dict = data.dictionary as { key: string }
          const entry = {
            dictionaryKey: dict.key,
            value: String(data.value),
            label: String(data.label),
            normalizedValue: String(data.normalizedValue),
          }
          createdEntries.push(entry)
          return entry
        }
        return { ...data }
      }),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
    }

    return { em: em as unknown as EntityManager, createdEntries }
  }

  it('seeds "Sick leave" (not "Sick off") and all default reasons for a fresh tenant', async () => {
    const { em, createdEntries } = createMockEm()

    await seedPlannerUnavailabilityReasons(em, { tenantId: TENANT_ID, organizationId: ORG_ID })

    const memberValues = createdEntries
      .filter((entry) => entry.dictionaryKey === UNAVAILABILITY_REASON_DICTIONARIES.member.key)
      .map((entry) => entry.value)
    expect(memberValues).toEqual(DEFAULT_UNAVAILABILITY_REASONS.member.map((item) => item.value))
    expect(memberValues).toContain('Sick leave')
    expect(memberValues).not.toContain('Sick off')

    const resourceValues = createdEntries
      .filter((entry) => entry.dictionaryKey === UNAVAILABILITY_REASON_DICTIONARIES.resource.key)
      .map((entry) => entry.value)
    expect(resourceValues).toEqual(['In use', 'Maintenance', 'Failure'])
  })

  it('does not create a duplicate "Sick leave" row when legacy "Sick off" already exists', async () => {
    const { em, createdEntries } = createMockEm({
      [UNAVAILABILITY_REASON_DICTIONARIES.member.key]: [
        { value: 'Sick off', normalizedValue: 'sick off', label: 'Sick off' },
        { value: 'Holidays', normalizedValue: 'holidays', label: 'Holidays' },
      ],
    })

    await seedPlannerUnavailabilityReasons(em, { tenantId: TENANT_ID, organizationId: ORG_ID })

    const memberValues = createdEntries
      .filter((entry) => entry.dictionaryKey === UNAVAILABILITY_REASON_DICTIONARIES.member.key)
      .map((entry) => entry.value)
    expect(memberValues).toEqual(['Work from home', 'Unspecified'])
    expect(memberValues).not.toContain('Sick leave')
  })
})
