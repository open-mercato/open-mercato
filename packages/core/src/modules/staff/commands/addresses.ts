import { readAddressCoordinates, storeAddressCoordinates } from '../lib/addressCoordinates'
import { LockMode, FlushMode } from '@mikro-orm/core'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, buildChanges, requireId } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { StaffTeamMember, StaffTeamMemberAddress } from '../data/entities'
import {
  staffTeamMemberAddressCreateSchema,
  staffTeamMemberAddressUpdateSchema,
  type StaffTeamMemberAddressCreateInput,
  type StaffTeamMemberAddressUpdateInput,
} from '../data/validators'
import { staffTeamMemberAddressCrudEvents } from '../lib/crud'
import {
  applyScopeToWhere,
  resolveCommandActorScope,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitStaffCommandScope,
  extractUndoPayload,
  requireTeamMember,
  scopedStaffSnapshotWhere,
  scopeForDecryption,
  staffSnapshotDecryptionScope,
  staffSnapshotScopeFromContext,
  staffSnapshotScopeFromSnapshot,
  type StaffSnapshotScope,
} from './shared'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'

const addressCrudIndexer: CrudIndexerConfig<StaffTeamMemberAddress> = {
  entityType: E.staff.staff_team_member_address,
}

type AddressSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  memberId: string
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
  isPrimary: boolean
}

type AddressUndoPayload = {
  before?: AddressSnapshot | null
  after?: AddressSnapshot | null
}

async function loadAddressSnapshot(em: EntityManager, id: string, scope?: StaffSnapshotScope | null): Promise<AddressSnapshot | null> {
  const address = await findOneWithDecryption(em, StaffTeamMemberAddress, scopedStaffSnapshotWhere(id, scope), undefined, staffSnapshotDecryptionScope(scope))
  if (!address) return null
  return {
    id: address.id,
    organizationId: address.organizationId,
    tenantId: address.tenantId,
    memberId: typeof address.member === 'string' ? address.member : address.member.id,
    name: address.name ?? null,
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
    ...readAddressCoordinates(address),
    isPrimary: address.isPrimary,
  }
}

async function flushAddress(em: EntityManager, address: StaffTeamMemberAddress): Promise<void> {
  if (!address.isPrimary) return em.flush()
  const memberId = typeof address.member === 'string' ? address.member : address.member.id
  const scope = { tenantId: address.tenantId, organizationId: address.organizationId }
  // Serialize all primary changes on the parent, including the first primary
  // where there is no existing address row to lock.
  await withAtomicFlush(em, [
    async () => {
      const member = await findOneWithDecryption(em, StaffTeamMember, { id: memberId, ...scope, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, flushMode: FlushMode.COMMIT }, scope)
      if (!member) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(404, {
          error: translate('staff.teamMembers.form.errors.notFound', 'Team member not found.'),
        })
      }
    },
    async () => {
      await em.nativeUpdate(StaffTeamMemberAddress,
        { ...scope, member: memberId, id: { $ne: address.id }, isPrimary: true },
        { isPrimary: false },
      )
    },
  ], { transaction: true })
}

const createAddressCommand: CommandHandler<StaffTeamMemberAddressCreateInput, { addressId: string }> = {
  id: 'staff.team-member-addresses.create',
  replayAuthorization: { features: ['staff.manage_team'] },
  async execute(rawInput, ctx) {
    const parsed = staffTeamMemberAddressCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = commandInputScope(ctx, parsed.tenantId, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const member = await requireTeamMember(em, parsed.entityId, scope)
    ensureTenantScope(ctx, member.tenantId)
    ensureOrganizationScope(ctx, member.organizationId)

    const address = em.create(StaffTeamMemberAddress, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      member,
      name: parsed.name ?? null,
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
      ...storeAddressCoordinates(parsed),
      isPrimary: parsed.isPrimary ?? false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(address)
    await flushAddress(em, address)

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
      events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
    })

    return { addressId: address.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadAddressSnapshot(em, result.addressId, staffSnapshotScopeFromContext(ctx))
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const snapshot = snapshots.after as AddressSnapshot | undefined
    return {
      actionLabel: translate('staff.audit.teamMemberAddresses.create', 'Create address'),
      resourceKind: 'staff.team_member_address',
      resourceId: result.addressId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: snapshot?.memberId ?? null,
      tenantId: snapshot?.tenantId ?? null,
      organizationId: snapshot?.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
        } satisfies AddressUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AddressUndoPayload>(logEntry)
    const after = payload?.after
    const addressId = after?.id ?? logEntry?.resourceId ?? null
    if (!addressId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = staffSnapshotScopeFromSnapshot(after) ?? staffSnapshotScopeFromContext(ctx)
    const address = await findOneWithDecryption(em, StaffTeamMemberAddress, scopedStaffSnapshotWhere(addressId, scope), undefined, staffSnapshotDecryptionScope(scope))
    if (address) {
      em.remove(address)
      await em.flush()
      await emitCrudUndoSideEffects({
        dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
        action: 'deleted',
        entity: address,
        identifiers: { id: address.id, tenantId: address.tenantId, organizationId: address.organizationId },
        events: staffTeamMemberAddressCrudEvents,
        indexer: addressCrudIndexer,
      })
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<AddressSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for address create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshotScope = staffSnapshotScopeFromSnapshot(after)
    const member = await requireTeamMember(
      em,
      after.memberId,
      explicitStaffCommandScope(after.tenantId, after.organizationId),
    )
    let address = await findOneWithDecryption(em, StaffTeamMemberAddress, scopedStaffSnapshotWhere(after.id, snapshotScope), undefined, staffSnapshotDecryptionScope(snapshotScope))
    if (!address) {
      address = em.create(StaffTeamMemberAddress, {
        id: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        member,
        name: after.name,
        purpose: after.purpose,
        companyName: after.companyName,
        addressLine1: after.addressLine1,
        addressLine2: after.addressLine2,
        buildingNumber: after.buildingNumber,
        flatNumber: after.flatNumber,
        city: after.city,
        region: after.region,
        postalCode: after.postalCode,
        country: after.country,
        ...storeAddressCoordinates(after),
        isPrimary: after.isPrimary,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(address)
    } else {
      address.member = member
      address.name = after.name
      address.purpose = after.purpose
      address.companyName = after.companyName
      address.addressLine1 = after.addressLine1
      address.addressLine2 = after.addressLine2
      address.buildingNumber = after.buildingNumber
      address.flatNumber = after.flatNumber
      address.city = after.city
      address.region = after.region
      address.postalCode = after.postalCode
      address.country = after.country
      Object.assign(address, storeAddressCoordinates(after))
      address.isPrimary = after.isPrimary
    }
    await flushAddress(em, address)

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
      events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
    })

    return { addressId: address.id }
  },
}

const updateAddressCommand: CommandHandler<StaffTeamMemberAddressUpdateInput, { addressId: string }> = {
  id: 'staff.team-member-addresses.update',
  replayAuthorization: { features: ['staff.manage_team'] },
  async prepare(rawInput, ctx) {
    const parsed = staffTeamMemberAddressUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAddressSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = staffTeamMemberAddressUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)
    const address = await findOneWithDecryption(em, StaffTeamMemberAddress, applyScopeToWhere<StaffTeamMemberAddress>({ id: parsed.id }, scope), undefined, scopeForDecryption(scope))
    if (!address) throw new CrudHttpError(404, { error: 'Address not found' })
    ensureTenantScope(ctx, address.tenantId)
    ensureOrganizationScope(ctx, address.organizationId)

    if (parsed.entityId !== undefined) {
      const member = await requireTeamMember(em, parsed.entityId, scope)
      ensureTenantScope(ctx, member.tenantId)
      ensureOrganizationScope(ctx, member.organizationId)
      address.member = member
    }
    if (parsed.name !== undefined) address.name = parsed.name ?? null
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
    if (parsed.latitude !== undefined || parsed.longitude !== undefined) {
      Object.assign(address, storeAddressCoordinates(parsed, address))
    }
    if (parsed.isPrimary !== undefined) address.isPrimary = parsed.isPrimary

    await flushAddress(em, address)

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
      events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
    })

    return { addressId: address.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadAddressSnapshot(em, result.addressId, staffSnapshotScopeFromContext(ctx))
  },
  buildLog: async ({ snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as AddressSnapshot | undefined
    if (!before) return null
    const afterSnapshot = snapshots.after as AddressSnapshot | undefined
    const changes =
      afterSnapshot && before
        ? buildChanges(
            before as unknown as Record<string, unknown>,
            afterSnapshot as unknown as Record<string, unknown>,
            [
              'memberId',
              'name',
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
            ],
          )
        : {}
    return {
      actionLabel: translate('staff.audit.teamMemberAddresses.update', 'Update address'),
      resourceKind: 'staff.team_member_address',
      resourceId: before.id,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: before.memberId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      changes,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies AddressUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AddressUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshotScope = staffSnapshotScopeFromSnapshot(before)
    let address = await findOneWithDecryption(em, StaffTeamMemberAddress, scopedStaffSnapshotWhere(before.id, snapshotScope), undefined, staffSnapshotDecryptionScope(snapshotScope))
    const member = await requireTeamMember(
      em,
      before.memberId,
      explicitStaffCommandScope(before.tenantId, before.organizationId),
    )

    if (!address) {
      address = em.create(StaffTeamMemberAddress, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        member,
        name: before.name,
        purpose: before.purpose,
        companyName: before.companyName,
        addressLine1: before.addressLine1,
        addressLine2: before.addressLine2,
        buildingNumber: before.buildingNumber,
        flatNumber: before.flatNumber,
        city: before.city,
        region: before.region,
        postalCode: before.postalCode,
        country: before.country,
        ...storeAddressCoordinates(before),
        isPrimary: before.isPrimary,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(address)
    } else {
      address.member = member
      address.name = before.name
      address.purpose = before.purpose
      address.companyName = before.companyName
      address.addressLine1 = before.addressLine1
      address.addressLine2 = before.addressLine2
      address.buildingNumber = before.buildingNumber
      address.flatNumber = before.flatNumber
      address.city = before.city
      address.region = before.region
      address.postalCode = before.postalCode
      address.country = before.country
      Object.assign(address, storeAddressCoordinates(before))
      address.isPrimary = before.isPrimary
    }
    await flushAddress(em, address)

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
      events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
    })
  },
}

const deleteAddressCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { addressId: string }> =
  {
    id: 'staff.team-member-addresses.delete',
    replayAuthorization: { features: ['staff.manage_team'] },
    async prepare(input, ctx) {
      const id = requireId(input, 'Address id required')
      const em = (ctx.container.resolve('em') as EntityManager)
      const snapshot = await loadAddressSnapshot(em, id, staffSnapshotScopeFromContext(ctx))
      return snapshot ? { before: snapshot } : {}
    },
    async execute(input, ctx) {
      const id = requireId(input, 'Address id required')
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const scope = await resolveCommandActorScope(ctx)
      const address = await findOneWithDecryption(em, StaffTeamMemberAddress, applyScopeToWhere<StaffTeamMemberAddress>({ id }, scope), undefined, scopeForDecryption(scope))
      if (!address) throw new CrudHttpError(404, { error: 'Address not found' })
      ensureTenantScope(ctx, address.tenantId)
      ensureOrganizationScope(ctx, address.organizationId)
      em.remove(address)
      await em.flush()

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
        events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
      })
      return { addressId: address.id }
    },
    buildLog: async ({ snapshots }) => {
      const before = snapshots.before as AddressSnapshot | undefined
      if (!before) return null
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('staff.audit.teamMemberAddresses.delete', 'Delete address'),
        resourceKind: 'staff.team_member_address',
        resourceId: before.id,
        parentResourceKind: 'staff.teamMember',
        parentResourceId: before.memberId ?? null,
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
      const snapshotScope = staffSnapshotScopeFromSnapshot(before)
      const member = await requireTeamMember(
        em,
        before.memberId,
        explicitStaffCommandScope(before.tenantId, before.organizationId),
      )
      let address = await findOneWithDecryption(em, StaffTeamMemberAddress, scopedStaffSnapshotWhere(before.id, snapshotScope), undefined, staffSnapshotDecryptionScope(snapshotScope))
      if (!address) {
        address = em.create(StaffTeamMemberAddress, {
          id: before.id,
          organizationId: before.organizationId,
          tenantId: before.tenantId,
          member,
          name: before.name,
          purpose: before.purpose,
          companyName: before.companyName,
          addressLine1: before.addressLine1,
          addressLine2: before.addressLine2,
          buildingNumber: before.buildingNumber,
          flatNumber: before.flatNumber,
          city: before.city,
          region: before.region,
          postalCode: before.postalCode,
          country: before.country,
          ...storeAddressCoordinates(before),
          isPrimary: before.isPrimary,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        em.persist(address)
      } else {
        address.member = member
        address.name = before.name
        address.purpose = before.purpose
        address.companyName = before.companyName
        address.addressLine1 = before.addressLine1
        address.addressLine2 = before.addressLine2
        address.buildingNumber = before.buildingNumber
        address.flatNumber = before.flatNumber
        address.city = before.city
        address.region = before.region
        address.postalCode = before.postalCode
        address.country = before.country
        Object.assign(address, storeAddressCoordinates(before))
        address.isPrimary = before.isPrimary
      }
      await flushAddress(em, address)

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
        events: staffTeamMemberAddressCrudEvents,
      indexer: addressCrudIndexer,
      })
    },
  }

registerCommand(createAddressCommand)
registerCommand(updateAddressCommand)
registerCommand(deleteAddressCommand)
