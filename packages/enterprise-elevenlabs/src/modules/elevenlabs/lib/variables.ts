import { z } from 'zod'
import type { ElevenLabsVariableMappingEntry } from '../data/entities'

export type DynamicVariableValue = string | number | boolean
export type DynamicVariables = Record<string, DynamicVariableValue>

const scalarSchema = z.union([z.string().max(1000), z.number().finite(), z.boolean()])

/**
 * The conversation subject. Only `entityType` + `id` are trusted (the tool gateway pins tools to
 * them); `fields` are display values the variable mapping may read (`subject.<field>`).
 * Customer subjects use `customers:person` / `customers:company` (stored as given in `subject_entity_type`;
 * the post-call ingest links a `customers:person` subject to the call participant as `personId`).
 */
export const subjectInputSchema = z.object({
  entityType: z.string().trim().min(1).max(200),
  id: z.uuid(),
  fields: z.record(z.string().max(64), scalarSchema).optional(),
})
export type SubjectInput = z.infer<typeof subjectInputSchema>

export const variablesInputSchema = z.record(z.string().max(64), z.unknown())

function readPath(source: unknown, path: string): unknown {
  let current: unknown = source
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function toScalar(value: unknown): DynamicVariableValue | undefined {
  if (typeof value === 'string') return value.slice(0, 1000)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return undefined
}

function readSubjectField(subject: SubjectInput | null, field: string): unknown {
  if (!subject) return undefined
  if (field === 'id') return subject.id
  if (field === 'entityType') return subject.entityType
  return subject.fields?.[field]
}

/**
 * Resolves the binding's variable mapping into the dynamic variables sent to ElevenLabs. Values
 * that do not resolve to a scalar are left out, so the agent falls back to its own defaults.
 */
export function resolveDynamicVariables(
  mapping: Record<string, ElevenLabsVariableMappingEntry>,
  source: { subject: SubjectInput | null; variables: Record<string, unknown> },
): DynamicVariables {
  const resolved: DynamicVariables = {}
  for (const [name, entry] of Object.entries(mapping ?? {})) {
    if (name.startsWith('system__')) continue
    const raw = entry.kind === 'literal'
      ? entry.value
      : entry.kind === 'subject'
        ? readSubjectField(source.subject, entry.field)
        : readPath(source.variables, entry.path)
    const value = toScalar(raw)
    if (value !== undefined) resolved[name] = value
  }
  return resolved
}
