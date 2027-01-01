/** @jest-environment node */

/**
 * Transaction and SQL behavior of access scopes that fake EntityManagers cannot prove, on real PostgreSQL 16.
 * Runs with `OM_PG_INTEGRATION=1` (testcontainers) or `OM_ACCESS_SCOPES_PG_URL`.
 */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { asValue, createContainer } from 'awilix'
import { ACCESS_SCOPE_QUERY_HOOK_DI_KEY, type AccessSubject, type RowAccessTerm } from '@open-mercato/shared/lib/access'
import { CommandBus, registerCommand, unregisterCommand, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import * as authEntities from '@open-mercato/core/modules/auth/data/entities'
import * as customerEntities from '@open-mercato/core/modules/customers/data/entities'
import * as directoryEntities from '@open-mercato/core/modules/directory/data/entities'
import * as accessScopeEntities from '../data/entities'
import { defineRelationshipBinding } from '../lib/declarations'
import { defaultSnapshotAccessible } from '../lib/recordInterceptors'
import { registerAccessScopeDeclarationEntries } from '../lib/registry'
import { deleteGrantCommand } from '../commands/grants'
import { createRecordAssignmentCommands } from '../commands/recordAssignments'
import {
  createRoleDeleteGrantRestoreInterceptor,
  createUserDeleteGrantRestoreInterceptor,
  ROLE_DELETE_GRANT_IDS_LOG_KEY,
  USER_DELETE_GRANT_IDS_LOG_KEY,
} from '../services/orphanGrantPruner'
import type { RecordAssignmentEnvironment } from '../services/recordAssignments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const EXPLICIT_URL = process.env.OM_ACCESS_SCOPES_PG_URL ?? ''
const maybe = EXPLICIT_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const DEAL = 'customers:customer_deal'

const entityClasses = [authEntities, customerEntities, directoryEntities, accessScopeEntities]
  .flatMap((module) => Object.values(module) as unknown[])
  .filter((value): value is new () => object => typeof value === 'function')

maybe('access scopes on PostgreSQL', () => {
  let orm: MikroORM
  let stopContainer: (() => Promise<void>) | undefined
  const tenantId = randomUUID()
  const orgA = randomUUID()
  const orgB = randomUUID()
  const actorId = randomUUID()
  const colleagueId = randomUUID()

  beforeAll(async () => {
    let clientUrl = EXPLICIT_URL
    if (!clientUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      const container = await new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_DB: 'om_access_scopes', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'postgres' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      clientUrl = `postgres://postgres:postgres@${container.getHost()}:${container.getMappedPort(5432)}/om_access_scopes`
      stopContainer = async () => { await container.stop() }
    }
    orm = await MikroORM.init({
      entities: entityClasses,
      clientUrl,
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (stopContainer) await stopContainer()
  })

  function commandContext(services: Record<string, unknown>): CommandRuntimeContext {
    const container = createContainer()
    container.register({ em: asValue(orm.em), dataEngine: asValue({ markOrmEntityChange: () => undefined }) })
    for (const [name, service] of Object.entries(services)) container.register({ [name]: asValue(service) })
    return {
      container,
      auth: { sub: actorId, tenantId, orgId: orgA },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as unknown as CommandRuntimeContext
  }

  it('lets only one of two concurrent deletes of the last narrowing grants through', async () => {
    const em = orm.em.fork()
    const userId = randomUUID()
    const roleId = randomUUID()
    const grantIds = [randomUUID(), randomUUID()]
    await em.execute('insert into tenants (id, name, is_active, created_at, updated_at) values (?, ?, true, now(), now())', [tenantId, 'Tenant'])
    for (const organizationId of [orgA, orgB]) {
      em.create(directoryEntities.Organization, { id: organizationId, tenant: tenantId, name: organizationId } as never)
    }
    em.create(authEntities.User, { id: userId, tenantId, organizationId: orgA, email: `${userId}@example.test` } as never)
    em.create(authEntities.Role, { id: roleId, tenantId, name: 'wide' } as never)
    await em.flush()
    em.create(authEntities.UserRole, { user: userId, role: roleId } as never)
    em.create(authEntities.RoleAcl, { role: roleId, tenantId, featuresJson: ['customers.deals.view'], organizationsJson: null } as never)
    for (const id of grantIds) {
      em.create(accessScopeEntities.AccessScopeGrant, {
        id, tenantId, subjectKind: 'role_assignment', subjectId: userId, roleId, featurePatterns: ['customers.deals.view'],
        organizationIds: [orgA], includeDescendants: false, replacesGeneral: false, restrictions: {}, source: 'manual',
      } as never)
    }
    await em.flush()

    const rbacService = {
      loadAcl: async () => ({ isSuperAdmin: false, features: ['customers.deals.view'], organizations: [orgA] }),
      userHasAllFeatures: async () => true,
      resolveFeatureOrganizationAccess: async () => ({
        unrestricted: false,
        filterOrganizationIds: (organizations: Array<{ id: string }>) => organizations.map(({ id }) => id).filter((id) => id === orgA),
      }),
      resolveFeatureRestrictionScope: async () => ({}),
      invalidateUserCache: async () => undefined,
      invalidateTenantCache: async () => undefined,
    }
    const outcomes = await Promise.allSettled(grantIds.map((id) => Promise.resolve(deleteGrantCommand.execute({ id }, commandContext({ rbacService })))))

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    expect(rejected?.reason).toMatchObject({ status: 403, body: { code: 'ACCESS_SCOPE_ESCALATION' } })
    await expect(orm.em.fork().count(accessScopeEntities.AccessScopeGrant, { subjectId: userId, deletedAt: null })).resolves.toBe(1)
  })

  it.each([
    { kind: 'user', commandId: 'auth.users.delete', logKey: USER_DELETE_GRANT_IDS_LOG_KEY, createInterceptor: createUserDeleteGrantRestoreInterceptor },
    { kind: 'role', commandId: 'auth.roles.delete', logKey: ROLE_DELETE_GRANT_IDS_LOG_KEY, createInterceptor: createRoleDeleteGrantRestoreInterceptor },
  ] as const)('restores the grants of a deleted $kind only when its undo commits', async ({ kind, commandId, logKey, createInterceptor }) => {
    const subjectId = randomUUID()
    const grantId = randomUUID()
    const grantTenantId = randomUUID()
    const seedEm = orm.em.fork()
    seedEm.create(accessScopeEntities.AccessScopeGrant, {
      id: grantId, tenantId: grantTenantId, subjectKind: kind, subjectId, roleId: null, featurePatterns: ['customers.deals.view'],
      organizationIds: [orgA], includeDescendants: false, replacesGeneral: false, restrictions: {}, source: 'manual', deletedAt: new Date(),
    } as never)
    await seedEm.flush()
    const liveGrants = () => orm.em.fork().count(accessScopeEntities.AccessScopeGrant, { id: grantId, deletedAt: null })

    let failAt: 'authorize' | 'claim' | 'undo' | null = null
    const failWhen = (step: typeof failAt) => { if (failAt === step) throw new Error(`refused at ${step}`) }
    const undo = jest.fn(async () => { failWhen('undo') })
    registerCommand({
      id: commandId,
      atomicReplay: true,
      replayAuthorization: { custom: true },
      authorizeReplay: async () => { failWhen('authorize') },
      execute: async () => undefined,
      undo,
    } as never)
    registerCommandInterceptors([{ moduleId: 'access_scopes', interceptors: [createInterceptor()] }])
    const invalidateTenantCache = jest.fn(async () => undefined)
    const invalidateUserCache = jest.fn(async () => undefined)
    const run = () => {
      const context = commandContext({
        rbacService: { invalidateTenantCache, invalidateUserCache, getGrantedFeatures: async () => [] },
        actionLogService: {
          findByUndoToken: async () => ({
            id: randomUUID(), commandId, commandPayload: { id: subjectId }, resourceId: subjectId, tenantId: grantTenantId, contextJson: { [logKey]: [grantId] },
          }),
          claimForUndo: async () => { failWhen('claim'); return true },
          markUndone: async () => undefined,
        },
      })
      context.container.register({
        em: asValue(orm.em.fork()),
        dataEngine: asValue({ markOrmEntityChange: () => undefined, flushOrmEntityChanges: async () => undefined }),
      })
      return new CommandBus().undo('undo-token', context)
    }
    try {
      for (const step of ['authorize', 'claim', 'undo'] as const) {
        failAt = step
        await expect(run()).rejects.toThrow(`refused at ${step}`)
        await expect(liveGrants()).resolves.toBe(0)
      }
      expect(invalidateTenantCache).not.toHaveBeenCalled()
      expect(invalidateUserCache).not.toHaveBeenCalled()
      failAt = null
      await run()
      await expect(liveGrants()).resolves.toBe(1)
      expect(kind === 'user' ? invalidateUserCache : invalidateTenantCache).toHaveBeenCalledTimes(1)
    } finally {
      registerCommandInterceptors([])
      unregisterCommand(commandId)
    }
  })

  it('evaluates the caller row rules on the snapshot of a removed record', async () => {
    const ownRule: RowAccessTerm[] = [{ op: 'eq', column: 'owner_user_id', value: actorId }]
    const terms = async () => ({ kind: 'terms' as const, terms: ownRule, fingerprint: 'own' })
    const { container } = commandContext({
      [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: { governs: () => true, decide: terms, decideWrite: terms },
    })
    const subject = { kind: 'principal', userId: actorId, tenantId, requiredFeatures: [], effectiveOrganizationId: null } as unknown as AccessSubject
    const check = (ownerUserId: string | null, mode: 'read' | 'write') => defaultSnapshotAccessible(container as never, {
      entityId: DEAL,
      recordId: randomUUID(),
      mode,
      subject,
      snapshot: {
        id: 'ignored', tenantId, organizationId: orgA, ownerUserId, title: "O'Brien \\ deal", valueAmount: '12.50',
        expectedCloseAt: '2026-12-31T00:00:00.000Z', unknownField: 'x', people: ['p-1'],
      },
    })
    await expect(check(actorId, 'read')).resolves.toBe(true)
    await expect(check(actorId, 'write')).resolves.toBe(true)
    await expect(check(colleagueId, 'read')).resolves.toBe(false)
    await expect(check(null, 'write')).resolves.toBe(false)
  })

  it('keeps the previous owner when revoking the manual shares of a transferred record fails', async () => {
    registerAccessScopeDeclarationEntries([{
      moduleId: 'access_scopes',
      declarations: {
        bindings: [defineRelationshipBinding({
          entityId: DEAL,
          team: { kind: 'assignments' },
          sharing: true,
          recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
        })],
      },
    }])
    const recordId = randomUUID()
    const em = orm.em.fork()
    em.create(accessScopeEntities.AccessScopeRecordAssignment, { tenantId, organizationId: orgA, entityId: DEAL, recordId, userId: colleagueId, teamId: null, relation: 'owner' } as never)
    em.create(accessScopeEntities.AccessScopeRecordShare, { tenantId, organizationId: orgA, entityId: DEAL, recordId, granteeKind: 'user', granteeId: randomUUID(), access: 'read', source: 'manual', sharedByUserId: colleagueId } as never)
    await em.flush()
    await em.execute(`create function fail_share_update() returns trigger as $$ begin raise exception 'share update failed'; end $$ language plpgsql`)
    await em.execute('create trigger fail_share_update before update on access_scope_record_shares for each row execute function fail_share_update()')

    const environment: RecordAssignmentEnvironment = {
      resolveCallerUserId: async () => actorId,
      loadRecord: async () => ({ organizationId: orgA }),
      canRead: async () => true,
      canWrite: async () => true,
      hasFeatures: async () => true,
      hasBroadWrite: async () => true,
      userExists: async () => true,
      teamExists: async () => true,
    }
    const { assign } = createRecordAssignmentCommands(() => environment)
    const rbacService = { invalidateUserCache: async () => undefined, invalidateTenantCache: async () => undefined }
    const transfer = () => Promise.resolve(assign.execute({ entityId: DEAL, recordId, userId: actorId, relation: 'owner' }, commandContext({ rbacService })))
    const owners = async () => (await orm.em.fork().find(accessScopeEntities.AccessScopeRecordAssignment, { recordId, deletedAt: null })).map((row) => row.userId)
    const liveShares = () => orm.em.fork().count(accessScopeEntities.AccessScopeRecordShare, { recordId, deletedAt: null })

    await expect(transfer()).rejects.toThrow(/share update failed/)
    await expect(owners()).resolves.toEqual([colleagueId])
    await expect(liveShares()).resolves.toBe(1)

    await em.execute('drop trigger fail_share_update on access_scope_record_shares')
    await expect(transfer()).resolves.toMatchObject({ changed: true, revokedShareIds: [expect.any(String)] })
    await expect(owners()).resolves.toEqual([actorId])
    await expect(liveShares()).resolves.toBe(0)
  })
})
