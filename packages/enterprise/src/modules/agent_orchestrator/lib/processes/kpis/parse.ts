import { KPI_INDICATORS, VALUE_MODEL_KINDS, type ProcessKpiDefinition, type ProcessValueModel } from './indicators'

/** Defensive readers for the jsonb `kpis` / `value_model` columns. Client-safe. */

export function parseKpis(raw: unknown): ProcessKpiDefinition[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string' || typeof record.target !== 'number') return []
    if (!(KPI_INDICATORS as readonly string[]).includes(record.indicator as string)) return []
    return [record as unknown as ProcessKpiDefinition]
  })
}

export function parseValueModel(raw: unknown): ProcessValueModel | null {
  if (!raw || typeof raw !== 'object') return null
  const kind = (raw as Record<string, unknown>).kind
  if (typeof kind !== 'string' || !(VALUE_MODEL_KINDS as readonly string[]).includes(kind)) return null
  return raw as ProcessValueModel
}
