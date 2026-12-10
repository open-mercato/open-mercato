import type { EntityManager } from '@mikro-orm/postgresql'

export type TranslationOwner = { entityType: string; entityId: string }
type Scope = { organizationId: string | null; tenantId: string | null }

export type DeletedTranslationSnapshot = TranslationOwner & {
  id: string
  translations: Record<string, Record<string, unknown>>
  createdAt: string
}

type DeleteTranslationHooks = {
  capture(em: EntityManager, scope: Scope, owners: TranslationOwner[]): Promise<DeletedTranslationSnapshot[]>
  restore(em: EntityManager, scope: Scope, rows: DeletedTranslationSnapshot[]): Promise<void>
}

// Like translation overlays, these callbacks must survive duplicate module instances in the server bundle.
const hooksKey = Symbol.for('open-mercato.translations.hard-delete')
const capturedKey = Symbol.for('open-mercato.translations.hard-delete-captured')
const registry = globalThis as typeof globalThis & {
  [hooksKey]?: DeleteTranslationHooks
  [capturedKey]?: WeakSet<EntityManager>
}

export function registerDeletedTranslationHooks(hooks: DeleteTranslationHooks): void {
  registry[hooksKey] = hooks
}

export function hasDeletedTranslationHooks(): boolean {
  return Boolean(registry[hooksKey])
}

export function wereDeletedTranslationsCaptured(em: EntityManager): boolean {
  return Boolean(registry[capturedKey]?.has(em))
}

export async function captureDeletedTranslations(em: EntityManager, scope: Scope, owners: TranslationOwner[]) {
  const hooks = registry[hooksKey]
  if (!hooks) return []
  const captured = await hooks.capture(em, scope, owners)
  const capturedSet = (registry[capturedKey] ??= new WeakSet<EntityManager>())
  capturedSet.add(em)
  return captured
}

export async function restoreDeletedTranslations(em: EntityManager, scope: Scope, rows?: DeletedTranslationSnapshot[] | null) {
  if (rows?.length) await registry[hooksKey]?.restore(em, scope, rows)
}
