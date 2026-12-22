import type { GenerativeSpec } from '../../../lib/generative/catalog'

export type GeneratedViewSettings = {
  name: string
  goal: string
  spec: GenerativeSpec | null
}

export const DEFAULT_GENERATED_SETTINGS: GeneratedViewSettings = { name: '', goal: '', spec: null }

function isSpecShape(value: unknown): value is GenerativeSpec {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.root === 'string' && !!candidate.elements && typeof candidate.elements === 'object'
}

/** Accepts only the stored shape; the spec itself is validated against the catalog at render time. */
export function hydrateGeneratedSettings(raw: unknown): GeneratedViewSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_GENERATED_SETTINGS }
  const obj = raw as Record<string, unknown>
  return {
    name: typeof obj.name === 'string' ? obj.name : '',
    goal: typeof obj.goal === 'string' ? obj.goal : '',
    spec: isSpecShape(obj.spec) ? obj.spec : null,
  }
}
