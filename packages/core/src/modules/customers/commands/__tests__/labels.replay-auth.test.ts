/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  commandRegistry,
  evaluateCommandReplayAuthorization,
  type CommandHandler,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerEntity,
  CustomerLabel,
  CustomerLabelAssignment,
} from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => {
    return em.findOne(entity, where)
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => undefined),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

import '../labels'
import '../dealStatusVocabulary'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const LABEL_ID = '55555555-5555-4555-8555-555555555555'
const ENTITY_ID = '66666666-6666-4666-8666-666666666666'
const ASSIGNMENT_ID = '77777777-7777-4777-8777-777777777777'

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Expected command handler ${id}`)
  return handler
}

function makeRbac(grantedFeatures: readonly string[]): ReplayRbacService {
  const granted = new Set(grantedFeatures)
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (_em: unknown, _userId: string, required: string[]) =>
        required.every((feature) => granted.has(feature)),
    ),
  }
}

function makeEm(records: {
  label?: Record<string, unknown> | null
  entity?: Record<string, unknown> | null
  assignment?: Record<string, unknown> | null
}) {
  const em = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (entityClass: unknown, where: Record<string, unknown>) => {
      if (entityClass === CustomerLabel && where.id === LABEL_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID) return records.label ?? null
        return null
      }
      if (entityClass === CustomerEntity && where.id === ENTITY_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID && where.deletedAt === null) {
          return records.entity ?? null
        }
        return null
      }
      if (entityClass === CustomerLabelAssignment && where.id === ASSIGNMENT_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID) return records.assignment ?? null
        return null
      }
      return null
    }),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
  }
  return em as unknown as EntityManager & { remove: jest.Mock; flush: jest.Mock }
}

function makeCtx(
  em: EntityManager,
  rbac: ReplayRbacService,
  overrides: {
    userId?: string
    organizationId?: string
  } = {},
): CommandRuntimeContext {
  const userId = overrides.userId ?? OWNER_ID
  const orgId = overrides.organizationId ?? ORG_ID
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        if (name === 'dataEngine') return {}
        return undefined
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: userId,
      tenantId: TENANT_ID,
      orgId,
      email: 'user@example.com',
      roles: ['employee'],
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: orgId,
      allowedIds: [orgId],
      filterIds: [orgId],
    },
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
    transactionalEm: em,
  }
}

describe('customers.labels.* replay authorization & scoped undo', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
  })

  it('enforces label ownership and tenant/org scope on customers.labels.create undo & redo', async () => {
    const handler = getHandler('customers.labels.create')
    const labelSnapshot = {
      id: LABEL_ID,
      slug: 'vip',
      label: 'VIP',
      userId: OWNER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const em = makeEm({ label: labelSnapshot })
    const rbac = makeRbac(['customers.people.manage'])
    const logEntry: CommandUndoLogEntry = {
      id: 'log-label-create',
      commandId: 'customers.labels.create',
      resourceId: LABEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: OWNER_ID,
      commandPayload: {
        __redoInput: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID, slug: 'vip', label: 'VIP' },
        undo: { after: labelSnapshot },
      },
    }

    // Owner allowed on undo & redo
    const ownerCtx = makeCtx(em, rbac, { userId: OWNER_ID })
    await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
    await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
    expect(
      (await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: ownerCtx,
        em,
        rbacService: rbac,
      })).allowed,
    ).toBe(true)

    // Non-owner denied on undo & redo
    const nonOwnerCtx = makeCtx(em, rbac, { userId: OTHER_USER_ID })
    await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: nonOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: nonOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })

    // Organization scope mismatch denied
    const wrongOrgCtx = makeCtx(em, rbac, { userId: OWNER_ID, organizationId: OTHER_ORG_ID })
    await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 403 })

    // Scoped create.undo lookup
    await handler.undo!({ input: {}, ctx: ownerCtx, logEntry })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      CustomerLabel,
      { id: LABEL_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(em.remove).toHaveBeenCalledWith(labelSnapshot)
  })

  it.each([
    ['company' as const, 'customers.companies.manage', 'customers.people.manage'],
    ['person' as const, 'customers.people.manage', 'customers.companies.manage'],
  ])(
    'enforces live CustomerEntity.kind (%s -> %s, denying %s) and label ownership on assign/unassign undo & redo',
    async (entityKind, requiredFeature, wrongFeature) => {
      const labelRow = { id: LABEL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID }
      const entityRow = { id: ENTITY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: entityKind, deletedAt: null }
      const assignmentSnapshot = {
        id: ASSIGNMENT_ID,
        labelId: LABEL_ID,
        entityId: ENTITY_ID,
        userId: OWNER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        createdAt: '2026-01-01T00:00:00.000Z',
        entityKind,
      }

      for (const commandId of ['customers.labels.assign', 'customers.labels.unassign'] as const) {
        const handler = getHandler(commandId)
        const em = makeEm({ label: labelRow, entity: entityRow, assignment: assignmentSnapshot })
        const logEntry: CommandUndoLogEntry = {
          id: `log-${commandId}`,
          commandId,
          resourceId: ASSIGNMENT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: OWNER_ID,
          commandPayload: {
            undo: commandId === 'customers.labels.assign'
              ? { after: assignmentSnapshot }
              : { before: assignmentSnapshot },
          },
        }

        // Wrong entity-kind feature denied on undo & redo
        const wrongRbac = makeRbac([wrongFeature])
        const wrongCtx = makeCtx(em, wrongRbac)
        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })

        // Right feature + owner allowed on undo & redo
        const rightRbac = makeRbac([requiredFeature])
        const rightCtx = makeCtx(em, rightRbac)
        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()
        expect(
          (await evaluateCommandReplayAuthorization({
            handler,
            operation: 'redo',
            logEntry,
            ctx: rightCtx,
            em,
            rbacService: rightRbac,
          })).allowed,
        ).toBe(true)

        // Non-owner denied even with right feature
        const nonOwnerCtx = makeCtx(em, rightRbac, { userId: OTHER_USER_ID })
        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: nonOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: nonOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      }
    },
  )

  it('fails closed when live CustomerEntity cannot be resolved and scopes assign.undo by tenantId + organizationId', async () => {
    const assignHandler = getHandler('customers.labels.assign')
    const labelRow = { id: LABEL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID }
    const assignmentSnapshot = {
      id: ASSIGNMENT_ID,
      labelId: LABEL_ID,
      entityId: ENTITY_ID,
      userId: OWNER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      entityKind: 'person' as const,
    }
    const em = makeEm({ label: labelRow, entity: null, assignment: assignmentSnapshot })
    const rbac = makeRbac(['customers.people.manage', 'customers.companies.manage'])
    const ctx = makeCtx(em, rbac)
    const logEntry: CommandUndoLogEntry = {
      id: 'log-assign-missing-entity',
      commandId: 'customers.labels.assign',
      resourceId: ASSIGNMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: OWNER_ID,
      commandPayload: { undo: { after: assignmentSnapshot } },
    }

    await expect(assignHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry })).rejects.toMatchObject({ status: 403 })

    // Scoped assign.undo lookup
    ;(findOneWithDecryption as jest.Mock).mockClear()
    await assignHandler.undo!({ input: {}, ctx, logEntry })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      CustomerLabelAssignment,
      { id: ASSIGNMENT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(em.remove).toHaveBeenCalledWith(assignmentSnapshot)
  })

  it('denies customers.labels.unassign redo with 403 when redoInput.entityId mismatches the logged snapshot target', async () => {
    const unassignHandler = getHandler('customers.labels.unassign')
    const OTHER_ENTITY_ID = '88888888-8888-4888-8888-888888888888'
    const labelRow = { id: LABEL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID }
    const entityRow = { id: ENTITY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'person', deletedAt: null }
    const assignmentSnapshot = {
      id: ASSIGNMENT_ID,
      labelId: LABEL_ID,
      entityId: ENTITY_ID,
      userId: OWNER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      entityKind: 'person' as const,
    }
    const em = makeEm({ label: labelRow, entity: entityRow, assignment: assignmentSnapshot })
    const rbac = makeRbac(['customers.people.manage', 'customers.companies.manage'])
    const ctx = makeCtx(em, rbac)
    const logEntry: CommandUndoLogEntry = {
      id: 'log-unassign-redo-mismatch',
      commandId: 'customers.labels.unassign',
      resourceId: ASSIGNMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: OWNER_ID,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          labelId: LABEL_ID,
          entityId: OTHER_ENTITY_ID,
        },
        undo: { before: assignmentSnapshot },
      },
    }

    await expect(
      unassignHandler.authorizeReplay!({
        operation: 'redo',
        input: {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          labelId: LABEL_ID,
          entityId: OTHER_ENTITY_ID,
        },
        ctx,
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('declares tenantWide customers.deals.manage on customers.settings.save_deal_status_vocabulary', () => {
    const handler = getHandler('customers.settings.save_deal_status_vocabulary')
    expect(handler.replayAuthorization).toEqual({
      features: ['customers.deals.manage'],
      tenantWide: true,
    })
  })
})
