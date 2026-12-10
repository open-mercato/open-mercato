<<<<<<< HEAD
=======
import type { InstalledAdapter } from './AdapterRow'

>>>>>>> d49a84f254 (fix(web-search): prevent masked keys following changed URLs (#9118) (#9438))
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

<<<<<<< HEAD
function equalValues(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equalValues(value, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const keys = Object.keys(left).filter((key) => left[key] !== undefined)
  const otherKeys = Object.keys(right).filter((key) => right[key] !== undefined)
  return keys.length === otherKeys.length && keys.every((key) => equalValues(left[key], right[key]))
}

export function buildWebSearchSettingsPatch(current: Record<string, unknown>, baseline: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(current).flatMap(([key, value]) => {
    const previous = baseline[key]
    if ((key === 'adapterOptions' || key === 'guardrails') && isRecord(value)) {
      const saved = isRecord(previous) ? previous : {}
      const changed = Object.fromEntries(
        Object.entries(value).filter(([name, entry]) =>
          (key !== 'guardrails' || name !== 'allowPrivateHosts') && !equalValues(entry, saved[name]),
        ),
      )
      return Object.keys(changed).length ? [[key, changed]] : []
    }
    return equalValues(value, previous) ? [] : [[key, value]]
  }))
}
=======
export function buildSettingsPatch(
  values: Record<string, unknown>,
  baseline: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const saved = baseline[key]
    if (JSON.stringify(value ?? null) === JSON.stringify(saved ?? null)) return []
    if ((key === 'guardrails' || key === 'adapterOptions') && isRecord(value) && isRecord(saved)) {
      const changed = Object.fromEntries(Object.entries(value).filter(([field, next]) => (
        JSON.stringify(next ?? null) !== JSON.stringify(saved[field] ?? null)
      )))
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
>>>>>>> d49a84f254 (fix(web-search): prevent masked keys following changed URLs (#9118) (#9438))
