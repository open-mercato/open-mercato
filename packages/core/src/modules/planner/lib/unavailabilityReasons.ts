export type UnavailabilityReasonSubjectType = 'member' | 'resource' | 'ruleset'

export type DefaultUnavailabilityReasonDefinition = {
  value: string
  label: string
  labelKey: string
  legacyValues?: readonly string[]
}

export const UNAVAILABILITY_REASON_DICTIONARIES = {
  member: {
    key: 'planner.unavailability-reasons.staff',
    name: 'Staff unavailability reasons',
  },
  resource: {
    key: 'planner.unavailability-reasons.resources',
    name: 'Resource unavailability reasons',
  },
  ruleset: {
    key: 'planner.unavailability-reasons.rulesets',
    name: 'Schedule unavailability reasons',
  },
} as const

export const DEFAULT_UNAVAILABILITY_REASONS: Record<
  UnavailabilityReasonSubjectType,
  readonly DefaultUnavailabilityReasonDefinition[]
> = {
  member: [
    {
      value: 'Sick leave',
      label: 'Sick leave',
      labelKey: 'planner.unavailabilityReasons.defaults.sickLeave',
      legacyValues: ['Sick off'],
    },
    {
      value: 'Holidays',
      label: 'Holidays',
      labelKey: 'planner.unavailabilityReasons.defaults.holidays',
    },
    {
      value: 'Work from home',
      label: 'Work from home',
      labelKey: 'planner.unavailabilityReasons.defaults.workFromHome',
    },
    {
      value: 'Unspecified',
      label: 'Unspecified',
      labelKey: 'planner.unavailabilityReasons.defaults.unspecified',
    },
  ],
  resource: [
    {
      value: 'In use',
      label: 'In use',
      labelKey: 'planner.unavailabilityReasons.defaults.inUse',
    },
    {
      value: 'Maintenance',
      label: 'Maintenance',
      labelKey: 'planner.unavailabilityReasons.defaults.maintenance',
    },
    {
      value: 'Failure',
      label: 'Failure',
      labelKey: 'planner.unavailabilityReasons.defaults.failure',
    },
  ],
  ruleset: [
    {
      value: 'Unspecified',
      label: 'Unspecified',
      labelKey: 'planner.unavailabilityReasons.defaults.unspecified',
    },
  ],
}

type DefaultReasonLookupEntry = {
  labelKey: string
  fallback: string
  canonicalNormalized: Set<string>
}

function normalizeReasonLookup(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

const DEFAULT_REASON_LOOKUP = new Map<string, DefaultReasonLookupEntry>()

for (const reasons of Object.values(DEFAULT_UNAVAILABILITY_REASONS)) {
  for (const reason of reasons) {
    const canonicalNormalized = new Set<string>([
      normalizeReasonLookup(reason.value),
      normalizeReasonLookup(reason.label),
      ...(reason.legacyValues ?? []).map(normalizeReasonLookup),
    ])
    const entry: DefaultReasonLookupEntry = {
      labelKey: reason.labelKey,
      fallback: reason.label,
      canonicalNormalized,
    }
    for (const candidate of canonicalNormalized) {
      if (candidate && !DEFAULT_REASON_LOOKUP.has(candidate)) {
        DEFAULT_REASON_LOOKUP.set(candidate, entry)
      }
    }
  }
}

export function resolveUnavailabilityReasonDictionary(subjectType: UnavailabilityReasonSubjectType) {
  return UNAVAILABILITY_REASON_DICTIONARIES[subjectType]
}

export function localizeUnavailabilityReasonLabel(
  t: (key: string, fallback?: string) => string,
  value: string | null | undefined,
  label?: string | null,
): string {
  const trimmedValue = typeof value === 'string' ? value.trim() : ''
  const trimmedLabel = typeof label === 'string' ? label.trim() : ''
  const lookupSource = trimmedValue || trimmedLabel
  if (!lookupSource) return ''

  const match = DEFAULT_REASON_LOOKUP.get(normalizeReasonLookup(lookupSource))
  if (!match) {
    return trimmedLabel || trimmedValue
  }

  if (trimmedLabel && !match.canonicalNormalized.has(normalizeReasonLookup(trimmedLabel))) {
    return trimmedLabel
  }

  return t(match.labelKey, match.fallback)
}
