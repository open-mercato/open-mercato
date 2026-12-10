import type { InstalledAdapter } from './AdapterRow'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sortKeys(_key: string, value: unknown): unknown {
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.keys(value).sort((left, right) => left.localeCompare(right)).map((key) => [key, value[key]]))
}

/** Value equality that ignores key order: an option removed and set again moves to the end. */
export function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null, sortKeys) === JSON.stringify(right ?? null, sortKeys)
}

export function buildSettingsPatch(
  values: Record<string, unknown>,
  baseline: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const saved = baseline[key]
    if (sameValue(value, saved)) return []
    if ((key === 'guardrails' || key === 'adapterOptions') && isRecord(value) && isRecord(saved)) {
      const changed = Object.fromEntries(Object.entries(value).filter(([field, next]) => !sameValue(next, saved[field])))
      return Object.keys(changed).length ? [[key, changed]] : []
    }
    return [[key, value]]
  }))
}

type AdapterOptions = Record<string, Record<string, unknown>>

export function reconcileSavedAdapterSecrets(
  current: AdapterOptions,
  submitted: AdapterOptions,
  installed: InstalledAdapter[],
): AdapterOptions {
  const next = { ...current }
  for (const adapter of installed) {
    const sent = submitted[adapter.id]
    if (!sent) continue
    const edited = current[adapter.id] ?? {}
    const options = { ...edited }
    for (const field of adapter.fields) {
      if (!field.secret || edited[field.name] !== sent[field.name]) continue
      if (Object.hasOwn(adapter.options, field.name)) options[field.name] = adapter.options[field.name]
      else delete options[field.name]
    }
    next[adapter.id] = options
  }
  return next
}
