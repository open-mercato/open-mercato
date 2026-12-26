import { isDeepStrictEqual } from 'node:util'
import { lockCustomerReferences, lockCustomerReferenceRecord } from '../lib/customerReferenceLocks'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, buildChanges, requireId } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { CustomerAddress } from '../data/entities'
import { ADDRESS_OWNER_CHANGED_ERROR_CODE, addressCreateSchema, addressUpdateCommandSchema, type AddressCreateInput, type AddressUpdateCommandInput } from '../data/validators'
import {
  findScopedCustomerCommandRecord,
  findScopedCustomerCommandTarget,
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  requireCustomerEntity,
  ensureSameScope,
  extractUndoPayload,
  resolveParentResourceKind,
} from './shared'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudIndexerConfig, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { applyAddressCustomValues, readAddressCustomValues } from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { sealCustomerAddressCustomValues } from '../lib/addressCustomValues'

const addressCrudIndexer: CrudIndexerConfig<CustomerAddress> = {
  entityType: E.customers.customer_address,
}

const addressCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'address',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type AddressSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  entityId: string
  entityKind: string | null
  name: string | null
  recipientName: string | null
  phone: string | null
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
  isPrimary: boolean
  addressCustomValues?: CustomerAddress['customValues']
}

type DemotedPrimaryAddress = {
  id: string
  entityId: string
}

type AddressUndoPayload = {
  before?: AddressSnapshot | null
  after?: AddressSnapshot | null
  demotedPrimaryAddresses?: DemotedPrimaryAddress[]
}

type AddressCommandResult = {
  addressId: string
  demotedPrimaryAddresses?: DemotedPrimaryAddress[]
}

type AddressCustomValuesChange = {
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

const addressCustomValuesChanges = new WeakMap<AddressCommandResult, AddressCustomValuesChange>()

async function loadAddressSnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  includeCustomValues = true,
): Promise<AddressSnapshot | null> {
  const address = await findScopedCustomerCommandTarget(
    em,
    CustomerAddress,
    { id },
    { populate: ['entity'] },
    ctx,
  )
  if (!address) return null
  ensureTenantScope(ctx, address.tenantId)
  ensureOrganizationScope(ctx, address.organizationId)
  const entityRef = address.entity
  const entityKind = (typeof entityRef === 'object' && entityRef !== null && 'kind' in entityRef)
    ? (entityRef as { kind: string }).kind
    : null
  return {
    id: address.id,
    organizationId: address.organizationId,
    tenantId: address.tenantId,
    entityId: typeof entityRef === 'string' ? entityRef : entityRef.id,
    entityKind,
    name: address.name ?? null,
    recipientName: address.recipientName ?? null,
    phone: address.phone ?? null,
    purpose: address.purpose ?? null,
    companyName: address.companyName ?? null,
    addressLine1: address.addressLine1,
    addressLine2: address.addressLine2 ?? null,
    buildingNumber: address.buildingNumber ?? null,
    flatNumber: address.flatNumber ?? null,
    city: address.city ?? null,
    region: address.region ?? null,
    postalCode: address.postalCode ?? null,
    country: address.country ?? null,
    latitude: address.latitude ?? null,
    longitude: address.longitude ?? null,
    isPrimary: address.isPrimary,
    ...(includeCustomValues ? { addressCustomValues: readAddressCustomValues(address.customValues) } : {}),
  }
}

async function enforcePrimaryAddress(
  em: EntityManager,
  entityId: string,
  addressId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<DemotedPrimaryAddress[]> {
  const otherPrimaries = { entity: entityId, id: { $ne: addressId }, isPrimary: true, ...scope }
  const siblings = await findWithDecryption(
    em,
    CustomerAddress,
    otherPrimaries,
    { fields: ['id', 'tenantId', 'organizationId'] },
    scope,
  )
  await em.nativeUpdate(CustomerAddress, otherPrimaries, { isPrimary: false })
  return siblings.map((sibling) => ({ id: sibling.id, entityId }))
}

function resolveAddressEntityId(address: CustomerAddress): string {
  return typeof address.entity === 'string' ? address.entity : address.entity.id
}

const ADDRESS_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readDemotedPrimaryAddressIds(demoted: unknown, entityId: string): string[] {
  if (!Array.isArray(demoted)) return []
  const ids: string[] = []
  for (const entry of demoted) {
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as Partial<DemotedPrimaryAddress>
    if (typeof candidate.id !== 'string' || !ADDRESS_ID_PATTERN.test(candidate.id)) continue
    if (candidate.entityId !== entityId) continue
    ids.push(candidate.id)
  }
  return ids
}

/**
 * Hands the primary flag back to the addresses an undone create/update demoted. Callers only
 * invoke it when the undone address still held the flag, and it is a no-op as soon as the
 * customer has a primary address again, so a choice made after the operation is never replaced.
 * The write is native on purpose: the demotion was native too and left the sibling's
 * `updated_at` (its optimistic-lock version) untouched.
 */
async function restoreDemotedPrimaryAddresses(
  em: EntityManager,
  demoted: unknown,
  scope: { entityId: string; tenantId: string; organizationId: string },
): Promise<void> {
  const ids = readDemotedPrimaryAddressIds(demoted, scope.entityId)
  if (!ids.length) return
  const primaryCount = await em.count(CustomerAddress, {
    entity: scope.entityId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    isPrimary: true,
  })
  if (primaryCount > 0) return
  await em.nativeUpdate(
    CustomerAddress,
    {
      id: { $in: ids },
      entity: scope.entityId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isPrimary: false,
    },
    { isPrimary: true },
  )
}

const addressAfterSnapshots = new WeakMap<AddressCommandResult, AddressSnapshot>()

async function captureCreatedAddress(em: EntityManager, address: CustomerAddress, ctx: CommandRuntimeContext): Promise<AddressCommandResult> {
  const demoted = address.isPrimary
    ? await enforcePrimaryAddress(em, resolveAddressEntityId(address), address.id, {
        tenantId: address.tenantId, organizationId: address.organizationId,
      })
    : []
  const snapshot = await loadAddressSnapshot(em, address.id, ctx)
  if (!snapshot) throw notFound('Address not found')
  const result = { addressId: address.id, ...(demoted.length ? { demotedPrimaryAddresses: demoted } : {}) }
  addressAfterSnapshots.set(result, snapshot)
  return result
}

async function throwStaleAddressReplay(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate('auth.replay.errors.stale', 'This action cannot be replayed because the target has changed.'),
  })
}

function postalAddressFields(snapshot: AddressSnapshot) {
  return {
    name: snapshot.name,
    recipientName: snapshot.recipientName,
    phone: snapshot.phone,
    purpose: snapshot.purpose,
    companyName: snapshot.companyName,
    addressLine1: snapshot.addressLine1,
    addressLine2: snapshot.addressLine2,
    buildingNumber: snapshot.buildingNumber,
    flatNumber: snapshot.flatNumber,
    city: snapshot.city,
    region: snapshot.region,
    postalCode: snapshot.postalCode,
    country: snapshot.country,
    latitude: snapshot.latitude,
    longitude: snapshot.longitude,
    isPrimary: snapshot.isPrimary,
  }
}

async function lockAddressCustomerReferences(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  addressId: string,
  additionalIds: Array<string | null | undefined> = [],
): Promise<void> {
  const known = await findScopedCustomerCommandTarget(em, CustomerAddress, { id: addressId }, { refresh: true }, ctx)
  if (known) await lockCustomerReferenceRecord(em, 'customer_addresses', known, additionalIds)
}

async function restoreAddressRecord(em: EntityManager, ctx: CommandRuntimeContext, snapshot: AddressSnapshot): Promise<CustomerAddress> {
  const { id, tenantId, organizationId, entityId, addressCustomValues } = snapshot
  const scope = { tenantId, organizationId }
  ensureTenantScope(ctx, tenantId)
  ensureOrganizationScope(ctx, organizationId)
  await lockCustomerReferences(em, scope, [entityId])
  const existing = await findOneWithDecryption(em, CustomerAddress, { id, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
  if (existing && addressCustomValues !== undefined) return throwStaleAddressReplay()
  const entity = await requireCustomerEntity(em, entityId, scope, undefined, 'Customer not found')
  const customValues = await sealCustomerAddressCustomValues(ctx.container, scope, addressCustomValues, em)
  const fields = { ...postalAddressFields(snapshot), entity, ...(customValues !== undefined ? { customValues } : {}) }
  const address = existing ? Object.assign(existing, fields) : em.create(CustomerAddress, { id, ...scope, ...fields })
  em.persist(address)
  return address
}

const createAddressCommand: CommandHandler<AddressCreateInput, AddressCommandResult> = {
  id: 'customers.addresses.create',
  async execute(rawInput, ctx) {
    const parsed = addressCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const entity = await requireCustomerEntity(em, parsed.entityId, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, undefined, 'Customer not found')
    ensureSameScope(entity, parsed.organizationId, parsed.tenantId)

    const customValues = parsed.customValues === undefined
      ? undefined
      : await sealCustomerAddressCustomValues(ctx.container, entity, await applyAddressCustomValues(em, {
          entityId: E.customers.customer_address,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
          previous: null,
          patch: parsed.customValues,
        }))

    const address = em.create(CustomerAddress, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      entity,
      name: parsed.name ?? null,
      recipientName: parsed.recipientName ?? null,
      phone: parsed.phone ?? null,
      purpose: parsed.purpose ?? null,
      companyName: parsed.companyName ?? null,
      addressLine1: parsed.addressLine1,
      addressLine2: parsed.addressLine2 ?? null,
      buildingNumber: parsed.buildingNumber ?? null,
      flatNumber: parsed.flatNumber ?? null,
      city: parsed.city ?? null,
      region: parsed.region ?? null,
      postalCode: parsed.postalCode ?? null,
      country: parsed.country ?? null,
      latitude: parsed.latitude ?? null,
      longitude: parsed.longitude ?? null,
      isPrimary: parsed.isPrimary ?? false,
      customValues,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    let result!: AddressCommandResult
    await withAtomicFlush(em, [
      async () => {
        await lockCustomerReferences(em, address, [resolveAddressEntityId(address)])
        em.persist(address)
      },
      async () => { result = await captureCreatedAddress(em, address, ctx) },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: address,
      identifiers: {
        id: address.id,
        organizationId: address.organizationId,
        tenantId: address.tenantId,
      },
      indexer: addressCrudIndexer,
      events: addressCrudEvents,
    })

    return result
  },
  captureAfter: async (_input, result) => addressAfterSnapshots.get(result),
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const snapshot = snapshots.after as AddressSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.addresses.create', 'Create address'),
      resourceKind: 'customers.address',
      resourceId: result.addressId,
      parentResourceKind: resolveParentResourceKind(snapshot?.entityKind),
      parentResourceId: snapshot?.entityId ?? null,
      tenantId: snapshot?.tenantId ?? null,
      organizationId: snapshot?.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
          ...(result.demotedPrimaryAddresses?.length
            ? { demotedPrimaryAddresses: result.demotedPrimaryAddresses }
            : {}),
        } satisfies AddressUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const addressId = logEntry?.resourceId ?? null
    if (!addressId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const address = await findScopedCustomerCommandRecord(em, CustomerAddress, { id: addressId }, undefined, ctx)
    if (!address) return
    const payload = extractUndoPayload<AddressUndoPayload>(logEntry)
    let primaryScope: { entityId: string; tenantId: string; organizationId: string } | undefined
    await withAtomicFlush(em, [
      async () => {
        await lockAddressCustomerReferences(em, ctx, addressId)
        const current = await findScopedCustomerCommandTarget(em, CustomerAddress, { id: addressId }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, ctx)
        if (!current) return
        if (!isDeepStrictEqual(readAddressCustomValues(current.customValues), readAddressCustomValues(payload?.after?.addressCustomValues))) {
          await throwStaleAddressReplay()
        }
        if (current.isPrimary) {
          primaryScope = { entityId: resolveAddressEntityId(current), tenantId: current.tenantId, organizationId: current.organizationId }
        }
        em.remove(current)
      },
      async () => {
        if (primaryScope) await restoreDemotedPrimaryAddresses(em, payload?.demotedPrimaryAddresses, primaryScope)
      },
    ], { transaction: true })
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<AddressSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for address create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let restoredAddress!: CustomerAddress
    let result!: AddressCommandResult
    await withAtomicFlush(em, [
      async () => { restoredAddress = await restoreAddressRecord(em, ctx, after) },
      async () => { result = await captureCreatedAddress(em, restoredAddress, ctx) },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: restoredAddress,
      identifiers: {
        id: restoredAddress.id,
        organizationId: restoredAddress.organizationId,
        tenantId: restoredAddress.tenantId,
      },
      indexer: addressCrudIndexer,
      events: addressCrudEvents,
    })

    return result
  },
}

const updateAddressCommand = {
  id: 'customers.addresses.update',
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const parsed = addressUpdateCommandSchema.parse(rawInput)
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
    const snapshot = await loadAddressSnapshot(em, parsed.id, ctx, false)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput: AddressUpdateCommandInput, ctx: CommandRuntimeContext, replayBefore?: AddressSnapshot): Promise<AddressCommandResult> {
    const parsed = addressUpdateCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let address!: CustomerAddress
    const result: AddressCommandResult = { addressId: parsed.id }
    let customValuesChange: AddressCustomValuesChange | undefined
    await withAtomicFlush(em, [
      async () => {
        await lockAddressCustomerReferences(em, ctx, parsed.id, [parsed.entityId])
        const record = await findScopedCustomerCommandTarget(em, CustomerAddress, { id: parsed.id }, { lockMode: LockMode.PESSIMISTIC_WRITE }, ctx)
        if (!record) throw notFound('Address not found')
        ensureTenantScope(ctx, record.tenantId)
        ensureOrganizationScope(ctx, record.organizationId)
        if (parsed.expectedEntityId !== undefined && resolveAddressEntityId(record) !== parsed.expectedEntityId) {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(409, {
            error: translate('customers.errors.address_owner_changed'),
            code: ADDRESS_OWNER_CHANGED_ERROR_CODE,
          })
        }
        if (replayBefore) {
          ensureSameScope(record, replayBefore.organizationId, replayBefore.tenantId)
          if (record.id !== replayBefore.id) await throwStaleAddressReplay()
        }
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.address',
          resourceId: record.id,
          current: record.updatedAt,
          request: ctx.request,
        })
        address = record
        await ctx.beforeTransactionalWrite?.(em, rawInput)

        let customValues: CustomerAddress['customValues']
        if (parsed.customValues !== undefined) {
          const before = readAddressCustomValues(address.customValues)
          if (replayBefore?.addressCustomValues !== undefined && !isDeepStrictEqual(before, readAddressCustomValues(replayBefore.addressCustomValues))) {
            await throwStaleAddressReplay()
          }
          const after = await applyAddressCustomValues(em, {
            entityId: E.customers.customer_address,
            tenantId: address.tenantId,
            organizationId: address.organizationId,
            previous: before,
            patch: parsed.customValues,
          })
          if (!isDeepStrictEqual(before, after)) {
            customValuesChange = { before, after }
            customValues = await sealCustomerAddressCustomValues(ctx.container, address, after, em)
          }
        }

        if (parsed.entityId !== undefined) {
          const entity = await requireCustomerEntity(em, parsed.entityId, { tenantId: address.tenantId, organizationId: address.organizationId }, undefined, 'Customer not found')
          ensureSameScope(entity, address.organizationId, address.tenantId)
          address.entity = entity
        }
        if (parsed.name !== undefined) address.name = parsed.name ?? null
        if (parsed.recipientName !== undefined) address.recipientName = parsed.recipientName ?? null
        if (parsed.phone !== undefined) address.phone = parsed.phone ?? null
        if (parsed.purpose !== undefined) address.purpose = parsed.purpose ?? null
        if (parsed.companyName !== undefined) address.companyName = parsed.companyName ?? null
        if (parsed.addressLine1 !== undefined) address.addressLine1 = parsed.addressLine1
        if (parsed.addressLine2 !== undefined) address.addressLine2 = parsed.addressLine2 ?? null
        if (parsed.buildingNumber !== undefined) address.buildingNumber = parsed.buildingNumber ?? null
        if (parsed.flatNumber !== undefined) address.flatNumber = parsed.flatNumber ?? null
        if (parsed.city !== undefined) address.city = parsed.city ?? null
        if (parsed.region !== undefined) address.region = parsed.region ?? null
        if (parsed.postalCode !== undefined) address.postalCode = parsed.postalCode ?? null
        if (parsed.country !== undefined) address.country = parsed.country ?? null
        if (parsed.latitude !== undefined) address.latitude = parsed.latitude ?? null
        if (parsed.longitude !== undefined) address.longitude = parsed.longitude ?? null
        if (parsed.isPrimary !== undefined) address.isPrimary = parsed.isPrimary
        if (customValues !== undefined) {
          address.customValues = customValues
          address.updatedAt = new Date()
        }
      },
      async () => {
        if (address.isPrimary) {
          const demoted = await enforcePrimaryAddress(em, resolveAddressEntityId(address), address.id, {
            tenantId: address.tenantId,
            organizationId: address.organizationId,
          })
          if (demoted.length) result.demotedPrimaryAddresses = demoted
        }
        const snapshot = await loadAddressSnapshot(em, address.id, ctx, false)
        if (!snapshot) throw notFound('Address not found')
        addressAfterSnapshots.set(result, snapshot)
      },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: address,
      identifiers: {
        id: address.id,
        organizationId: address.organizationId,
        tenantId: address.tenantId,
      },
      indexer: addressCrudIndexer,
      events: addressCrudEvents,
    })

    if (customValuesChange) addressCustomValuesChanges.set(result, customValuesChange)
    return result
  },
  captureAfter: async (_input, result) => addressAfterSnapshots.get(result),
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const beforeSnapshot = snapshots.before as AddressSnapshot | undefined
    const customValues = addressCustomValuesChanges.get(result)
    const before = customValues && beforeSnapshot ? { ...beforeSnapshot, addressCustomValues: customValues.before } : beforeSnapshot
    if (!before) return null
    const rawAfter = snapshots.after as AddressSnapshot | undefined
    const afterSnapshot = customValues && rawAfter ? { ...rawAfter, addressCustomValues: customValues.after } : rawAfter
    const changes =
      afterSnapshot && before
        ? buildChanges(
            before as unknown as Record<string, unknown>,
            afterSnapshot as unknown as Record<string, unknown>,
            [
              'entityId',
              'name',
              'recipientName',
              'phone',
              'purpose',
              'companyName',
              'addressLine1',
              'addressLine2',
              'buildingNumber',
              'flatNumber',
              'city',
              'region',
              'postalCode',
              'country',
              'latitude',
              'longitude',
              'isPrimary',
            ]
          )
        : {}
    return {
      actionLabel: translate('customers.audit.addresses.update', 'Update address'),
      resourceKind: 'customers.address',
      resourceId: before.id,
      parentResourceKind: resolveParentResourceKind(before.entityKind),
      parentResourceId: before.entityId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      changes,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
          ...(result.demotedPrimaryAddresses?.length
            ? { demotedPrimaryAddresses: result.demotedPrimaryAddresses }
            : {}),
        } satisfies AddressUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AddressUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const beforeCustomValues = before.addressCustomValues
    const afterCustomValues = payload?.after?.addressCustomValues
    let address!: CustomerAddress
    let primaryHeldForEntityId: string | null = null
    await withAtomicFlush(em, [
      async () => {
        await lockCustomerReferences(em, scope, [before.entityId])
        const existing = await findOneWithDecryption(em, CustomerAddress, { id: before.id, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
        primaryHeldForEntityId = existing?.isPrimary === true ? resolveAddressEntityId(existing) : null
        let customValues: CustomerAddress['customValues']
        if (beforeCustomValues !== undefined && afterCustomValues !== undefined) {
          const current = existing ? readAddressCustomValues(existing.customValues) : null
          if (!existing || !isDeepStrictEqual(current, afterCustomValues)) {
            await throwStaleAddressReplay()
          }
          customValues = await sealCustomerAddressCustomValues(ctx.container, scope, beforeCustomValues, em)
        }
        const entity = await requireCustomerEntity(em, before.entityId, scope, undefined, 'Customer not found')
        const fields = {
          entity,
          ...postalAddressFields(before),
          ...(customValues !== undefined ? { customValues } : {}),
        }
        address = existing ? Object.assign(existing, fields) : em.create(CustomerAddress, { id: before.id, ...scope, ...fields })
        em.persist(address)
      },
      async () => {
        if (before.isPrimary) {
          await enforcePrimaryAddress(em, before.entityId, before.id, scope)
        }
        if (primaryHeldForEntityId) {
          await restoreDemotedPrimaryAddresses(em, payload?.demotedPrimaryAddresses, {
            entityId: primaryHeldForEntityId,
            ...scope,
          })
        }
      },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: address,
      identifiers: {
        id: address.id,
        organizationId: address.organizationId,
        tenantId: address.tenantId,
      },
      indexer: addressCrudIndexer,
      events: addressCrudEvents,
    })
  },
  redo({ input, ctx, logEntry }): Promise<AddressCommandResult> {
    const before = extractUndoPayload<AddressUndoPayload>(logEntry)?.before ?? undefined
    const redoInput = before?.addressCustomValues === undefined ? { ...input, customValues: undefined } : input
    return updateAddressCommand.execute(redoInput, ctx, before)
  },
} satisfies CommandHandler<AddressUpdateCommandInput, AddressCommandResult>

const deleteAddressCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { addressId: string }> =
  {
    id: 'customers.addresses.delete',
    prepareSnapshotInsideTransaction: true,
    async prepare(input, ctx) {
      const id = requireId(input, 'Address id required')
      const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
      const snapshot = await loadAddressSnapshot(em, id, ctx)
      return snapshot ? { before: snapshot } : {}
    },
    async execute(input, ctx) {
      const id = requireId(input, 'Address id required')
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      let address!: CustomerAddress
      await withAtomicFlush(em, [async () => {
        await lockAddressCustomerReferences(em, ctx, id)
        const record = await findScopedCustomerCommandTarget(em, CustomerAddress, { id }, { lockMode: LockMode.PESSIMISTIC_WRITE }, ctx)
        if (!record) throw notFound('Address not found')
        ensureTenantScope(ctx, record.tenantId)
        ensureOrganizationScope(ctx, record.organizationId)
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.address',
          resourceId: record.id,
          current: record.updatedAt,
          request: ctx.request,
        })
        await ctx.beforeTransactionalWrite?.(em, input)
        address = record
        em.remove(record)
      }], { transaction: true })

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: address,
        identifiers: {
          id: address.id,
          organizationId: address.organizationId,
          tenantId: address.tenantId,
        },
        indexer: addressCrudIndexer,
        events: addressCrudEvents,
      })
      return { addressId: address.id }
    },
    buildLog: async ({ snapshots }) => {
      const before = snapshots.before as AddressSnapshot | undefined
      if (!before) return null
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('customers.audit.addresses.delete', 'Delete address'),
        resourceKind: 'customers.address',
        resourceId: before.id,
        parentResourceKind: resolveParentResourceKind(before.entityKind),
        parentResourceId: before.entityId ?? null,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        snapshotBefore: before,
        payload: {
          undo: {
            before,
          } satisfies AddressUndoPayload,
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = extractUndoPayload<AddressUndoPayload>(logEntry)
      const before = payload?.before
      if (!before) return
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      let address!: CustomerAddress
      await withAtomicFlush(em, [
        async () => { address = await restoreAddressRecord(em, ctx, before) },
        async () => {
          if (before.isPrimary) {
            await enforcePrimaryAddress(em, before.entityId, before.id, {
              tenantId: before.tenantId, organizationId: before.organizationId,
            })
          }
        },
      ], { transaction: true })

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity: address,
        identifiers: {
          id: address.id,
          organizationId: address.organizationId,
          tenantId: address.tenantId,
        },
        indexer: addressCrudIndexer,
        events: addressCrudEvents,
      })
    },
  }

registerCommand(createAddressCommand)
registerCommand(updateAddressCommand)
registerCommand(deleteAddressCommand)
