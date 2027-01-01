/** @jest-environment node */

import { describe, expect, it, jest, beforeEach } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { transactionStub } from './support/transactionStub'
import { AccessScopeGrant } from '../data/entities'
import { defineCommandBinding, defineFieldBinding, defineParentBinding, defineRelationshipBinding, defineRoute } from '../lib/declarations'
import { ACCESS_SCOPE_ERROR_CODES, createDeclaredCommandBefore, createDeclaredCommandBeforeUndo, createDeclaredRouteBefore } from '../lib/recordInterceptors'
import { ACCESS_SCOPE_FIELD_QUERY_DENIED } from '../lib/fieldAccess'
import { ACCESS_SCOPE_FIELD_READ_ONLY } from '../lib/fieldWrites'
import { createActionLogFilterFieldBefore } from '../services/fieldResponseInterceptors'
import { createFieldWriteBeforeUndo } from '../services/fieldWrites'
import { revealField } from '../services/fieldReveal'
import { AccessScopeGrantSync } from '../services/accessScopeGrantSync'
import { createGrantCommand, deleteGrantCommand, updateGrantCommand } from '../commands/grants'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-00000000000a'
const ORG_B = '20000000-0000-4000-8000-00000000000b'
const USER = '30000000-0000-4000-8000-000000000001'
const ROLE = '40000000-0000-4000-8000-000000000001'
const GRANT_ID = '50000000-0000-4000-8000-000000000001'
const DEAL_ID = '60000000-0000-4000-8000-000000000001'
const DEAL_ENTITY = 'customers:customer_deal'
const LINE_ENTITY = 'customers:customer_deal_line_item'

describe('C2 & H4 — grant delete/narrowing anti-escalation and replay authorization', () => {
  it('checks restored OSS role access when deleting the last replacesGeneral:false role_assignment grant', async () => {
    const storedGrant = {
      id: GRANT_ID,
      tenantId: TENANT,
      subjectKind: 'role_assignment' as const,
      subjectId: USER,
      roleId: ROLE,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: false,
      restrictions: {},
      source: 'manual' as const,
      note: null,
      updatedAt: new Date('2026-12-10T00:00:00Z'),
      deletedAt: null,
    }
    const em = {
      ...transactionStub(),
      fork() { return this },
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeGrant) {
          if (where.id === GRANT_ID) return storedGrant
          return null
        }
        if ((entity as { name?: string })?.name === 'UserRole') return { id: 'ur-1', user: USER, role: ROLE }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === AccessScopeGrant) return []
        if ((entity as { name?: string })?.name === 'RoleAcl') {
          return [{ role: ROLE, tenantId: TENANT, isSuperAdmin: false, featuresJson: ['customers.deals.view', 'customers.deals.manage'], organizationsJson: null }]
        }
        if ((entity as { name?: string })?.name === 'Organization') {
          return [{ id: ORG_A, ancestorIds: [] }, { id: ORG_B, ancestorIds: [] }]
        }
        return []
      }),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    // Actor only holds ORG_A for customers.deals.view (cannot restore tenant-wide ORG_B + deals.manage!)
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['customers.deals.view', 'customers.deals.manage'], organizations: [ORG_A] })),
      userHasAllFeatures: jest.fn(async () => true),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.map((o) => o.id).filter((id) => id === ORG_A),
      })),
      resolveFeatureRestrictionScope: jest.fn(async () => ({})),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined),
    }
    const ctx = { container, auth: { sub: 'actor-1', tenantId: TENANT, orgId: ORG_A } } as unknown as CommandRuntimeContext

    await expect(deleteGrantCommand.execute({ id: GRANT_ID }, ctx)).rejects.toMatchObject({
      status: 403,
      body: expect.objectContaining({ code: 'ACCESS_SCOPE_ESCALATION' }),
    })
    expect(storedGrant.deletedAt).toBeNull()
  })

  it('rejects featurePatterns narrowing updates that drop restrictions on omitted features', async () => {
    const storedGrant = {
      id: GRANT_ID,
      tenantId: TENANT,
      subjectKind: 'role_assignment' as const,
      subjectId: USER,
      roleId: ROLE,
      featurePatterns: ['customers.deals.view', 'customers.deals.manage'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: false,
      restrictions: { sales_pipeline: ['pipe-a'] },
      source: 'manual' as const,
      note: null,
      updatedAt: new Date('2026-12-10T00:00:00Z'),
      deletedAt: null,
    }
    const em = {
      ...transactionStub(),
      fork() { return this },
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeGrant && where.id === GRANT_ID) return storedGrant
        if ((entity as { name?: string })?.name === 'UserRole') return { id: 'ur-1', user: USER, role: ROLE }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if ((entity as { name?: string })?.name === 'RoleAcl') {
          return [{ role: ROLE, tenantId: TENANT, isSuperAdmin: false, featuresJson: ['customers.deals.view', 'customers.deals.manage'], organizationsJson: [ORG_A] }]
        }
        if ((entity as { name?: string })?.name === 'Organization') return [{ id: ORG_A, ancestorIds: [] }]
        return []
      }),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    // Actor is restricted to pipe-a on customers.deals.manage — narrowing featurePatterns to drop deals.manage releases pipe-a
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['customers.deals.view', 'customers.deals.manage'], organizations: [ORG_A] })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.map((o) => o.id).filter((id) => id === ORG_A),
      })),
      resolveFeatureRestrictionScope: jest.fn(async () => ({ sales_pipeline: ['pipe-a'] })),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined),
    }
    const ctx = { container, auth: { sub: 'actor-1', tenantId: TENANT, orgId: ORG_A } } as unknown as CommandRuntimeContext

    await expect(updateGrantCommand.execute({
      id: GRANT_ID,
      featurePatterns: ['customers.deals.view'],
    }, ctx)).rejects.toMatchObject({
      status: 403,
      body: expect.objectContaining({ code: 'ACCESS_SCOPE_ESCALATION', reason: 'restriction', feature: 'customers.deals.manage' }),
    })
  })

  it('fails closed in authorizeReplay when snapshots are missing and validates undo of create via restored access', async () => {
    const ctx = {
      container: { resolve: () => undefined },
      auth: { sub: 'actor-1', tenantId: TENANT, orgId: ORG_A },
    } as unknown as CommandRuntimeContext

    await expect(createGrantCommand.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: { commandPayload: {} } as never,
    })).rejects.toMatchObject({ status: 403, body: expect.objectContaining({ code: 'ACCESS_SCOPE_ESCALATION' }) })
  })

  it('B5, M8, M34: enforces auth.users.edit, blocks update-undo resurrection/stale replay, and validates dimensions on grant replay', async () => {
    const baseSnapshot = {
      id: GRANT_ID,
      tenantId: TENANT,
      subjectKind: 'role_assignment' as const,
      subjectId: USER,
      roleId: ROLE,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: true,
      restrictions: {},
      source: 'manual' as const,
      note: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    const afterSnapshot = { ...baseSnapshot, note: 'edited', updatedAt: '2026-12-02T00:00:00.000Z' }
    let liveRow: Record<string, unknown> | null = null
    const em = {
      ...transactionStub(),
      fork: () => em,
      findOne: jest.fn(async (entity: { name?: string }, filter: Record<string, unknown>) => {
        if (entity.name === 'AccessScopeGrant') {
          if (filter.deletedAt === null) return liveRow
          return liveRow ?? { ...baseSnapshot, deletedAt: new Date(), updatedAt: new Date(afterSnapshot.updatedAt) }
        }
        if (entity.name === 'User') return { id: USER, tenantId: TENANT }
        if (entity.name === 'Role') return { id: ROLE, tenantId: TENANT }
        if (entity.name === 'UserRole') return { id: 'ur-1', user: USER, role: ROLE }
        if (entity.name === 'RoleAcl') return { role: ROLE, tenantId: TENANT, featuresJson: ['customers.deals.view'], organizationsJson: null }
        return null
      }),
      find: jest.fn(async (entity: { name?: string }) => {
        if (entity.name === 'Organization') return [{ id: ORG_A, tenant: TENANT, ancestorIds: [] }]
        return []
      }),
      flush: jest.fn(async () => undefined),
    }
    const checkedFeatureSets: string[][] = []
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_actor: string, features: string[]) => {
        checkedFeatureSets.push([...features])
        return features.includes('access_scopes.grants.manage') && features.includes('auth.users.edit')
      }),
      loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })),
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined),
    }
    const ctx = { container, auth: { sub: 'actor-1', tenantId: TENANT, orgId: ORG_A } } as unknown as CommandRuntimeContext

    // M8: missing auth.users.edit is rejected
    rbacService.userHasAllFeatures.mockResolvedValueOnce(false)
    await expect(deleteGrantCommand.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: baseSnapshot, after: null } } } as never,
    })).rejects.toMatchObject({ status: 403, body: expect.objectContaining({ code: 'ACCESS_SCOPE_ESCALATION' }) })
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'actor-1',
      ['access_scopes.grants.manage', 'auth.users.edit'],
      { tenantId: TENANT, organizationId: null },
    )

    // B5: update-undo when live grant was soft-deleted fails closed with 409 (no resurrection)
    liveRow = null
    await expect(updateGrantCommand.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: baseSnapshot, after: afterSnapshot } } } as never,
    })).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'ACCESS_SCOPE_REPLAY_CONFLICT' }) })

    await expect(updateGrantCommand.undo!({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: baseSnapshot, after: afterSnapshot } } } as never,
    })).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'ACCESS_SCOPE_REPLAY_CONFLICT' }) })

    // B5: delete-undo with an unknown restriction dimension fails closed with 400
    await expect(deleteGrantCommand.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: {
        commandPayload: {
          undo: { before: { ...baseSnapshot, restrictions: { deleted_custom_dim: ['v1'] } }, after: null },
        },
      } as never,
    })).rejects.toMatchObject({ status: 400 })

    // B5 + M34: valid update-undo on matching live row passes authorizeReplay
    liveRow = { ...afterSnapshot, deletedAt: null, updatedAt: new Date(afterSnapshot.updatedAt) }
    await expect(updateGrantCommand.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: baseSnapshot, after: afterSnapshot } } } as never,
    })).resolves.toBeUndefined()
  })
})

describe('H4, H5 & M7 — beforeUndo interceptors, parent write on child mutations, and 404 anti-enumeration', () => {
  it('blocks record-scope undo when write scope is denied and ignores audit_logs.undo_self route feature', async () => {
    const commands = new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ])
    const bindingsOf = () => ({
      entityId: DEAL_ENTITY,
      restrictions: [],
      relationship: { ...defineRelationshipBinding({ entityId: DEAL_ENTITY, owner: ['owner_user_id'], recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' } }), moduleId: 'access_scopes' },
      parent: null,
      fields: [],
    })
    const seenWriteFeatures: string[][] = []
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => commands,
      bindingsOf,
      createGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      createWriteGuard: (_container, subject) => {
        if (subject?.kind === 'principal') seenWriteFeatures.push([...subject.requiredFeatures])
        return { isActive: true, canRead: async () => false, filterIds: async () => [] }
      },
      resolveScope: async () => null,
      verifyRecordReadable: async () => true,
    })

    const request = new Request('http://localhost/api/audit-logs/actions/undo', { method: 'POST' })
    bindRouteFeatureContext(request, { requireFeatures: ['audit_logs.undo_self'], effectiveOrganizationId: ORG_A })
    const context = {
      commandId: 'customers.deals.update',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
      request,
    } as CommandInterceptorContext

    const result = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: { id: DEAL_ID, title: 'Old' } },
      undoToken: 'tok-1',
    }, context)

    expect(seenWriteFeatures).toEqual([['customers.deals.manage']])
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      body: expect.objectContaining({ code: ACCESS_SCOPE_ERROR_CODES.writeDenied }),
    })
  })

  it('blocks field-writes undo when restoring snapshotBefore overwrites a read-only/masked governed field', async () => {
    const commands = new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ])
    const bindingsOf = () => ({
      entityId: DEAL_ENTITY,
      restrictions: [],
      relationship: null,
      parent: null,
      fields: [{ ...defineFieldBinding({ entityId: DEAL_ENTITY, readFeature: 'customers.deals.view', fields: ['value_amount'] }), moduleId: 'access_scopes' }],
    })
    const beforeUndo = createFieldWriteBeforeUndo({
      commands: () => commands,
      bindingsOf,
      resolveFieldAccess: async () => ({
        governed: new Map([['value_amount', [{ field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]]]),
        derived: new Set(),
        cell: () => ({ level: 'masked', policy: { field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }, reason: 'policy' }),
        canReveal: () => false,
        canWrite: () => false,
      }),
      loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { value_amount: 5000 } }]]),
    })

    const result = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: { id: DEAL_ID, valueAmount: 9999 } },
      undoToken: 'tok-2',
    }, {
      commandId: 'customers.deals.update',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)

    expect(result).toMatchObject({
      ok: false,
      status: 403,
      body: expect.objectContaining({ code: ACCESS_SCOPE_FIELD_READ_ONLY }),
    })
  })

  describe('undo of a change that set a protected custom field for the first time', () => {
    const FIELD = 'cf:secret_note'
    const policy = { field: FIELD, defaultAccess: 'hidden' as const, maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }
    const runUndo = async (options: {
      after: Record<string, unknown>
      stored: Record<string, unknown>
      canWrite?: boolean
      payloadOnly?: boolean
    }) => {
      const beforeUndo = createFieldWriteBeforeUndo({
        commands: () => new Map([
          ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
        ]),
        bindingsOf: () => ({
          entityId: DEAL_ENTITY,
          restrictions: [],
          relationship: null,
          parent: null,
          fields: [{ ...defineFieldBinding({ entityId: DEAL_ENTITY, readFeature: 'customers.deals.view', fields: [FIELD] }), moduleId: 'access_scopes' }],
        }),
        resolveFieldAccess: async () => ({
          governed: new Map([[FIELD, [policy]]]),
          derived: new Set(),
          cell: () => ({ level: 'hidden', policy, reason: 'policy' }),
          canReveal: () => false,
          canWrite: () => options.canWrite === true,
        }),
        loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: options.stored }]]),
      })
      const before = { deal: { id: DEAL_ID, title: 'Old title' }, custom: { open_note: 'x' } }
      const after = { deal: { id: DEAL_ID, title: 'New title' }, ...options.after }
      return beforeUndo({
        input: { id: DEAL_ID },
        logEntry: options.payloadOnly
          ? { resourceId: DEAL_ID, commandPayload: { undo: { before, after } } }
          : { resourceId: DEAL_ID, snapshotBefore: before, snapshotAfter: after },
        undoToken: 'tok-first-set',
      }, {
        commandId: 'customers.deals.update',
        auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
        selectedOrganizationId: ORG_A,
        container: {} as AwilixContainer,
      } as CommandInterceptorContext)
    }
    const denied = { ok: false, status: 403, body: { code: ACCESS_SCOPE_FIELD_READ_ONLY, fields: [FIELD] } }

    it.each([
      ['an object of custom values', { custom: { open_note: 'x', secret_note: 'classified' } }, 'classified'],
      ['a list of custom field entries', { customFields: [{ key: 'secret_note', value: 'classified' }] }, 'classified'],
      ['a multi-value field', { custom: { secret_note: ['a', 'b'] } }, ['a', 'b']],
    ])('is refused without the edit right (%s)', async (_label, after, stored) => {
      expect(await runUndo({ after, stored: { [FIELD]: stored } })).toMatchObject(denied)
      expect(await runUndo({ after, stored: { [FIELD]: stored }, payloadOnly: true })).toMatchObject(denied)
    })

    it('is allowed with the edit right, when the field is empty again, or when the change did not set it', async () => {
      const after = { custom: { open_note: 'x', secret_note: 'classified' } }
      expect(await runUndo({ after, stored: { [FIELD]: 'classified' }, canWrite: true })).toBeUndefined()
      expect(await runUndo({ after, stored: {} })).toBeUndefined()
      expect(await runUndo({ after, stored: { [FIELD]: null } })).toBeUndefined()
      expect(await runUndo({ after: { custom: { open_note: 'y' } }, stored: { [FIELD]: 'classified' } })).toBeUndefined()
    })
  })

  it('allows field-writes undo when masked/hidden fields in snapshotBefore are unchanged from stored values', async () => {
    const commands = new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ])
    const bindingsOf = () => ({
      entityId: DEAL_ENTITY,
      restrictions: [],
      relationship: null,
      parent: null,
      fields: [{ ...defineFieldBinding({ entityId: DEAL_ENTITY, readFeature: 'customers.deals.view', fields: ['value_amount', 'cf:secret_note'] }), moduleId: 'access_scopes' }],
    })
    const beforeUndo = createFieldWriteBeforeUndo({
      commands: () => commands,
      bindingsOf,
      resolveFieldAccess: async () => ({
        governed: new Map([
          ['value_amount', [{ field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]],
          ['cf:secret_note', [{ field: 'cf:secret_note', defaultAccess: 'hidden', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]],
        ]),
        derived: new Set(),
        cell: (field) => ({
          level: field === 'value_amount' ? 'masked' : 'hidden',
          policy: { field, defaultAccess: field === 'value_amount' ? 'masked' : 'hidden', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false },
          reason: 'policy',
        }),
        canReveal: () => false,
        canWrite: () => false,
      }),
      loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { value_amount: 5000, 'cf:secret_note': 'classified' } }]]),
    })

    const result = await beforeUndo({
      input: { id: DEAL_ID, title: 'New title' },
      logEntry: {
        resourceId: DEAL_ID,
        snapshotBefore: {
          deal: { id: DEAL_ID, title: 'Old title', valueAmount: '5000' },
          custom: { secret_note: 'classified' },
        },
      },
      undoToken: 'tok-unchanged',
    }, {
      commandId: 'customers.deals.update',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)

    expect(result).toBeUndefined()
  })

  it('allows undoing the caller own physical delete when governed fields are masked or hidden, while still denying another caller', async () => {
    const commands = new Map([
      ['customers.deals.delete', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.delete'], action: 'delete' }), moduleId: 'access_scopes' }],
    ])
    const bindingsOf = () => ({
      entityId: DEAL_ENTITY,
      restrictions: [],
      relationship: null,
      parent: null,
      fields: [{ ...defineFieldBinding({ entityId: DEAL_ENTITY, readFeature: 'customers.deals.view', fields: ['value_amount'] }), moduleId: 'access_scopes' }],
    })
    const beforeUndo = createFieldWriteBeforeUndo({
      commands: () => commands,
      bindingsOf,
      resolveFieldAccess: async () => ({
        governed: new Map([['value_amount', [{ field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]]]),
        derived: new Set(),
        cell: () => ({ level: 'masked', policy: { field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }, reason: 'policy' }),
        canReveal: () => false,
        canWrite: () => false,
      }),
      loadTargets: async () => new Map(),
    })

    const ownResult = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: {
        resourceId: DEAL_ID,
        actorUserId: USER,
        snapshotBefore: { deal: { id: DEAL_ID, organizationId: ORG_A, valueAmount: 5000 } },
      },
      undoToken: 'tok-own-delete',
    }, {
      commandId: 'customers.deals.delete',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)
    expect(ownResult).toBeUndefined()

    const otherResult = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: {
        resourceId: DEAL_ID,
        actorUserId: '30000000-0000-4000-8000-000000000099',
        snapshotBefore: { deal: { id: DEAL_ID, organizationId: ORG_A, valueAmount: 5000 } },
      },
      undoToken: 'tok-other-delete',
    }, {
      commandId: 'customers.deals.delete',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)
    expect(otherResult).toMatchObject({
      ok: false,
      status: 403,
      body: expect.objectContaining({ code: ACCESS_SCOPE_FIELD_READ_ONLY }),
    })
  })

  it('M7: answers 404 instead of 403 ACCESS_SCOPE_WRITE_DENIED when record is nonexistent/deleted/outside read orgs', async () => {
    const routes = [{ ...defineRoute({ entityId: DEAL_ENTITY, path: '/api/customers/deals/[id]', idParam: 'id' }), moduleId: 'access_scopes' }]
    const routeBefore = createDeclaredRouteBefore({
      routes: () => routes,
      resolveRouteFeatures: async () => ['customers.deals.manage'],
      createGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      createWriteGuard: () => ({ isActive: true, canRead: async () => false, filterIds: async () => [] }),
      verifyRecordReadable: async () => false,
    })

    const routeResult = await routeBefore(
      { method: 'PUT', url: `http://localhost/api/customers/deals/${DEAL_ID}` } as InterceptorRequest,
      { routePattern: 'customers/deals/[id]', auth: { sub: USER, tenantId: TENANT, orgId: ORG_A }, container: {} as AwilixContainer } as InterceptorContext,
    )
    expect(routeResult).toMatchObject({ ok: false, statusCode: 404 })

    const commands = new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ])
    const cmdBefore = createDeclaredCommandBefore({
      commands: () => commands,
      bindingsOf: () => null,
      createGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      createWriteGuard: () => ({ isActive: true, canRead: async () => false, filterIds: async () => [] }),
      resolveScope: async () => null,
      verifyRecordReadable: async () => false,
    })
    await expect(cmdBefore({ id: DEAL_ID }, {
      commandId: 'customers.deals.update',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)).rejects.toMatchObject({ status: 404 })
  })

  it('H5: uses writeGuard (not read scopeGuard) to validate parent deal_id on child create', async () => {
    const commands = new Map([
      ['customers.deal_line_items.create', { ...defineCommandBinding({ entityId: LINE_ENTITY, commandIds: ['customers.deal_line_items.create'] }), moduleId: 'access_scopes' }],
    ])
    const bindingsOf = (entityId: string) => (entityId === LINE_ENTITY ? {
      entityId: LINE_ENTITY,
      restrictions: [],
      relationship: null,
      parent: { ...defineParentBinding({ entityId: LINE_ENTITY, parent: { entityId: DEAL_ENTITY, column: 'deal_id' } }), moduleId: 'access_scopes' },
      fields: [],
    } : null)

    const cmdBefore = createDeclaredCommandBefore({
      commands: () => commands,
      bindingsOf,
      // Read guard allows parent deal, write guard denies parent deal
      createGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      createWriteGuard: () => ({ isActive: true, canRead: async () => false, filterIds: async () => [] }),
      resolveScope: async () => null,
    })

    await expect(cmdBefore({ dealId: DEAL_ID, name: 'Line 1' }, {
      commandId: 'customers.deal_line_items.create',
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)).rejects.toMatchObject({
      status: 403,
      body: expect.objectContaining({ code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope }),
    })
  })
})

describe('H7a, H8 & M11b — SSO onCommit, field-only reveal, and ?sortField=field oracle guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('H7a: AccessScopeGrantSync defers cache invalidation until onCommit runs', async () => {
    const invalidate = jest.fn(async () => undefined)
    const em = {
      find: jest.fn(async (entity: { name?: string }) => {
        if (entity.name === 'Organization') return [{ id: ORG_A, tenant: TENANT, ancestorIds: [] }]
        return []
      }),
      nativeUpdate: jest.fn(async () => 2),
    } as unknown as EntityManager
    const sync = new AccessScopeGrantSync(em, invalidate)
    const callbacks: Array<() => void | Promise<void>> = []

    const result = await sync.syncSsoGrants({
      em,
      tenantId: TENANT,
      userId: USER,
      removedRoleIds: [ROLE],
      onCommit: (cb) => callbacks.push(cb),
    })

    expect(result).toEqual({ pruned: 2 })
    expect(invalidate).not.toHaveBeenCalled()
    expect(callbacks).toHaveLength(1)
    await callbacks[0]()
    expect(invalidate).toHaveBeenCalledWith({ userId: USER, tenantId: TENANT })
  })

  it('H8: revealField succeeds for a field-only entity supplying readFeature without a relationship binding', async () => {
    const emitRevealed = jest.fn(async () => undefined)
    const outcome = await revealField(
      {} as AwilixContainer,
      { kind: 'principal', userId: USER, tenantId: TENANT, requiredFeatures: [], effectiveOrganizationId: null },
      { entityId: 'sales:sales_order', recordId: DEAL_ID, field: 'margin_amount' },
      {
        resolveFieldAccess: async () => ({
          governed: new Map([['margin_amount', [{ field: 'margin_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: true }]]]),
          derived: new Set(),
          cell: () => ({ level: 'masked', policy: { field: 'margin_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: true }, reason: 'requires_action' }),
          canReveal: () => true,
          canWrite: () => false,
        }),
        loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { margin_amount: '42.50' } }]]),
        canReadRecord: async () => true,
        readFeatureOf: () => 'sales.orders.view',
        readOrganizationsOf: async () => [ORG_A],
        emitRevealed,
        now: () => new Date('2026-12-30T12:00:00Z'),
      },
    )

    expect(outcome).toEqual({ ok: true, field: 'margin_amount', value: '42.50', revealRequiresAction: true })
    expect(emitRevealed).toHaveBeenCalledTimes(1)
  })

  it('M11b: rejects ?sortField=field when unreadable governed fields exist in scope and narrows by resourceKind', async () => {
    const before = createActionLogFilterFieldBefore({
      routes: () => [],
      fieldBoundEntities: () => [DEAL_ENTITY],
      resourceKindsOf: (entityId) => (entityId === DEAL_ENTITY ? ['customers.deal', 'customers.customer_deal'] : []),
      resolveFieldAccess: async () => ({
        governed: new Map([['value_amount', [{ field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]]]),
        derived: new Set(),
        cell: () => ({ level: 'masked', policy: { field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }, reason: 'policy' }),
        canReveal: () => false,
        canWrite: () => false,
      }),
    })
    const ctx = {
      auth: { sub: USER, tenantId: TENANT, orgId: ORG_A },
      tenantId: TENANT,
      effectiveOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as InterceptorContext

    const blocked = await before({ method: 'GET', url: 'http://localhost/api/audit-logs/actions?sortField=field' } as InterceptorRequest, ctx)
    expect(blocked).toMatchObject({ ok: false, statusCode: 403, code: ACCESS_SCOPE_FIELD_QUERY_DENIED })

    const narrowedOther = await before({ method: 'GET', url: 'http://localhost/api/audit-logs/actions?sortField=field&resourceKind=sales.order' } as InterceptorRequest, ctx)
    expect(narrowedOther).toEqual({ ok: true })

    const narrowedWithRelated = await before({ method: 'GET', url: 'http://localhost/api/audit-logs/actions?sortField=field&resourceKind=sales.order&includeRelated=true' } as InterceptorRequest, ctx)
    expect(narrowedWithRelated).toMatchObject({ ok: false, statusCode: 403, code: ACCESS_SCOPE_FIELD_QUERY_DENIED })
  })
})
