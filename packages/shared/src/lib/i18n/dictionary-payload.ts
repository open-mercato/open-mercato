import type { Dict } from './context'

/** @internal The tuple lets Flight reference the same payload from nested providers. */
export type DictionaryPayload = [string]

const serializedByDictionary = new WeakMap<Dict, DictionaryPayload>()
const dictionaryByPayload = new WeakMap<DictionaryPayload, Dict>()

/** @internal Flight payload for the app's client boundaries. */
export function serializeDictionary(dict: Dict): DictionaryPayload {
  const cached = serializedByDictionary.get(dict)
  if (cached !== undefined) return cached

  const groups: Record<string, Dict> = Object.create(null)
  for (const key of Object.keys(dict)) {
    const split = key.lastIndexOf('.') + 1
    const prefix = key.slice(0, split)
    const group = groups[prefix] ??= Object.create(null)
    group[key.slice(split)] = dict[key]
  }
  const payload: DictionaryPayload = [JSON.stringify(groups)]
  serializedByDictionary.set(dict, payload)
  dictionaryByPayload.set(payload, dict)
  return payload
}

/** @internal Restores the full dictionary before SSR or browser rendering. */
export function deserializeDictionary(payload: DictionaryPayload): Dict {
  const cached = dictionaryByPayload.get(payload)
  if (cached) return cached

  const groups: Record<string, Dict> = JSON.parse(payload[0])
  const dict: Dict = Object.create(null)
  for (const [prefix, group] of Object.entries(groups)) {
    for (const suffix of Object.keys(group)) dict[prefix + suffix] = group[suffix]
  }
  dictionaryByPayload.set(payload, dict)
  return dict
}
