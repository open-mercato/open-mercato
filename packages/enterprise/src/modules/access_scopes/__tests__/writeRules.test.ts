/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { ACCESS_SCOPE_QUERY_HOOK_DI_KEY, type AccessSubject } from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  defineCommandBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  defineRoute,
} from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import type { RowAccessScope } from '../lib/rowAccess'
import {
  ACCESS_SCOPE_ERROR_CODES,
  createDeclaredCommandBefore,
  createDeclaredRouteBefore,
  defaultCreateWriteGuard,
  type DeclaredCommandGuardDeps,
  type RecordGuard,
  type RestrictionLookupQuery,
} from '../lib/recordInterceptors'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const STAGE = 'customers:customer_pipeline_stage'
const DEAL_MINE = '10000000-0000-4000-8000-00000000000a'
const DEAL_THEIRS = '10000000-0000-4000-8000-00000000000b'
const PIPELINE_IN = '20000000-0000-4000-8000-00000000000a'
const PIPELINE_OUT = '20000000-0000-4000-8000-00000000000b'
const STAGE_IN = '30000000-0000-4000-8000-00000000000a'
const STAGE_OUT = '30000000-0000-4000-8000-00000000000b'
const STAGE_MISSING = '30000000-0000-4000-8000-00000000000c'
const EDIT_FEATURE = 'customers.deals.manage'

const auth = { sub: USER, userId: USER, tenantId: TENANT, orgId: null } as unknown as AuthContext
const container = createContainer() as AwilixContainer

function owned<T>(value: T): T & { moduleId: string } {
  return { ...value, moduleId: 'test' }
}

function guard(readable: readonly string[]): RecordGuard {
  const allowed = new Set(readable)
  return {
    isActive: true,
    canRead: jest.fn(async (_entityId: string, id: string | null | undefined) => typeof id === 'string' && allowed.has(id)),
    filterIds: jest.fn(async (_entityId: string, ids: readonly string[]) => ids.filter((id) => allowed.has(id))),
  }
}

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [owned(defineRestrictionBinding({
    entityId: DEAL,
    dimension: 'sales_pipeline',
    column: 'pipeline_id',
    derive: [{ input: 'pipeline_stage_id', lookup: { entityId: STAGE, column: 'pipeline_id' } }],
  }))],
  relationship: owned(defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'] })),
  parent: null,
  fields: [],
}

const dealCommands = owned(defineCommandBinding({
  entityId: DEAL,
  commandIds: ['customers.deals.create', 'customers.deals.update', 'customers.deals.delete', 'customers.deals.bulk_update'],
  writeFeatures: [EDIT_FEATURE],
}))

const STAGE_PIPELINES: Record<string, string> = { [STAGE_IN]: PIPELINE_IN, [STAGE_OUT]: PIPELINE_OUT }

function setupCommand(options: { writable?: readonly string[]; scope?: RowAccessScope | null; lookup?: boolean } = {}) {
  const commandMap = new Map(dealCommands.commandIds.map((commandId) => [commandId, dealCommands]))
  const lookups: RestrictionLookupQuery[] = []
  const deps: DeclaredCommandGuardDeps = {
    commands: () => commandMap,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
    createGuard: jest.fn(() => guard([DEAL_MINE, DEAL_THEIRS])),
    createWriteGuard: jest.fn(() => guard(options.writable ?? [DEAL_MINE])),
    resolveScope: jest.fn(async () => (options.scope === undefined ? { organizations: null, restrictions: { sales_pipeline: [PIPELINE_IN] } } : options.scope)),
    lookupRestrictionValue: options.lookup === false ? undefined : jest.fn(async (_container: AwilixContainer, query: RestrictionLookupQuery) => {
      lookups.push(query)
      return STAGE_PIPELINES[query.id]
    }),
  }
  return { before: createDeclaredCommandBefore(deps), deps, lookups }
}

function commandContext(commandId: string): CommandInterceptorContext {
  return { commandId, auth, selectedOrganizationId: null, container }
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

describe('relationship write rule in command interceptors', () => {
  it('rejects an update of a readable record outside the write rule with ACCESS_SCOPE_WRITE_DENIED', async () => {
    const { before } = setupCommand()
    const error = await rejection(before({ id: DEAL_THEIRS, title: 'x' }, commandContext('customers.deals.update')))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ERROR_CODES.writeDenied })
    await expect(before({ id: DEAL_MINE, title: 'x' }, commandContext('customers.deals.update'))).resolves.toBeUndefined()
  })

  it('rejects a delete outside the write rule and narrows bulk updates to writable rows', async () => {
    const { before } = setupCommand()
    await expect(rejection(before({ id: DEAL_THEIRS }, commandContext('customers.deals.delete'))))
      .resolves.toMatchObject({ status: 403 })
    await expect(before({ ids: [DEAL_MINE, DEAL_THEIRS] }, commandContext('customers.deals.bulk_update')))
      .resolves.toEqual({ modifiedInput: { ids: [DEAL_MINE] } })
  })
})

describe('derived restriction values in command interceptors', () => {
  it('rejects a stage-only update that moves a deal into an out-of-scope pipeline', async () => {
    const { before, lookups } = setupCommand()
    const error = await rejection(before({ id: DEAL_MINE, pipelineStageId: STAGE_OUT }, commandContext('customers.deals.update')))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope })
    expect(lookups).toEqual([{ entityId: STAGE, column: 'pipeline_id', id: STAGE_OUT, tenantId: TENANT }])
  })

  it('accepts a stage inside the scope and leaves a missing stage to the command', async () => {
    const { before } = setupCommand()
    await expect(before({ id: DEAL_MINE, pipelineStageId: STAGE_IN }, commandContext('customers.deals.update'))).resolves.toBeUndefined()
    await expect(before({ id: DEAL_MINE, pipelineStageId: STAGE_MISSING }, commandContext('customers.deals.update'))).resolves.toBeUndefined()
  })

  it('checks the explicit column first and derives nothing when it is present', async () => {
    const { before, lookups } = setupCommand()
    await expect(rejection(before({ id: DEAL_MINE, pipelineId: PIPELINE_OUT, pipelineStageId: STAGE_IN }, commandContext('customers.deals.update'))))
      .resolves.toMatchObject({ status: 403 })
    expect(lookups).toEqual([])
  })

  it('checks derived values on create and skips the lookup when the dimension is unrestricted', async () => {
    const restricted = setupCommand()
    await expect(rejection(restricted.before({ title: 'New', pipelineStageId: STAGE_OUT }, commandContext('customers.deals.create'))))
      .resolves.toMatchObject({ status: 403 })
    const unrestricted = setupCommand({ scope: { organizations: null, restrictions: {} } })
    await expect(unrestricted.before({ title: 'New', pipelineStageId: STAGE_OUT }, commandContext('customers.deals.create'))).resolves.toBeUndefined()
  })

  it('fails closed when no lookup is available', async () => {
    const { before } = setupCommand({ lookup: false })
    await expect(rejection(before({ id: DEAL_MINE, pipelineStageId: STAGE_IN }, commandContext('customers.deals.update'))))
      .resolves.toMatchObject({ status: 403 })
  })
})

describe('relationship write rule in route interceptors', () => {
  const route = owned(defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }))
  const request = (id: string, method: InterceptorRequest['method']): InterceptorRequest => ({
    method,
    url: `http://localhost/api/customers/deals/${id}`,
    headers: {},
  })
  const context: InterceptorContext = {
    userId: USER,
    organizationId: '',
    tenantId: TENANT,
    em: {} as InterceptorContext['em'],
    container,
    auth,
    routePattern: '/customers/deals/[id]',
    requireFeatures: [EDIT_FEATURE],
  }
  const before = createDeclaredRouteBefore({
    routes: () => [route],
    resolveRouteFeatures: async () => [],
    createGuard: () => guard([DEAL_MINE, DEAL_THEIRS]),
    createWriteGuard: () => guard([DEAL_MINE]),
  })

  it('lets reads through and rejects writes outside the write rule with 403', async () => {
    await expect(before(request(DEAL_THEIRS, 'GET'), context)).resolves.toEqual({ ok: true })
    await expect(before(request(DEAL_THEIRS, 'PUT'), context)).resolves.toMatchObject({ ok: false, statusCode: 403 })
    await expect(before(request(DEAL_MINE, 'DELETE'), context)).resolves.toEqual({ ok: true })
  })
})

describe('default write guard', () => {
  const subject: AccessSubject = {
    kind: 'principal',
    userId: USER,
    tenantId: TENANT,
    requiredFeatures: [EDIT_FEATURE],
    effectiveOrganizationId: null,
  }

  it('evaluates the hook in write mode and queries only governed entities', async () => {
    const decideWrite = jest.fn(async () => ({ kind: 'deny' as const, reason: 'test' }))
    const hook = { ...createAccessScopeQueryHook({ resolveRbac: () => null, resolveTable: () => null, bindingsOf: () => null }), decideWrite, governs: () => true }
    const scoped = createContainer() as AwilixContainer
    scoped.register({ [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook) })
    const writeGuard = defaultCreateWriteGuard(scoped, subject)
    await expect(writeGuard.canRead(DEAL, DEAL_MINE)).resolves.toBe(false)
    await expect(writeGuard.filterIds(DEAL, [DEAL_MINE])).resolves.toEqual([])
    expect(decideWrite).toHaveBeenCalledWith(DEAL, subject)
    await expect(writeGuard.canRead(DEAL, null)).resolves.toBe(false)
  })

  it('falls back to the read guard when the registered hook has no write mode', async () => {
    const scoped = createContainer() as AwilixContainer
    const writeGuard = defaultCreateWriteGuard(scoped, subject)
    expect(writeGuard.isActive).toBe(false)
    await expect(writeGuard.canRead(DEAL, DEAL_MINE)).resolves.toBe(true)
  })
})
