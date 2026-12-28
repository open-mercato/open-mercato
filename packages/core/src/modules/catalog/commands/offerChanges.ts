import { randomUUID } from 'node:crypto'
import {
  captureDeletedTranslations,
  wereDeletedTranslationsCaptured,
  type DeletedTranslationSnapshot,
} from '@open-mercato/core/helpers/localization/deletedTranslations'
import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { loadCustomFieldValues, splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { CatalogOffer, type CatalogProduct } from '../data/entities'
import { offerChangeUpsertSchema, type ProductOfferChanges } from '../data/validators'
import type { OfferChangesSnapshot } from '../lib/offerChangesProtocol'
import { nextCatalogVersion } from '../lib/recordVersion'
import { cloneJson, emitCatalogQueryIndexEvent, getErrorConstraint } from './shared'

export const offerWriteLock = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const

type Upsert = ProductOfferChanges['upserts'][number]
type Scope = Pick<CatalogOffer, 'tenantId' | 'organizationId'>

export function offerProductScope(product: CatalogProduct) {
  return { product: product.id, tenantId: product.tenantId, organizationId: product.organizationId }
}

function offerTenantScope(scope: Scope): Scope {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

export async function assertOfferVersion(
  ctx: CommandRuntimeContext,
  record: CatalogOffer | null | undefined,
  id: string,
  expected?: string,
) {
  const version = { resourceKind: 'catalog.offer', resourceId: id, expected, request: ctx.request }
  if (!record) {
    enforceRecordGoneIsConflict(version)
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('api.errors.notFound', 'Catalog offer not found') })
  }
  await enforceCommandOptimisticLockWithGuards(ctx.container, { ...version, current: record.updatedAt })
  return record
}

export async function duplicateOfferChannel(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('catalog.errors.offerDuplicateChannel', 'This product already has an offer in this channel.'),
  })
}

export function isDuplicateOfferChannel(error: unknown): boolean {
  return error instanceof UniqueConstraintViolationException
    && getErrorConstraint(error) === 'catalog_product_offers_product_channel_unique'
}

export type OfferAuditSnapshot = OfferChangesSnapshot & {
  custom: Record<string, unknown>
  translations?: DeletedTranslationSnapshot[]
}

export function snapshotVersionedOffer(offer: CatalogOffer): OfferChangesSnapshot {
  return {
    id: offer.id,
    channelId: offer.channelId,
    title: offer.title,
    description: offer.description ?? null,
    defaultMediaId: offer.defaultMediaId ?? null,
    defaultMediaUrl: offer.defaultMediaUrl ?? null,
    metadata: offer.metadata ? cloneJson(offer.metadata) : null,
    isActive: offer.isActive,
    updatedAt: offer.updatedAt.toISOString(),
  }
}

export async function snapshotOfferCustomFields(em: EntityManager, recordIds: string[], scope: Scope) {
  const values = await loadCustomFieldValues({
    em,
    entityId: E.catalog.catalog_offer,
    recordIds,
    tenantIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.tenantId])),
    organizationIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.organizationId])),
    tenantFallbacks: [scope.tenantId],
  })
  return new Map(recordIds.map((id) => [id, splitCustomFieldPayload(values[id] ?? {}).custom]))
}

async function guardOfferChange(
  ctx: CommandRuntimeContext,
  scope: Scope,
  operation: 'create' | 'update' | 'delete',
  id: string | null,
  expected: string | undefined,
  payload: Record<string, unknown>,
) {
  if (!ctx.request || !ctx.auth) return
  const headers = new Headers(ctx.request.headers)
  for (const key of Array.from(headers.keys())) {
    if (key.toLowerCase().startsWith('x-om-record-lock-')) {
      headers.delete(key)
    }
  }
  if (expected) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, expected)
  else headers.delete(OPTIMISTIC_LOCK_HEADER_NAME)
  const result = await runRouteMutationGuards({
    container: ctx.container,
    req: { method: operation === 'create' ? 'POST' : operation === 'delete' ? 'DELETE' : 'PUT', headers },
    auth: {
      userId: ctx.auth.sub,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      organizationScope: ctx.organizationScope,
    },
    input: { resourceKind: 'catalog.offer', resourceId: id, operation, mutationPayload: payload },
  })
  if (!result.ok) throw new CrudHttpError(result.errorStatus, result.errorBody)
  return result
}

export type OfferChangeEffect = {
  id: string
  action: 'created' | 'updated' | 'deleted'
  custom: Record<string, unknown>
  afterSuccess?: (id: string) => Promise<void>
  translationsHandled?: boolean
}

export async function planOfferChanges(
  em: EntityManager,
  product: CatalogProduct,
  input: ProductOfferChanges,
  ctx: CommandRuntimeContext,
) {
  const scope = offerProductScope(product)
  const offers = await findWithDecryption(em, CatalogOffer, { ...scope, deletedAt: null }, {
    ...offerWriteLock, orderBy: { id: 'asc' },
  }, scope)
  const byId = new Map(offers.map((offer) => [offer.id, offer]))
  const retained = new Map(offers.map((offer) => [offer.id, offer.channelId.toLowerCase()]))
  const touchedIds = [...input.deletes, ...input.upserts]
    .flatMap(({ id }) => id && byId.has(id.toLowerCase()) ? [id.toLowerCase()] : [])
  const existingCustomFields = await snapshotOfferCustomFields(em, touchedIds, scope)
  const snapshots = new Map<string, OfferAuditSnapshot>()
  const upserts: Array<{
    id: string
    record: CatalogOffer | null
    upsert: Upsert
    channelId: string
    custom: Record<string, unknown>
    afterSuccess?: (id: string) => Promise<void>
  }> = []
  const deletes = []
  for (const entry of input.deletes) {
    const id = entry.id.toLowerCase()
    const record = await assertOfferVersion(ctx, byId.get(id), id, entry.updatedAt)
    const guard = await guardOfferChange(ctx, scope, 'delete', id, entry.updatedAt, { id })
    if (guard?.modifiedPayload?.id !== undefined && guard.modifiedPayload.id !== id) {
      throw new CrudHttpError(422, { error: 'mutation_guard_rejected' })
    }
    const custom = existingCustomFields.get(id) ?? {}
    snapshots.set(id, { ...snapshotVersionedOffer(record), custom })
    deletes.push({ record, custom, afterSuccess: guard?.runAfterSuccess })
    retained.delete(id)
  }
  for (const entry of input.upserts) {
    const id = entry.id?.toLowerCase()
    const record = id ? await assertOfferVersion(ctx, byId.get(id), id, entry.updatedAt) : null
    const guard = await guardOfferChange(ctx, scope, record ? 'update' : 'create', id ?? null, entry.updatedAt, {
      ...entry, productId: product.id,
    })
    const { productId, ...modified } = guard?.modifiedPayload ?? {}
    if ((productId !== undefined && productId !== product.id)
      || (Object.hasOwn(modified, 'id') && modified.id !== entry.id)
      || (Object.hasOwn(modified, 'updatedAt') && modified.updatedAt !== entry.updatedAt)) {
      throw new CrudHttpError(422, { error: 'mutation_guard_rejected' })
    }
    const upsert = offerChangeUpsertSchema.parse({ ...entry, ...modified })
    const channelId = upsert.channelId.toLowerCase()
    const custom = splitCustomFieldPayload(upsert).custom
    if (record) {
      snapshots.set(record.id, {
        ...snapshotVersionedOffer(record),
        custom: existingCustomFields.get(record.id) ?? {},
      })
    }
    const offerId = record?.id ?? randomUUID()
    upserts.push({ id: offerId, record, upsert, channelId, custom, afterSuccess: guard?.runAfterSuccess })
    retained.set(offerId, channelId)
  }
  if (new Set(retained.values()).size !== retained.size) await duplicateOfferChannel()
  return { upserts, deletes, snapshots }
}

export type OfferChangePlan = Awaited<ReturnType<typeof planOfferChanges>>

export async function applyOfferChanges(
  em: EntityManager,
  product: CatalogProduct,
  plan: OfferChangePlan,
) {
  if (plan.deletes.length) {
    const translations = await captureDeletedTranslations(em, offerTenantScope(product), plan.deletes.map(({ record }) => ({
      entityType: E.catalog.catalog_offer, entityId: record.id,
    })))
    for (const translation of translations) {
      const snapshot = plan.snapshots.get(translation.entityId)
      if (snapshot) (snapshot.translations ??= []).push(translation)
    }
  }
  for (const { record } of plan.deletes) em.remove(record)
  if (plan.deletes.length) await em.flush()
  for (const { record, channelId } of plan.upserts) {
    if (record && record.channelId !== channelId) {
      // Vacate moving channels inside the transaction so swaps and cycles respect
      // the immediate product/channel unique constraint without replacing rows.
      await em.nativeUpdate(CatalogOffer, { ...offerProductScope(product), id: record.id }, { channelId: randomUUID() })
    }
  }
  for (const { id, record, upsert, channelId } of plan.upserts) {
    const target = record ?? em.create(CatalogOffer, {
      id, ...offerProductScope(product), product, channelId, title: upsert.title, isActive: upsert.isActive ?? true,
    })
    target.channelId = channelId
    target.title = upsert.title
    if (upsert.description !== undefined) target.description = upsert.description
    if (upsert.defaultMediaId !== undefined) target.defaultMediaId = upsert.defaultMediaId
    if (upsert.defaultMediaUrl !== undefined) target.defaultMediaUrl = upsert.defaultMediaUrl
    if (upsert.metadata !== undefined) target.metadata = cloneJson(upsert.metadata)
    if (upsert.isActive !== undefined) target.isActive = upsert.isActive
    if (record) target.updatedAt = nextCatalogVersion(target.updatedAt)
    else em.persist(target)
  }
  return wereDeletedTranslationsCaptured(em)
}

export async function commitOfferEffects(
  ctx: CommandRuntimeContext,
  dataEngine: DataEngine,
  scope: Scope,
  effects: OfferChangeEffect[],
) {
  const tenantScope = offerTenantScope(scope)
  for (const { id, action, custom, afterSuccess, translationsHandled } of effects) {
    await setCustomFieldsIfAny({ dataEngine, entityId: E.catalog.catalog_offer, recordId: id, ...tenantScope, values: custom })
    await emitCatalogQueryIndexEvent(ctx, { entityType: E.catalog.catalog_offer, recordId: id, ...tenantScope, action, translationsHandled })
    await afterSuccess?.(id)
  }
}
