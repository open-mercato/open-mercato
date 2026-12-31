/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { compileRowAccessTermsSql, type PrincipalAccessSubject, type RowAccessDecision } from '@open-mercato/shared/lib/access'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = {
  invalidateGrantCaches: jest.fn(async (_container: unknown, _input: { tenantId: string | null; userId: string | null }) => undefined),
}
jest.mock('../services/grantAdministration', () => administration)

const crudCache = {
  invalidateCrudCache: jest.fn(async (..._args: unknown[]) => undefined),
}
jest.mock('@open-mercato/shared/lib/crud/cache', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/crud/cache')>('@open-mercato/shared/lib/crud/cache')
  return { ...actual, invalidateCrudCache: (...args: unknown[]) => crudCache.invalidateCrudCache(...args) }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.find(entity, where, options),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.findOne(entity, where, options),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (em: { flush: () => Promise<void> }, phases: Array<() => unknown>) => {
    for (const phase of phases) {
      await phase()
      await em.flush()
    }
  },
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: jest.fn(async (_container: unknown, input: { current: Date; expected: string | null }) => {
    if (input.expected && input.expected !== input.current.toISOString()) {
      throw new CrudHttpError(409, { error: 'conflict' })
    }
  }),
}))

jest.mock('../lib/registry', () => {
  const { defineRelationshipBinding, defineCommandBinding } = jest.requireActual<typeof import('../lib/declarations')>('../lib/declarations')
  const deal = {
    entityId: 'customers:customer_deal',
    restrictions: [],
    relationship: {
      ...defineRelationshipBinding({
        entityId: 'customers:customer_deal',
        owner: ['owner_user_id'],
        sharing: true,
        broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
        recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
      }),
      moduleId: 'test',
    },
    parent: null,
    fields: [],
  }
  const product = {
    entityId: 'catalog:catalog_product',
    restrictions: [],
    relationship: { ...defineRelationshipBinding({ entityId: 'catalog:catalog_product', team: { kind: 'assignments' } }), moduleId: 'test' },
    parent: null,
    fields: [],
  }
  const note = {
    entityId: 'customers:customer_comment',
    restrictions: [],
    relationship: null,
    parent: { kind: 'parent', entityId: 'customers:customer_comment', parent: { entityId: 'customers:customer_deal', column: 'deal_id' }, moduleId: 'test' },
    fields: [],
  }
  const noteCommand = { ...defineCommandBinding({ entityId: 'customers:customer_comment', commandIds: ['customers.comments.create'] }), moduleId: 'test' }
  const command = { ...defineCommandBinding({ entityId: 'customers:customer_deal', commandIds: ['customers.deals.update'] }), moduleId: 'test' }
  const entities = new Map<string, unknown>([[deal.entityId, deal], [product.entityId, product], [note.entityId, note]])
  return {
    accessScopeRegistryDenialFor: () => null,
    getAccessScopeEntityBindings: (entityId: string) => entities.get(entityId) ?? null,
    getAccessScopeRegistry: () => ({
      commands: new Map([['customers.deals.update', command], ['customers.comments.create', noteCommand]]),
      routes: [],
      entities,
    }),
  }
})

import { defineCommandBinding, defineParentBinding, defineRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  buildRowAccessDecision,
  RECORD_SHARE_ENTITY_ID,
  STAFF_TEAM_MEMBER_ENTITY_ID,
  USER_ROLE_ENTITY_ID,
  type RelationshipAccess,
} from '../lib/rowAccess'
import { createAccessScopeQueryHook, shareAccessFor } from '../services/accessScopeQueryHook'
import { createRecordShareCommands } from '../commands/recordShares'
import {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  decideShare,
  decideShareRevocation,
  type RecordShareEnvironment,
  type SharePermissions,
} from '../services/recordShares'
import {
  accessScopeRecordShareCrudEvents,
  isOwnershipTransfer,
  planShareCleanup,
  readKeepSharesFlag,
  revokeManualShares,
  type ShareCleanupEnvironment,
} from '../services/recordShareStore'
import { parentBoundDescendantsOf } from '../lib/crudCacheResources'
import {
  createDeclaredCommandAfter,
  createDeclaredCommandAfterUndo,
  createDeclaredCommandBefore,
  OWNER_TRANSFER_REVOKED_SHARE_IDS_LOG_KEY,
  SHARE_CLEANUP_METADATA_KEY,
} from '../lib/recordInterceptors'
import handleShareNotification, { metadata as shareNotificationMetadata } from '../subscribers/record-share-notification'
import handleAssignmentNotification from '../subscribers/record-assignment-notification'

const mockCreateNotification = jest.fn()
jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildNotificationFromType: jest.fn((type: { type: string }, input: Record<string, unknown>) => ({ type: type.type, ...input })),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn(() => ({ create: mockCreateNotification })),
}))
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (moduleId: string) => moduleId === 'notifications',
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '10000000-0000-4000-8000-0000000000aa'
const RECORD = '30000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const NOTE = 'customers:customer_comment'
const PRODUCT = 'catalog:catalog_product'

function uid(index: number): string {
  return `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

const [ME, COLLEAGUE, OWNER] = [1, 2, 3].map(uid)
const TEAM = uid(40)
const ROLE = uid(50)

const database = new Kysely<Record<string, never>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })

function render(decision: RowAccessDecision): { sql: string; params: readonly unknown[] } {
  if (decision.kind !== 'terms') throw new Error(`[internal] expected terms, got ${decision.kind}`)
  const compiled = compileRowAccessTermsSql(decision.terms, { alias: 'root' }).compile(database)
  return { sql: compiled.sql, params: compiled.parameters }
}

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [],
  relationship: { ...defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'], sharing: true }), moduleId: 'test' },
  parent: null,
  fields: [],
}
const unsharedBindings: AccessScopeEntityBindings = {
  ...dealBindings,
  relationship: { ...defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'] }), moduleId: 'test' },
}
const noteBindings: AccessScopeEntityBindings = {
  entityId: NOTE,
  restrictions: [],
  relationship: null,
  parent: { ...defineParentBinding({ entityId: NOTE, parent: { entityId: DEAL, column: 'deal_id' } }), moduleId: 'test' },
  fields: [],
}

const TABLES: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [NOTE]: 'customer_comments',
  [RECORD_SHARE_ENTITY_ID]: 'access_scope_record_shares',
  [STAFF_TEAM_MEMBER_ENTITY_ID]: 'staff_team_members',
  [USER_ROLE_ENTITY_ID]: 'user_roles',
}

function decideTerms(
  access: RelationshipAccess | null,
  options: { bindings?: AccessScopeEntityBindings; tables?: Record<string, string>; organizations?: string[] | null } = {},
) {
  const bindings = options.bindings ?? dealBindings
  const tables = options.tables ?? TABLES
  return buildRowAccessDecision(DEAL, {
    scope: { organizations: options.organizations ?? null, restrictions: {} },
    bindingsOf: (entityId) => (entityId === DEAL ? bindings : null),
    tableOf: (entityId) => tables[entityId] ?? null,
    relationshipOf: () => access,
  })
}

const own: RelationshipAccess = { userId: ME, tenantId: TENANT, team: false, subordinates: false, broadOrganizationIds: [] }

describe('share terms', () => {
  it('adds one share exists with user, team and role grantees to the relationship OR-group', () => {
    const { sql, params } = render(decideTerms({ ...own, shares: 'read' }))
    expect(sql).toContain('"root"."owner_user_id" = $1')
    expect(sql).toContain('exists (select 1 from "access_scope_record_shares" as "__ra_0" where "__ra_0"."record_id" = "root"."id"')
    expect(sql).toContain('"__ra_0"."grantee_kind" = $')
    expect(sql).toContain('exists (select 1 from "staff_team_members" as "__ra_1" where "__ra_1"."team_id" = "__ra_0"."grantee_id"')
    expect(sql).toContain('exists (select 1 from "user_roles" as "__ra_2" where "__ra_2"."role_id" = "__ra_0"."grantee_id"')
    expect(sql).not.toContain('"__ra_0"."access"')
    expect(params).toEqual(expect.arrayContaining([ME, DEAL, TENANT, 'user', 'team', 'role']))
  })

  it('keeps only edit shares for the write decision', () => {
    const { sql, params } = render(decideTerms({ ...own, shares: 'edit' }))
    expect(sql).toContain('"__ra_0"."access" = $')
    expect(params).toContain('edit')
  })

  it('omits share terms without the sharing flag, without a share level or without the shares table', () => {
    for (const decision of [
      decideTerms({ ...own, shares: 'read' }, { bindings: unsharedBindings }),
      decideTerms({ ...own, shares: null }),
      decideTerms(own),
      decideTerms({ ...own, shares: 'read' }, { tables: { [DEAL]: 'customer_deals' } }),
    ]) {
      expect(render(decision).sql).not.toContain('access_scope_record_shares')
    }
  })

  it('skips team and role grantees whose source tables do not resolve', () => {
    const { sql } = render(decideTerms({ ...own, shares: 'read' }, {
      tables: { [DEAL]: 'customer_deals', [RECORD_SHARE_ENTITY_ID]: 'access_scope_record_shares' },
    }))
    expect(sql).toContain('access_scope_record_shares')
    expect(sql).not.toContain('staff_team_members')
    expect(sql).not.toContain('user_roles')
  })

  it('never widens past companies: the share stays inside the relationship group next to the company scope', () => {
    const decision = decideTerms({ ...own, shares: 'read' }, { organizations: [ORG] })
    if (decision.kind !== 'terms') throw new Error('[internal] expected terms')
    expect(decision.terms).toHaveLength(1)
    expect(decision.terms[0]).toMatchObject({ op: 'or' })
    expect(decideTerms({ ...own, shares: 'read' }, { organizations: [] })).toEqual({ kind: 'deny', reason: 'access_scopes.no_organizations' })
  })

  it('chooses the share level per decision mode', () => {
    expect(shareAccessFor(false, 'read', true)).toBeNull()
    expect(shareAccessFor(true, 'read', true)).toBe('read')
    expect(shareAccessFor(true, 'write', true)).toBe('edit')
    expect(shareAccessFor(true, 'delete', true)).toBeNull()
    expect(shareAccessFor(true, 'read', false)).toBe('read')
    expect(shareAccessFor(true, 'write', false)).toBe('edit')
    expect(shareAccessFor(true, 'delete', false)).toBe('edit')
  })
})

describe('share terms in the query hook', () => {
  function hookFor(policy: 'restricted' | 'open' | null) {
    const rbac = {
      resolveRowAccessScope: async () => ({ subjectId: ME, scope: { organizations: null, restrictions: {} } }),
      resolveRelationshipBroadScope: async () => ({ subjectId: ME, organizations: [] as string[] }),
    }
    const rule = policy === 'restricted' ? { restricted: true as const, team: false, subordinates: false } : { restricted: false as const }
    return createAccessScopeQueryHook({
      resolveRbac: () => rbac,
      resolveTable: (entityId) => TABLES[entityId] ?? null,
      resolvePolicy: async () => (policy === null ? null : { read: rule, write: rule }),
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : entityId === NOTE ? noteBindings : null),
    })
  }
  const subject: PrincipalAccessSubject = { kind: 'principal', userId: ME, tenantId: TENANT, requiredFeatures: [], effectiveOrganizationId: null }

  it('reads through any share, writes through edit shares and never deletes through a share', async () => {
    const hook = hookFor('restricted')
    const read = render(await hook.decide(DEAL, subject))
    const write = render(await hook.decideWrite(DEAL, subject))
    const remove = render(await hook.decideDelete(DEAL, subject))
    expect(read.sql).toContain('access_scope_record_shares')
    expect(read.sql).not.toContain('"access" =')
    expect(write.sql).toContain('"access" =')
    expect(remove.sql).not.toContain('access_scope_record_shares')
  })

  it('lets children inherit the parent shares through the parent term', async () => {
    const hook = hookFor('restricted')
    const note = render(await hook.decide(NOTE, subject))
    expect(note.sql).toContain('exists (select 1 from "customer_deals"')
    expect(note.sql).toContain('access_scope_record_shares')
    const noteWrite = render(await hook.decideWrite(NOTE, subject))
    expect(noteWrite.sql).toContain('access_scope_record_shares')
  })

  it('is inert on open record types and without a policy: shares have no effect', async () => {
    for (const policy of ['open', null] as const) {
      const hook = hookFor(policy)
      expect(await hook.decide(DEAL, subject)).toEqual({ kind: 'unrestricted' })
      expect(await hook.decideWrite(DEAL, subject)).toEqual({ kind: 'unrestricted' })
    }
  })
})

const basePermissions: SharePermissions = {
  callerUserId: ME,
  isOwner: false,
  hasManage: false,
  hasBroadWrite: false,
  canRead: true,
  canWrite: true,
}

describe('share decisions', () => {
  it('lets the owner, a broad-grant holder or a manage holder share', () => {
    expect(decideShare({ access: 'read', ...basePermissions })).toEqual({ ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied })
    for (const extra of [{ isOwner: true }, { hasManage: true }, { hasBroadWrite: true }]) {
      expect(decideShare({ access: 'read', ...basePermissions, ...extra })).toEqual({ ok: true })
    }
  })

  it('blocks escalation: an edit share needs edit, a read share needs read', () => {
    expect(decideShare({ access: 'edit', ...basePermissions, isOwner: true, canWrite: false })).toEqual({
      ok: false,
      code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation,
    })
    expect(decideShare({ access: 'read', ...basePermissions, isOwner: true, canWrite: false })).toEqual({ ok: true })
    expect(decideShare({ access: 'read', ...basePermissions, hasManage: true, canRead: false })).toEqual({
      ok: false,
      code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation,
    })
  })

  it('lets the sharer, a user grantee and share administrators revoke', () => {
    const share = { granteeKind: 'user' as const, granteeId: COLLEAGUE, sharedByUserId: OWNER }
    expect(decideShareRevocation({ share, ...basePermissions })).toEqual({ ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied })
    expect(decideShareRevocation({ share: { ...share, granteeId: ME }, ...basePermissions })).toEqual({ ok: true })
    expect(decideShareRevocation({ share: { ...share, sharedByUserId: ME }, ...basePermissions })).toEqual({ ok: true })
    expect(decideShareRevocation({ share: { ...share, granteeKind: 'team', granteeId: ME }, ...basePermissions })).toEqual({
      ok: false,
      code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied,
    })
    expect(decideShareRevocation({ share, ...basePermissions, isOwner: true })).toEqual({ ok: true })
  })
})

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected === null) return actual === null || actual === undefined
    if (expected && typeof expected === 'object' && '$in' in expected) return (expected.$in as unknown[]).includes(actual)
    return actual === expected
  })
}

type EnvOptions = {
  features?: string[]
  owner?: boolean
  writable?: boolean
  readable?: boolean
  restricted?: boolean
  grantees?: string[]
}

function setup(options: EnvOptions = {}) {
  const rows: Row[] = []
  const changes: Array<{ action: string; payload: Record<string, unknown> }> = []
  let sequence = 0
  const em = {
    find: jest.fn(async (_entity: unknown, where: Row) => rows.filter((row) => matches(row, where))),
    findOne: jest.fn(async (_entity: unknown, where: Row) => rows.find((row) => matches(row, where)) ?? null),
    create: jest.fn((_entity: unknown, data: Row) => {
      sequence += 1
      return { id: uid(900 + sequence), createdAt: new Date(), updatedAt: new Date('2026-12-11T00:00:00.000Z'), deletedAt: null, ...data }
    }),
    persist: jest.fn((row: Row) => { rows.push(row) }),
    flush: jest.fn(async () => undefined),
    fork: () => em,
  }
  const dataEngine = {
    markOrmEntityChange: jest.fn((change: { action: string; entity: Row; events: typeof accessScopeRecordShareCrudEvents }) => {
      const payload = change.events.buildPayload?.({ action: change.action, entity: change.entity, identifiers: { id: '', organizationId: null, tenantId: '' } } as never)
      changes.push({ action: change.action, payload: payload as Record<string, unknown> })
    }),
  }
  const services: Record<string, unknown> = { em, dataEngine }
  const container = {
    resolve: (name: string) => {
      if (name in services) return services[name]
      throw new Error(`[internal] missing ${name}`)
    },
    hasRegistration: (name: string) => name in services,
  }
  const granted = new Set(options.features ?? ['customers.deals.view', 'customers.deals.manage', 'access_scopes.record_shares.share'])
  const existing = new Set(options.grantees ?? [ME, COLLEAGUE, OWNER, TEAM, ROLE])
  const env: RecordShareEnvironment = {
    resolveCallerUserId: jest.fn(async () => ME),
    loadRecord: jest.fn(async (_entityId: string, recordId: string) => (recordId === RECORD ? { organizationId: ORG } : null)),
    canRead: jest.fn(async () => options.readable !== false),
    canWrite: jest.fn(async () => options.writable !== false),
    hasFeatures: jest.fn(async (features: readonly string[]) => features.every((feature) => granted.has(feature))),
    hasBroadWrite: jest.fn(async () => false),
    userExists: jest.fn(async () => true),
    teamExists: jest.fn(async () => true),
    isRecordOwner: jest.fn(async () => options.owner !== false),
    granteeExists: jest.fn(async (grantee) => existing.has(grantee.granteeId)),
    isReadRestricted: jest.fn(async () => options.restricted !== false),
    callerGrantees: jest.fn(async () => [{ granteeKind: 'user' as const, granteeId: ME }]),
  }
  const ctx = {
    container,
    auth: { sub: ME, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  const commands = createRecordShareCommands(() => env)
  const live = () => rows.filter((row) => row.deletedAt === null)
  const seed = (data: Partial<Row>) => {
    sequence += 1
    const row: Row = {
      id: uid(500 + sequence),
      tenantId: TENANT,
      organizationId: ORG,
      entityId: DEAL,
      recordId: RECORD,
      granteeKind: 'user',
      granteeId: COLLEAGUE,
      access: 'read',
      sharedByUserId: OWNER,
      source: 'manual',
      note: null,
      createdAt: new Date(),
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
      deletedAt: null,
      ...data,
    }
    rows.push(row)
    return row
  }
  return { ...commands, ctx, env, rows, live, seed, changes, container }
}

async function rejection(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CrudHttpError) return error
    throw error
  }
  throw new Error('[internal] expected a CrudHttpError')
}

beforeEach(() => {
  administration.invalidateGrantCaches.mockClear()
  crudCache.invalidateCrudCache.mockClear()
  mockCreateNotification.mockReset()
})

describe('record cache targets', () => {
  it('finds the parent-bound children of a shared record type', () => {
    expect(parentBoundDescendantsOf(DEAL)).toEqual(['customers:customer_comment'])
    expect(parentBoundDescendantsOf('customers:customer_comment')).toEqual([])
    expect(parentBoundDescendantsOf('catalog:catalog_product')).toEqual([])
  })
})

describe('record share commands', () => {
  it('shares a record, emits the created event and invalidates the grantee and the CRUD collection caches', async () => {
    const { share, ctx, live, changes } = setup()
    const result = await share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'edit' }, ctx)
    expect(result).toMatchObject({ changed: true, effective: true, access: 'edit', granteeId: COLLEAGUE })
    expect(live()).toHaveLength(1)
    expect(live()[0]).toMatchObject({ sharedByUserId: ME, source: 'manual', organizationId: ORG })
    expect(changes).toEqual([expect.objectContaining({ action: 'created', payload: expect.objectContaining({ granteeId: COLLEAGUE, access: 'edit' }) })])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, userId: COLLEAGUE })
    expect(crudCache.invalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      'customers.customer_deal',
      { id: RECORD, organizationId: ORG, tenantId: TENANT },
      TENANT,
      'access_scopes.record_share',
      ['customers.deal'],
    )
    expect(crudCache.invalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      'customers.comment',
      { organizationId: ORG, tenantId: TENANT },
      TENANT,
      'access_scopes.record_share',
      ['customers.customer_comment'],
    )
  })

  it('invalidates tenant-wide access caches for team and role grantees', async () => {
    const { share, ctx } = setup()
    await share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'team', granteeId: TEAM, access: 'read' }, ctx)
    await share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'role', granteeId: ROLE, access: 'read' }, ctx)
    expect(administration.invalidateGrantCaches.mock.calls.map((call) => call[1])).toEqual([
      { tenantId: TENANT, userId: null },
      { tenantId: TENANT, userId: null },
    ])
  })

  it('accepts a share on an open record type and reports it has no effect', async () => {
    const { share, ctx, live } = setup({ restricted: false })
    const result = await share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE }, ctx)
    expect(result).toMatchObject({ changed: true, effective: false, access: 'read' })
    expect(live()).toHaveLength(1)
  })

  it('rejects record types without sharing, unknown grantees and unreadable records', async () => {
    const { share, ctx } = setup()
    expect((await rejection(share.execute({ entityId: PRODUCT, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE }, ctx))).body)
      .toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.unsupported })
    expect((await rejection(share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: uid(77) }, ctx))).status).toBe(404)
    const hidden = setup({ readable: false })
    expect((await rejection(hidden.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE }, hidden.ctx))).status).toBe(404)
  })

  it('denies non-owners without manage and blocks edit shares without edit access', async () => {
    const stranger = setup({ owner: false })
    expect((await rejection(stranger.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE }, stranger.ctx))).body)
      .toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied })
    const readOnly = setup({ writable: false })
    const escalation = await rejection(readOnly.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'edit' }, readOnly.ctx))
    expect(escalation.status).toBe(403)
    expect(escalation.body).toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation })
    await expect(readOnly.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'read' }, readOnly.ctx))
      .resolves.toMatchObject({ changed: true })
    const noShareFeature = setup({ features: ['customers.deals.view', 'customers.deals.manage'] })
    expect((await rejection(noShareFeature.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'read' }, noShareFeature.ctx))).body)
      .toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied })
    const noWriteFeature = setup({ features: ['customers.deals.view', 'access_scopes.record_shares.share'] })
    expect((await rejection(noWriteFeature.share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'edit' }, noWriteFeature.ctx))).body)
      .toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation })
  })

  it('is idempotent for the same level and answers 409 for another level', async () => {
    const { share, ctx, seed, live } = setup()
    const row = seed({})
    await expect(share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'read' }, ctx))
      .resolves.toMatchObject({ id: row.id, changed: false })
    const conflict = await rejection(share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE, access: 'edit' }, ctx))
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.exists, shareId: row.id })
    expect(live()).toHaveLength(1)
  })

  it('changes the level with anti-escalation and optimistic locking, and undoes it', async () => {
    const { updateLevel, ctx, seed, changes } = setup()
    const row = seed({})
    expect((await rejection(updateLevel.execute({ id: row.id as string, access: 'edit', updatedAt: '2026-01-01T00:00:00.000Z' }, ctx))).status).toBe(409)
    const result = await updateLevel.execute({ id: row.id as string, access: 'edit', updatedAt: '2026-12-10T00:00:00.000Z' }, ctx)
    expect(result).toMatchObject({ changed: true, access: 'edit' })
    expect(changes.map((change) => change.action)).toEqual(['updated'])
    await updateLevel.undo?.({
      ctx,
      logEntry: { commandPayload: { undo: { updated: { id: row.id, access: 'read' } } } },
    } as never)
    expect(row.access).toBe('read')
    const readOnly = setup({ writable: false })
    const readRow = readOnly.seed({})
    expect((await rejection(readOnly.updateLevel.execute({ id: readRow.id as string, access: 'edit' }, readOnly.ctx))).body)
      .toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation })
  })

  it('revokes by soft delete, never hard deletes, and lets a user grantee drop its own share', async () => {
    const { revoke, ctx, seed, rows, live, changes } = setup({ owner: false })
    const mine = seed({ granteeId: ME })
    const other = seed({})
    expect((await rejection(revoke.execute({ id: other.id as string }, ctx))).body).toMatchObject({ code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied })
    await expect(revoke.execute({ id: mine.id as string, updatedAt: '2026-12-10T00:00:00.000Z' }, ctx)).resolves.toMatchObject({ changed: true })
    expect(rows).toHaveLength(2)
    expect(mine.deletedAt).toBeInstanceOf(Date)
    expect(live()).toEqual([other])
    expect(changes.map((change) => change.action)).toEqual(['deleted'])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, userId: ME })
    expect(crudCache.invalidateCrudCache).toHaveBeenCalled()
    expect((await rejection(revoke.execute({ id: mine.id as string }, ctx))).status).toBe(404)
  })

  it('undoes a share and a revocation', async () => {
    const { share, revoke, ctx, seed, live } = setup()
    const result = await share.execute({ entityId: DEAL, recordId: RECORD, granteeKind: 'user', granteeId: COLLEAGUE }, ctx)
    await share.undo?.({ ctx, logEntry: { commandPayload: { undo: { created: result.id } } } } as never)
    expect(live()).toHaveLength(0)
    const row = seed({ granteeId: OWNER })
    await revoke.execute({ id: row.id as string }, ctx)
    await revoke.undo?.({ ctx, logEntry: { commandPayload: { undo: { deleted: row.id } } } } as never)
    expect(row.deletedAt).toBeNull()
  })
})

describe('ownership transfer', () => {
  const changes = [{ column: 'owner_user_id', value: COLLEAGUE }]
  const binding = { ...defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'], sharing: true }) }

  function cleanupEnv(owners: Record<string, string | null>, withShares: string[]): ShareCleanupEnvironment {
    return {
      recordsWithManualShares: jest.fn(async (_entityId: string, recordIds: readonly string[]) => recordIds.filter((id) => withShares.includes(id))),
      loadStored: jest.fn(async (_entityId: string, recordId: string) => (
        recordId in owners ? { organizationId: ORG, values: { owner_user_id: owners[recordId] } } : null
      )),
    }
  }

  it('detects a transfer only when a stored owner is replaced', () => {
    expect(isOwnershipTransfer(changes, { organizationId: ORG, values: { owner_user_id: OWNER } })).toBe(true)
    expect(isOwnershipTransfer(changes, { organizationId: ORG, values: { owner_user_id: COLLEAGUE } })).toBe(false)
    expect(isOwnershipTransfer(changes, { organizationId: ORG, values: { owner_user_id: null } })).toBe(false)
    expect(isOwnershipTransfer([{ column: 'owner_user_id', value: null }], { organizationId: ORG, values: { owner_user_id: OWNER } })).toBe(true)
    expect(isOwnershipTransfer(changes, null)).toBe(false)
  })

  it('plans removal of manual shares unless kept, and stays inert without shares', async () => {
    const query = { entityId: DEAL, binding, changes, recordIds: [RECORD], tenantId: TENANT, keepShares: false }
    await expect(planShareCleanup(cleanupEnv({ [RECORD]: OWNER }, [RECORD]), query)).resolves.toEqual({ entityId: DEAL, tenantId: TENANT, recordIds: [RECORD] })
    await expect(planShareCleanup(cleanupEnv({ [RECORD]: OWNER }, [RECORD]), { ...query, keepShares: true })).resolves.toBeNull()
    await expect(planShareCleanup(cleanupEnv({ [RECORD]: COLLEAGUE }, [RECORD]), query)).resolves.toBeNull()
    const inert = cleanupEnv({ [RECORD]: OWNER }, [])
    await expect(planShareCleanup(inert, query)).resolves.toBeNull()
    expect(inert.loadStored).not.toHaveBeenCalled()
    const unshared = cleanupEnv({ [RECORD]: OWNER }, [RECORD])
    await expect(planShareCleanup(unshared, { ...query, binding: defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'] }) })).resolves.toBeNull()
    expect(unshared.recordsWithManualShares).not.toHaveBeenCalled()
  })

  it('reads the keep shares choice from the request header', () => {
    expect(readKeepSharesFlag(new Request('http://localhost', { headers: { 'x-om-access-scope-keep-shares': 'true' } }))).toBe(true)
    expect(readKeepSharesFlag(new Request('http://localhost'))).toBe(false)
    expect(readKeepSharesFlag(null)).toBe(false)
  })

  it('removes manual shares, keeps integration shares and invalidates the grantees', async () => {
    const { container, seed, live, changes: emitted } = setup()
    const manual = seed({})
    const integration = seed({ source: 'integration', granteeId: OWNER })
    const revoked = await revokeManualShares(container as never, { entityId: DEAL, tenantId: TENANT, recordIds: [RECORD] })
    expect(revoked).toEqual([manual.id])
    expect(live()).toEqual([integration])
    expect(emitted.map((change) => change.action)).toEqual(['deleted'])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, userId: COLLEAGUE })
  })

  it('plans in the command interceptor and cleans up after the command succeeds', async () => {
    const guard = { isActive: true, canRead: async () => true, filterIds: async (_entityId: string, ids: readonly string[]) => [...ids] }
    const planShareCleanupMock = jest.fn(async () => ({ entityId: DEAL, tenantId: TENANT, recordIds: [RECORD] }))
    const checkOwnerChange = jest.fn(async () => undefined)
    const dealCommand = { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'test' }
    const before = createDeclaredCommandBefore({
      commands: () => new Map([['customers.deals.update', dealCommand]]),
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      createGuard: () => guard,
      createWriteGuard: () => guard,
      resolveScope: async () => null,
      checkOwnerChange,
      planShareCleanup: planShareCleanupMock,
    })
    const context: CommandInterceptorContext = {
      commandId: 'customers.deals.update',
      auth: { sub: ME, tenantId: TENANT, orgId: ORG } as CommandInterceptorContext['auth'],
      selectedOrganizationId: null,
      container: {} as CommandInterceptorContext['container'],
      request: new Request('http://localhost', { headers: { 'x-om-access-scope-keep-shares': '1' } }),
    }
    const result = await before({ id: RECORD, ownerUserId: COLLEAGUE }, context)
    expect(planShareCleanupMock).toHaveBeenCalledWith(context.container, expect.objectContaining({
      entityId: DEAL,
      recordIds: [RECORD],
      tenantId: TENANT,
      keepShares: true,
      changes: [{ column: 'owner_user_id', value: COLLEAGUE }],
    }))
    expect(result).toEqual({ metadata: { [SHARE_CLEANUP_METADATA_KEY]: { entityId: DEAL, tenantId: TENANT, recordIds: [RECORD] } } })
    await expect(before({ id: RECORD, title: 'Renamed' }, context)).resolves.toBeUndefined()
    expect(planShareCleanupMock).toHaveBeenCalledTimes(1)

    const runCleanup = jest.fn(async () => [])
    const after = createDeclaredCommandAfter(runCleanup)
    await after({}, {}, { ...context, metadata: result?.metadata })
    expect(runCleanup).toHaveBeenCalledWith(context.container, { entityId: DEAL, tenantId: TENANT, recordIds: [RECORD] })
    await after({}, {}, { ...context, metadata: undefined })
    expect(runCleanup).toHaveBeenCalledTimes(1)
  })

  it('records revoked manual share ids in logContext and restores them when the owner change is undone', async () => {
    const shareId = uid(550)
    const guard = { isActive: true, canRead: async () => true, filterIds: async (_entityId: string, ids: readonly string[]) => [...ids] }
    const plan = await planShareCleanup({
      recordsWithManualShares: async () => [RECORD],
      listManualShares: async () => [{ id: shareId, recordId: RECORD }],
      loadStored: async () => ({ organizationId: ORG, values: { owner_user_id: OWNER } }),
    }, { entityId: DEAL, binding, changes, recordIds: [RECORD], tenantId: TENANT, keepShares: false })
    expect(plan).toEqual({ entityId: DEAL, tenantId: TENANT, recordIds: [RECORD], shareIds: [shareId] })

    const dealCommand = { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'test' }
    const before = createDeclaredCommandBefore({
      commands: () => new Map([['customers.deals.update', dealCommand]]),
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      createGuard: () => guard,
      createWriteGuard: () => guard,
      resolveScope: async () => null,
      checkOwnerChange: async () => undefined,
      planShareCleanup: async () => plan,
    })
    const context: CommandInterceptorContext = {
      commandId: 'customers.deals.update',
      auth: { sub: ME, tenantId: TENANT, orgId: ORG } as CommandInterceptorContext['auth'],
      selectedOrganizationId: null,
      container: {} as CommandInterceptorContext['container'],
    }
    const beforeResult = await before({ id: RECORD, ownerUserId: COLLEAGUE }, context)
    expect(beforeResult).toEqual({
      metadata: {
        [SHARE_CLEANUP_METADATA_KEY]: plan,
        logContext: { [OWNER_TRANSFER_REVOKED_SHARE_IDS_LOG_KEY]: [shareId] },
      },
    })

    const restoreShares = jest.fn(async () => undefined)
    const afterUndo = createDeclaredCommandAfterUndo(restoreShares)
    await afterUndo({
      input: { id: RECORD, ownerUserId: COLLEAGUE },
      logEntry: {
        tenantId: TENANT,
        contextJson: beforeResult?.metadata?.logContext,
      },
      undoToken: 'undo-owner-transfer',
    }, context)
    expect(restoreShares).toHaveBeenCalledWith(context.container, TENANT, [shareId])
  })

  it('checks deletes against the delete guard so an edit share never grants delete', async () => {
    const allow = { isActive: true, canRead: async () => true, filterIds: async (_entityId: string, ids: readonly string[]) => [...ids] }
    const deny = { isActive: true, canRead: async () => false, filterIds: async () => [] as string[] }
    const dealCommand = { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update', 'customers.deals.delete'] }), moduleId: 'test' }
    const before = createDeclaredCommandBefore({
      commands: () => new Map([['customers.deals.update', dealCommand], ['customers.deals.delete', dealCommand]]),
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      createGuard: () => allow,
      createWriteGuard: () => allow,
      createDeleteGuard: () => deny,
      resolveScope: async () => null,
    })
    const context = (commandId: string): CommandInterceptorContext => ({
      commandId,
      auth: { sub: ME, tenantId: TENANT, orgId: ORG } as CommandInterceptorContext['auth'],
      selectedOrganizationId: null,
      container: {} as CommandInterceptorContext['container'],
    })
    await expect(before({ id: RECORD }, context('customers.deals.update'))).resolves.toBeUndefined()
    await expect(before({ id: RECORD }, context('customers.deals.delete'))).rejects.toMatchObject({ status: 403 })
  })
})

describe('record share notification subscriber', () => {
  const payload = {
    id: uid(600),
    tenantId: TENANT,
    organizationId: ORG,
    entityId: DEAL,
    recordId: RECORD,
    granteeKind: 'user' as const,
    granteeId: COLLEAGUE,
    access: 'read' as const,
    sharedByUserId: ME,
    source: 'manual' as const,
  }
  const ctx = { resolve: jest.fn() as <T = unknown>(name: string) => T }

  it('listens to the persistent share created event and notifies a user grantee', async () => {
    expect(shareNotificationMetadata).toMatchObject({ event: 'access_scopes.record_share.created', persistent: true })
    await handleShareNotification(payload, ctx)
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'access_scopes.record_share.shared',
        recipientUserId: COLLEAGUE,
        sourceEntityType: DEAL,
        sourceEntityId: RECORD,
      }),
      { tenantId: TENANT, organizationId: null },
    )
  })

  it('skips team and role grantees and self-shares', async () => {
    await handleShareNotification({ ...payload, granteeKind: 'team', granteeId: TEAM }, ctx)
    await handleShareNotification({ ...payload, granteeKind: 'role', granteeId: ROLE }, ctx)
    await handleShareNotification({ ...payload, granteeId: ME }, ctx)
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })
})

describe('record notification recipients outside the record company', () => {
  const ctx = { resolve: jest.fn() as <T = unknown>(name: string) => T }
  const scope = { id: uid(601), tenantId: TENANT, organizationId: ORG, entityId: DEAL, recordId: RECORD }
  const notifiers = [
    ['share', () => handleShareNotification({ ...scope, granteeKind: 'user', granteeId: COLLEAGUE, access: 'read', sharedByUserId: ME, source: 'manual' }, ctx)],
    ['assignment', () => handleAssignmentNotification({ ...scope, userId: COLLEAGUE, teamId: null, relation: 'assignee', assignedByUserId: ME }, ctx)],
  ] as const

  it.each(notifiers)('%s: looks the recipient up in the whole tenant', async (_name, notify) => {
    await notify()
    expect(mockCreateNotification).toHaveBeenCalledWith(expect.objectContaining({ recipientUserId: COLLEAGUE }), { tenantId: TENANT, organizationId: null })
  })

  it.each(notifiers)('%s: skips a recipient who is gone and retries other failures', async (_name, notify) => {
    mockCreateNotification.mockImplementationOnce(async () => { throw new CrudHttpError(404, { error: 'Notification recipient not found' }) })
    await expect(notify()).resolves.toBeUndefined()
    mockCreateNotification.mockImplementationOnce(async () => { throw new Error('database unavailable') })
    await expect(notify()).rejects.toThrow('database unavailable')
  })
})
