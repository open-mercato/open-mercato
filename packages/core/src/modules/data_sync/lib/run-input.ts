import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataMapping, DataSyncAdapter, TenantScope } from './adapter'
import { RUN_INPUT_KEY } from './run-parameters'

const requiresInput = Symbol.for('@open-mercato/data-sync/requires-run-input')

type InputAvailable = (tx: EntityManager, initialCursor: string, scope: TenantScope) => Promise<boolean>

export function requireRunInput(adapter: DataSyncAdapter, available?: InputAvailable): DataSyncAdapter {
  const configured = { ...adapter, [requiresInput]: available ?? true }
  return configured
}

export function needsRunInput(adapter?: DataSyncAdapter | null): boolean {
  return !!adapter && requiresInput in adapter
}

export function runInputAvailability(adapter: DataSyncAdapter): InputAvailable | undefined {
  const check = (adapter as DataSyncAdapter & { [requiresInput]?: InputAvailable | true })[requiresInput]
  return typeof check === 'function' ? check : undefined
}

const snapshotSchema = z.object({
  initialCursor: z.string().min(1),
  mapping: z.object({
    entityType: z.string().min(1),
    matchStrategy: z.enum(['externalId', 'sku', 'email', 'custom']),
    matchField: z.string().optional(),
    fields: z.array(z.object({
      externalField: z.string(),
      localField: z.string(),
    }).passthrough()),
  }).passthrough(),
})

export function withRunInput(
  parameters: Record<string, unknown> | null,
  input: { initialCursor: string; mapping: DataMapping },
) {
  return { ...parameters, [RUN_INPUT_KEY]: input }
}

export function readRunInput(run: { entityType: string; parameters?: Record<string, unknown> | null }) {
  if (!run.parameters || !Object.hasOwn(run.parameters, RUN_INPUT_KEY)) return null
  const snapshot = snapshotSchema.safeParse(run.parameters[RUN_INPUT_KEY])
  return snapshot.success && snapshot.data.mapping.entityType === run.entityType ? snapshot.data : null
}

export function operatorParameters(parameters?: Record<string, unknown> | null) {
  if (!parameters || !Object.hasOwn(parameters, RUN_INPUT_KEY)) return parameters ?? null
  const values = { ...parameters }
  delete values[RUN_INPUT_KEY]
  return Object.keys(values).length ? values : null
}
