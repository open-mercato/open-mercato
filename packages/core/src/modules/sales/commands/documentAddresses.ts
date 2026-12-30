// @ts-nocheck

import { isDeepStrictEqual } from 'node:util'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  documentAddressCreateSchema,
  documentAddressDeleteSchema,
  documentAddressUpdateSchema,
  type DocumentAddressCreateInput,
  type DocumentAddressDeleteInput,
  type DocumentAddressUpdateInput,
} from '../data/validators'
import { SalesDocumentAddress, SalesOrder, SalesQuote } from '../data/entities'
import { ensureOrganizationScope, ensureTenantScope, assertFound, extractUndoPayload, enforceSalesDocumentOptimisticLock, lockSalesDocumentRow } from './shared'
import { loadSalesSettings } from './settings'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import { applyAddressCustomValues, loadAddressCustomFieldDefinitions, readAddressCustomValues, sealAddressCustomValues } from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { readAddressValuesForRedo, readCopiedAddressValues } from '../lib/addressCustomValues'

const DOCUMENT_ADDRESS_ENTITY_TYPE = E.sales.sales_document_address
const DOCUMENT_ADDRESS_RESOURCE_KIND = 'sales.document_address'

type DocumentAddressSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  documentId: string
  documentKind: 'order' | 'quote'
  customerAddressId: string | null
  addressCustomValues?: Record<string, unknown>
  name: string | null
  purpose: string | null
  companyName: string | null
  addressLine1: string
  addressLine2: string | null
  buildingNumber: string | null
  flatNumber: string | null
  city: string | null
  region: string | null
  postalCode: string | null
  country: string | null
  latitude: number | null
  longitude: number | null
}

type DocumentAddressUndoPayload = {
  before?: DocumentAddressSnapshot | null
  after?: DocumentAddressSnapshot | null
}

const lockedAddressSnapshots = new WeakMap<{ id: string }, DocumentAddressUndoPayload>()

function snapshotDocumentAddress(entity: SalesDocumentAddress): DocumentAddressSnapshot {
  return {
    id: entity.id,
    organizationId: entity.organizationId,
    tenantId: entity.tenantId,
    documentId: entity.documentId,
    documentKind: entity.documentKind as 'order' | 'quote',
    customerAddressId: entity.customerAddressId ?? null,
    ...(entity.customValues == null ? {} : { addressCustomValues: readAddressCustomValues(entity.customValues) ?? undefined }),
    name: entity.name ?? null,
    purpose: entity.purpose ?? null,
    companyName: entity.companyName ?? null,
    addressLine1: entity.addressLine1,
    addressLine2: entity.addressLine2 ?? null,
    buildingNumber: entity.buildingNumber ?? null,
    flatNumber: entity.flatNumber ?? null,
    city: entity.city ?? null,
    region: entity.region ?? null,
    postalCode: entity.postalCode ?? null,
    country: entity.country ?? null,
    latitude: entity.latitude ?? null,
    longitude: entity.longitude ?? null,
  }
}

async function applyDocumentAddressSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  entity: SalesDocumentAddress,
  snapshot: DocumentAddressSnapshot,
  restoreCustomValues = false,
) {
  if (restoreCustomValues) {
    entity.customValues = await sealAddressCustomValues(ctx.container, {
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      entityId: DOCUMENT_ADDRESS_ENTITY_TYPE,
      column: 'customValues',
      values: snapshot.addressCustomValues ?? null,
      em,
    })
  }
  entity.organizationId = snapshot.organizationId
  entity.tenantId = snapshot.tenantId
  entity.documentId = snapshot.documentId
  entity.documentKind = snapshot.documentKind
  entity.customerAddressId = snapshot.customerAddressId
  entity.name = snapshot.name
  entity.purpose = snapshot.purpose
  entity.companyName = snapshot.companyName
  entity.addressLine1 = snapshot.addressLine1
  entity.addressLine2 = snapshot.addressLine2
  entity.buildingNumber = snapshot.buildingNumber
  entity.flatNumber = snapshot.flatNumber
  entity.city = snapshot.city
  entity.region = snapshot.region
  entity.postalCode = snapshot.postalCode
  entity.country = snapshot.country
  entity.latitude = snapshot.latitude
  entity.longitude = snapshot.longitude
  entity.order = snapshot.documentKind === 'order' ? em.getReference(SalesOrder, snapshot.documentId) : null
  entity.quote = snapshot.documentKind === 'quote' ? em.getReference(SalesQuote, snapshot.documentId) : null
}

async function emitDocumentAddressIndexSideEffects(
  ctx: { container: { resolve: (name: string) => unknown } },
  action: 'created' | 'updated' | 'deleted',
  address: SalesDocumentAddress | DocumentAddressSnapshot
): Promise<void> {
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    dataEngine = null
  }
  if (!dataEngine) return
  const identifiers = { id: address.id, tenantId: address.tenantId, organizationId: address.organizationId }
  const entity = address instanceof SalesDocumentAddress ? address : identifiers
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity,
    identifiers,
    indexer: { entityType: DOCUMENT_ADDRESS_ENTITY_TYPE },
  })
}

async function requireDocument(
  em: EntityManager,
  kind: 'order' | 'quote',
  id: string,
  organizationId: string,
  tenantId: string
): Promise<SalesOrder | SalesQuote> {
  const repo = kind === 'order' ? SalesOrder : SalesQuote
  const scope = { tenantId, organizationId }
  const table = kind === 'order' ? 'sales_orders' : 'sales_quotes'
  if (!await lockSalesDocumentRow(em, table, id, scope)) {
    throw notFound('sales.document.not_found')
  }
  const doc = await findOneWithDecryption(em, repo, { id, deletedAt: null, ...scope }, {}, scope)
  if (!doc) {
    throw notFound('sales.document.not_found')
  }
  if (kind === 'order') {
    await assertAddressEditable(em, { ...scope, status: doc.status ?? null })
  }
  return doc
}

async function lockDocumentAddress(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  input: DocumentAddressUpdateInput | DocumentAddressDeleteInput,
) {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const entity = assertFound(await findOneWithDecryption(
    em, SalesDocumentAddress,
    { id: input.id, documentId: input.documentId, documentKind: input.documentKind, deletedAt: null, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE }, scope,
  ), 'sales.document.address.not_found')
  await enforceSalesDocumentOptimisticLock(ctx, entity, DOCUMENT_ADDRESS_RESOURCE_KIND)
  return entity
}

async function throwAddressUndoStale(kind: 'order' | 'quote'): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, { error: translate(kind === 'order' ? 'sales.documents.errors.undoStaleOrder' : 'sales.documents.errors.undoStaleQuote') })
}

async function lockAddressForUndo(em: EntityManager, snapshot: DocumentAddressSnapshot) {
  const { id, tenantId, organizationId, documentId, documentKind } = snapshot
  const scope = { tenantId, organizationId }
  const table = documentKind === 'order' ? 'sales_orders' : 'sales_quotes'
  if (!await lockSalesDocumentRow(em, table, documentId, scope)) return throwAddressUndoStale(documentKind)
  const entity = await findOneWithDecryption(em, SalesDocumentAddress, { id, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
  if (entity && (entity.documentId !== documentId || entity.documentKind !== documentKind || entity.deletedAt)) {
    return throwAddressUndoStale(documentKind)
  }
  return entity
}

async function assertAddressEditable(
  em: EntityManager,
  params: { organizationId: string; tenantId: string; status: string | null }
): Promise<void> {
  const settings = await loadSalesSettings(em, {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
  })
  const allowed = settings?.orderAddressEditableStatuses ?? null
  if (!Array.isArray(allowed)) return
  const { translate } = await resolveTranslations()
  if (allowed.length === 0) {
    throw new CrudHttpError(400, { error: translate('sales.orders.edit_addresses_blocked', 'Addresses cannot be changed for the current status.') })
  }
  if (!params.status || !allowed.includes(params.status)) {
    throw new CrudHttpError(400, { error: translate('sales.orders.edit_addresses_blocked', 'Addresses cannot be changed for the current status.') })
  }
}

async function resolveAdditionalAddressValues(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  document: SalesOrder | SalesQuote,
  input: DocumentAddressCreateInput | DocumentAddressUpdateInput,
  nextAddressId: string | null,
  existing?: SalesDocumentAddress,
  redoLogEntry?: CommandUndoLogEntry,
) {
  const copy = input.copyCustomerAddressCustomValues === true
  const valuesEdited = copy || input.customValues !== undefined
  const changed = (existing?.customerAddressId ?? null)?.toLowerCase() !== nextAddressId?.toLowerCase()
  if (!valuesEdited && !changed) return undefined

  const scope = { tenantId: document.tenantId, organizationId: document.organizationId }
  const host = { ...scope, entityId: DOCUMENT_ADDRESS_ENTITY_TYPE }
  const stored = readAddressCustomValues(existing?.customValues)
  const replay = redoLogEntry ? {
    logEntry: redoLogEntry, kind: input.documentKind, parentId: document.id, recordId: existing?.id, current: stored,
  } : undefined
  if (replay && existing && !copy) await readAddressValuesForRedo(replay, scope)
  if (!valuesEdited) return stored === null ? undefined : null
  const definitions = copy && replay ? undefined : await loadAddressCustomFieldDefinitions(em, host)
  const previous = copy
    ? await readCopiedAddressValues(em, ctx, scope, document.customerEntityId, input.customerAddressId, definitions, replay)
    : changed ? null : stored
  const values = copy && replay ? previous : await applyAddressCustomValues(em, { ...host, previous, patch: input.customValues ?? {}, definitions })
  return sealAddressCustomValues(ctx.container, { ...host, column: 'customValues', values, em })
}

const DOCUMENT_ADDRESS_REPLAY_BASE_FEATURES = [
  ['sales.orders.manage'],
  ['sales.quotes.manage'],
] as const

const DOCUMENT_ADDRESS_MANAGE_FEATURE_BY_KIND: Record<'order' | 'quote', string> = {
  order: 'sales.orders.manage',
  quote: 'sales.quotes.manage',
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toAddressDocumentKind(value: unknown): 'order' | 'quote' | null {
  return value === 'order' || value === 'quote' ? value : null
}

function readRedoInputRecord(
  logEntry: CommandUndoLogEntry | null | undefined,
  explicitInput?: unknown,
): Record<string, unknown> | null {
  const direct = asPlainRecord(explicitInput)
  if (direct && Object.keys(direct).length > 0) return direct
  const payload = asPlainRecord(logEntry?.commandPayload)
  if (!payload) return null
  const redoInput = asPlainRecord(payload.__redoInput)
  if (redoInput) return redoInput
  if ('undo' in payload || 'value' in payload) return null
  return payload
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager {
  if (explicitEm && typeof explicitEm === 'object') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  const baseEm = ctx.container.resolve('em') as EntityManager
  return typeof baseEm.fork === 'function' ? baseEm.fork() : baseEm
}

async function hasLiveDocumentAddressFeatures(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  required: string[],
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (ctx.systemActor === true && !ctx.auth) return true
  const userId = readNonEmptyString(ctx.auth?.sub)
  if (!userId) return false
  let rbac: ReplayRbacService | null = null
  try {
    rbac = (ctx.container.resolve('rbacService') as ReplayRbacService | undefined) ?? null
  } catch {
    rbac = null
  }
  if (!rbac) return false
  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    return rbac.userHasAllFeaturesWithEntityManager(em, userId, required, scope)
  }
  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, required, scope)
  }
  return false
}

async function evaluateDocumentAddressReplayAccess(params: {
  operation: 'undo' | 'redo'
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em: EntityManager
  input?: unknown
}): Promise<boolean> {
  const { operation, ctx, logEntry, em, input } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  if (!readNonEmptyString(ctx.auth?.sub)) return false

  const payload = extractUndoPayload<DocumentAddressUndoPayload>(logEntry)
  const before = (payload?.before ?? (logEntry.snapshotBefore as DocumentAddressSnapshot | null | undefined)) ?? null
  const after = (payload?.after ?? (logEntry.snapshotAfter as DocumentAddressSnapshot | null | undefined)) ?? null
  const redoInput = operation === 'redo' ? readRedoInputRecord(logEntry, input) : null

  const tenantId =
    readNonEmptyString(before?.tenantId) ??
    readNonEmptyString(after?.tenantId) ??
    readNonEmptyString(redoInput?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth?.tenantId)
  const organizationId =
    readNonEmptyString(before?.organizationId) ??
    readNonEmptyString(after?.organizationId) ??
    readNonEmptyString(redoInput?.organizationId) ??
    readNonEmptyString(logEntry.organizationId)

  if (!tenantId || !organizationId) return false
  if (
    before &&
    after &&
    (before.tenantId !== after.tenantId || before.organizationId !== after.organizationId)
  ) {
    return false
  }
  if (operation === 'redo' && redoInput) {
    const redoTenantId = readNonEmptyString(redoInput.tenantId)
    const redoOrganizationId = readNonEmptyString(redoInput.organizationId)
    if (redoTenantId && redoTenantId !== tenantId) return false
    if (redoOrganizationId && redoOrganizationId !== organizationId) return false
  }
  try {
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
  } catch {
    return false
  }

  const addressId =
    readNonEmptyString(before?.id) ??
    readNonEmptyString(after?.id) ??
    readNonEmptyString(redoInput?.id) ??
    readNonEmptyString(logEntry.resourceId)
  if (operation === 'redo' && redoInput) {
    const redoId = readNonEmptyString(redoInput.id)
    if (redoId && addressId && redoId !== addressId) return false
  }
  const liveRow = addressId
    ? await findOneWithDecryption(
        em,
        SalesDocumentAddress,
        { id: addressId, tenantId, organizationId },
        undefined,
        { tenantId, organizationId },
      )
    : null

  const rawKinds: unknown[] = []
  if (liveRow) rawKinds.push(liveRow.documentKind)
  if (before) rawKinds.push(before.documentKind)
  if (after) rawKinds.push(after.documentKind)
  if (
    redoInput &&
    'documentKind' in redoInput &&
    redoInput.documentKind !== undefined &&
    redoInput.documentKind !== null
  ) {
    rawKinds.push(redoInput.documentKind)
  }

  const kinds = new Set<'order' | 'quote'>()
  for (const rawKind of rawKinds) {
    const parsed = toAddressDocumentKind(rawKind)
    if (!parsed) return false
    kinds.add(parsed)
  }
  if (kinds.size === 0) return false

  const requiredFeatures = Array.from(kinds, (kind) => DOCUMENT_ADDRESS_MANAGE_FEATURE_BY_KIND[kind])
  return hasLiveDocumentAddressFeatures(ctx, em, requiredFeatures, { tenantId, organizationId })
}


async function authorizeDocumentAddressReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  const allowed = await evaluateDocumentAddressReplayAccess({
    operation,
    ctx,
    logEntry,
    em: resolveReplayEm(ctx),
    input,
  })
  if (!allowed) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }
}

const createDocumentAddress = {
  id: 'sales.document-addresses.create',
  replayAuthorization: {
    features: DOCUMENT_ADDRESS_REPLAY_BASE_FEATURES,
  },
  authorizeReplay: authorizeDocumentAddressReplay,
  async execute(rawInput, ctx, redoLogEntry?: CommandUndoLogEntry) {
    const input = documentAddressCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    const { result, entity } = await rootEm.transactional(async (em) => {
      const document = await requireDocument(em, input.documentKind, input.documentId, input.organizationId, input.tenantId)
      const customValues = await resolveAdditionalAddressValues(em, ctx, document, input, input.customerAddressId ?? null, undefined, redoLogEntry)
      const entity = em.create(SalesDocumentAddress, {
        ...(customValues !== undefined ? { customValues } : {}),
        organizationId: input.organizationId,
        tenantId: input.tenantId,
        documentId: input.documentId,
        documentKind: input.documentKind,
        customerAddressId: input.customerAddressId ?? null,
        name: input.name ?? null,
        purpose: input.purpose ?? null,
        companyName: input.companyName ?? null,
        addressLine1: input.addressLine1,
        addressLine2: input.addressLine2 ?? null,
        buildingNumber: input.buildingNumber ?? null,
        flatNumber: input.flatNumber ?? null,
        city: input.city ?? null,
        region: input.region ?? null,
        postalCode: input.postalCode ?? null,
        country: input.country ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        order: input.documentKind === 'order' ? (document as SalesOrder) : null,
        quote: input.documentKind === 'quote' ? (document as SalesQuote) : null,
      })
      await em.persist(entity).flush()
      const result = { id: entity.id }
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      const created = assertFound(await findOneWithDecryption(
        em, SalesDocumentAddress, { id: result.id, ...scope }, { refresh: true }, scope,
      ), 'sales.document.address.not_found')
      lockedAddressSnapshots.set(result, { after: snapshotDocumentAddress(created) })
      return { result, entity }
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'created', entity)
    return result
  },
  captureAfter: async (_input, result) => lockedAddressSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as DocumentAddressSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.document_addresses.create', 'Add document address'),
      resourceKind: 'sales.document_address',
      resourceId: result.id,
      parentResourceKind: after.documentKind === 'order' ? 'sales.order' : 'sales.quote',
      parentResourceId: after.documentId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: { undo: { after } satisfies DocumentAddressUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<DocumentAddressUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      const entity = await lockAddressForUndo(tx, after)
      if (!entity || !isDeepStrictEqual(snapshotDocumentAddress(entity), after)) return throwAddressUndoStale(after.documentKind)
      await tx.remove(entity).flush()
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'deleted', after)
  },
  redo({ input, ctx, logEntry }): Promise<{ id: string }> {
    return createDocumentAddress.execute(input, ctx, logEntry)
  },
} satisfies CommandHandler<DocumentAddressCreateInput, { id: string }>

const updateDocumentAddress = {
  id: 'sales.document-addresses.update',
  replayAuthorization: {
    features: DOCUMENT_ADDRESS_REPLAY_BASE_FEATURES,
  },
  authorizeReplay: authorizeDocumentAddressReplay,
  async execute(rawInput, ctx, redoLogEntry?: CommandUndoLogEntry) {
    const input = documentAddressUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    const { result, entity } = await rootEm.transactional(async (em) => {
      const document = await requireDocument(em, input.documentKind, input.documentId, input.organizationId, input.tenantId)
      const entity = await lockDocumentAddress(em, ctx, input)
      const before = snapshotDocumentAddress(entity)
      const nextAddressId = input.addressLine1 === undefined && input.customerAddressId === undefined
        ? entity.customerAddressId ?? null
        : input.customerAddressId ?? null
      const customValues = await resolveAdditionalAddressValues(em, ctx, document, input, nextAddressId, entity, redoLogEntry)
      if (customValues !== undefined) {
        entity.customValues = customValues
        entity.updatedAt = new Date()
      }
      entity.customerAddressId = nextAddressId
      if (input.addressLine1 !== undefined) {
        entity.name = input.name ?? null
        entity.purpose = input.purpose ?? null
        entity.companyName = input.companyName ?? null
        entity.addressLine1 = input.addressLine1
        entity.addressLine2 = input.addressLine2 ?? null
        entity.buildingNumber = input.buildingNumber ?? null
        entity.flatNumber = input.flatNumber ?? null
        entity.city = input.city ?? null
        entity.region = input.region ?? null
        entity.postalCode = input.postalCode ?? null
        entity.country = input.country ?? null
        entity.latitude = input.latitude ?? null
        entity.longitude = input.longitude ?? null
      }
      await em.flush()
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      const refreshed = assertFound(await findOneWithDecryption(
        em, SalesDocumentAddress, { id: entity.id, ...scope }, { refresh: true }, scope,
      ), 'sales.document.address.not_found')
      const result = { id: entity.id }
      lockedAddressSnapshots.set(result, { before, after: snapshotDocumentAddress(refreshed) })
      return { result, entity }
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'updated', entity)
    return result
  },
  captureAfter: async (_input, result) => lockedAddressSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result }) => {
    const snapshots = lockedAddressSnapshots.get(result)
    if (!snapshots?.before || !snapshots.after) return null
    const { before, after } = snapshots
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.document_addresses.update', 'Update document address'),
      resourceKind: 'sales.document_address',
      resourceId: result.id,
      parentResourceKind: after.documentKind === 'order' ? 'sales.order' : 'sales.quote',
      parentResourceId: after.documentId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies DocumentAddressUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<DocumentAddressUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const after = payload?.after
    const { addressCustomValues: beforeValues, ...beforeAddress } = before
    const { addressCustomValues: afterValues, ...afterAddress } = after ?? {}
    const restoreAddress = !after || !isDeepStrictEqual(beforeAddress, afterAddress)
    const restoreValues = after != null && !isDeepStrictEqual(beforeValues ?? null, afterValues ?? null)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    await rootEm.transactional(async (em) => {
      const entity = await lockAddressForUndo(em, before)
      if (!entity) return throwAddressUndoStale(before.documentKind)

      const { addressCustomValues: currentValues, ...currentAddress } = snapshotDocumentAddress(entity)
      if (after && (
        (restoreAddress && !isDeepStrictEqual(currentAddress, afterAddress)) ||
        (restoreValues && !isDeepStrictEqual(currentValues ?? null, afterValues ?? null))
      )) {
        return throwAddressUndoStale(before.documentKind)
      }

      const snapshot = restoreAddress ? before : { ...currentAddress, addressCustomValues: beforeValues }
      await applyDocumentAddressSnapshot(em, ctx, entity, snapshot, restoreValues)
      await em.persist(entity).flush()
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'updated', before)
  },
  redo({ input, ctx, logEntry }): Promise<{ id: string }> {
    return updateDocumentAddress.execute(input, ctx, logEntry)
  },
} satisfies CommandHandler<DocumentAddressUpdateInput, { id: string }>

const deleteDocumentAddress: CommandHandler<
  DocumentAddressDeleteInput,
  { ok: true; id: string }
> = {
  id: 'sales.document-addresses.delete',
  replayAuthorization: {
    features: DOCUMENT_ADDRESS_REPLAY_BASE_FEATURES,
  },
  authorizeReplay: authorizeDocumentAddressReplay,
  async execute(rawInput, ctx) {
    const input = documentAddressDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    const result = { ok: true as const, id: input.id }
    const entity = await rootEm.transactional(async (em) => {
      await requireDocument(em, input.documentKind, input.documentId, input.organizationId, input.tenantId)
      const entity = await lockDocumentAddress(em, ctx, input)
      lockedAddressSnapshots.set(result, { before: snapshotDocumentAddress(entity) })
      await em.remove(entity).flush()
      return entity
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'deleted', entity)
    return result
  },
  buildLog: async ({ result }) => {
    const before = lockedAddressSnapshots.get(result)?.before
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.document_addresses.delete', 'Remove document address'),
      resourceKind: 'sales.document_address',
      resourceId: result.id,
      parentResourceKind: before.documentKind === 'order' ? 'sales.order' : 'sales.quote',
      parentResourceId: before.documentId,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: { undo: { before } satisfies DocumentAddressUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<DocumentAddressUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      if (await lockAddressForUndo(tx, before)) return throwAddressUndoStale(before.documentKind)
      const entity = tx.create(SalesDocumentAddress, { id: before.id } as Partial<SalesDocumentAddress>)
      await applyDocumentAddressSnapshot(tx, ctx, entity, before, before.addressCustomValues !== undefined)
      await tx.persist(entity).flush()
    })
    await emitDocumentAddressIndexSideEffects(ctx, 'created', before)
  },
}

export const documentAddressCommands = [createDocumentAddress, updateDocumentAddress, deleteDocumentAddress]

registerCommand(createDocumentAddress)
registerCommand(updateDocumentAddress)
registerCommand(deleteDocumentAddress)
