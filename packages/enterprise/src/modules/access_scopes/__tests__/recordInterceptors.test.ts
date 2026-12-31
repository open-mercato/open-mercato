/** @jest-environment node */

import { describe, expect, it, jest, afterEach } from '@jest/globals'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import {
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  AccessSubjectRequiredError,
  bindRouteFeatureContext,
  createRecordAccess,
  createRecordReadGuard,
  type AccessSubject,
  type RecordReadGuard,
} from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getApiRouteManifests, registerApiRouteManifests } from '@open-mercato/shared/modules/registry'
import {
  defineCommandBinding,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  defineRoute,
  type AccessScopeCommandDeclaration,
  type AccessScopeDeclarations,
} from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import { accessScopes as builtInDeclarations } from '../data/access-scopes'
import { validateAccessScopeDeclarations } from '../lib/validation'
import type { RowAccessScope } from '../lib/rowAccess'
import {
  ACCESS_SCOPE_ERROR_CODES,
  COMMAND_WITHOUT_PRINCIPAL_REASON,
  createDeclaredCommandBefore,
  createDeclaredCommandBeforeUndo,
  createDeclaredRouteBefore,
  createDeclaredRouteMatcher,
  inferCommandAction,
  matchDeclaredRoute,
  resolveManifestRouteFeatures,
  type DeclaredCommandGuardDeps,
  type DeclaredRouteGuardDeps,
  type SnapshotAccessInput,
} from '../lib/recordInterceptors'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'
import { assertOwnerChangeAllowed } from '../services/ownerChange'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const NOTE = 'customers:customer_deal_note'
const DEAL_A = '10000000-0000-4000-8000-00000000000a'
const DEAL_B = '10000000-0000-4000-8000-00000000000b'
const DEAL_C = '10000000-0000-4000-8000-00000000000c'
const EDIT_FEATURE = 'customers.deals.manage'
const VIEW_FEATURE = 'customers.deals.view'

const auth = { sub: USER, userId: USER, tenantId: TENANT, orgId: null } as unknown as AuthContext

type GuardSpec = { active?: boolean; readable?: readonly string[]; throwSubjectRequired?: boolean }

function fakeGuard(spec: GuardSpec, subject: AccessSubject | null): RecordReadGuard {
  const readable = new Set(spec.readable ?? [])
  const fail = () => {
    if (spec.throwSubjectRequired) throw new AccessSubjectRequiredError(DEAL)
  }
  return {
    isActive: spec.active ?? true,
    subject,
    access: {} as RecordReadGuard['access'],
    decision: async () => ({ kind: 'unrestricted' }),
    canRead: jest.fn(async (_entityId: string, id: string | null | undefined) => {
      fail()
      return typeof id === 'string' && readable.has(id)
    }),
    filterIds: jest.fn(async (_entityId: string, ids: readonly string[]) => {
      fail()
      return ids.filter((id) => readable.has(id))
    }),
    filterRows: async (_entityId, rows) => rows,
    projectRecord: async (_entityId, record) => record,
    projectRows: async (_entityId, rows) => rows,
    readRows: async (_entityId, rows) => rows,
    rowPredicate: async () => null,
    ormScope: async () => ({ kind: 'unrestricted' }),
  }
}

function isWriteSubject(subject: AccessSubject | null): boolean {
  return subject?.kind === 'principal' && subject.requiredFeatures.length > 0
}

function owned<T>(value: T): T & { moduleId: string } {
  return { ...value, moduleId: 'test' }
}

function bindings(partial: Partial<AccessScopeEntityBindings> & { entityId: string }): AccessScopeEntityBindings {
  return { restrictions: [], relationship: null, parent: null, fields: [], ...partial }
}

const container = createContainer() as AwilixContainer

describe('declared route interceptor', () => {
  const route = owned(defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }))
  const request = (id: string, method: InterceptorRequest['method'] = 'GET'): InterceptorRequest => ({
    method,
    url: `http://localhost/api/customers/deals/${id}`,
    headers: {},
  })
  const context = (overrides: Partial<InterceptorContext> = {}): InterceptorContext => ({
    userId: USER,
    organizationId: '',
    tenantId: TENANT,
    em: {} as InterceptorContext['em'],
    container,
    auth,
    routePattern: '/customers/deals/[id]',
    ...overrides,
  })

  function setup(spec: GuardSpec, routes = [route]) {
    const subjects: Array<AccessSubject | null> = []
    const deps: DeclaredRouteGuardDeps = {
      routes: () => routes,
      resolveRouteFeatures: jest.fn(async () => [VIEW_FEATURE]),
      createGuard: jest.fn((_container, subject) => {
        subjects.push(subject)
        return fakeGuard(spec, subject)
      }),
    }
    return { before: createDeclaredRouteBefore(deps), deps, subjects }
  }

  it('passes every request through untouched when no routes are declared', async () => {
    const { before, deps } = setup({ readable: [] }, [])
    await expect(before(request(DEAL_A), context())).resolves.toEqual({ ok: true })
    expect(deps.createGuard).not.toHaveBeenCalled()
    expect(deps.resolveRouteFeatures).not.toHaveBeenCalled()
  })

  it('ignores routes that are not declared', async () => {
    const { before, deps } = setup({ readable: [] })
    await expect(before(request(DEAL_A), context({ routePattern: '/customers/people/[id]' }))).resolves.toEqual({ ok: true })
    expect(deps.createGuard).not.toHaveBeenCalled()
  })

  it('passes through when no record access hook is active', async () => {
    const { before } = setup({ active: false, readable: [] })
    await expect(before(request(DEAL_A), context())).resolves.toEqual({ ok: true })
  })

  it('admits a readable record with the route features in the subject', async () => {
    const { before, subjects } = setup({ readable: [DEAL_A] })
    await expect(before(request(DEAL_A), context({ effectiveOrganizationId: null }))).resolves.toEqual({ ok: true })
    expect(subjects[0]).toMatchObject({ kind: 'principal', userId: USER, requiredFeatures: [VIEW_FEATURE] })
  })

  it('takes the required features from the interceptor context without reading the route manifest', async () => {
    const { before, deps, subjects } = setup({ readable: [DEAL_A] })
    await expect(before(request(DEAL_A, 'PUT'), context({ requireFeatures: [EDIT_FEATURE, EDIT_FEATURE] }))).resolves.toEqual({ ok: true })
    expect(subjects[0]).toMatchObject({ kind: 'principal', requiredFeatures: [EDIT_FEATURE] })
    expect(deps.resolveRouteFeatures).not.toHaveBeenCalled()
  })

  it('keeps an empty context feature list instead of falling back to the manifest', async () => {
    const { before, deps, subjects } = setup({ readable: [DEAL_A] })
    await expect(before(request(DEAL_A), context({ requireFeatures: [] }))).resolves.toEqual({ ok: true })
    expect(subjects[0]).toMatchObject({ kind: 'principal', requiredFeatures: [] })
    expect(deps.resolveRouteFeatures).not.toHaveBeenCalled()
  })

  it('falls back to the route manifest when the dispatcher does not supply requireFeatures', async () => {
    const { before, deps } = setup({ readable: [DEAL_A] })
    await expect(before(request(DEAL_A), context())).resolves.toEqual({ ok: true })
    expect(deps.resolveRouteFeatures).toHaveBeenCalledWith('/customers/deals/[id]', 'GET')
  })

  it('answers 404 for a record outside the read scope', async () => {
    const { before } = setup({ readable: [DEAL_A] })
    await expect(before(request(DEAL_B, 'PUT'), context())).resolves.toEqual({
      ok: false,
      statusCode: 404,
      message: 'Record not found.',
    })
  })

  it('answers 403 with the stable write-denied code for a readable record outside the write scope', async () => {
    const { before, deps } = setup({ readable: [DEAL_A] })
    const guarded = createDeclaredRouteBefore({
      ...deps,
      createWriteGuard: jest.fn((_container, subject) => fakeGuard({ readable: [] }, subject)),
    })
    await expect(guarded(request(DEAL_A, 'PUT'), context())).resolves.toEqual({
      ok: false,
      statusCode: 403,
      message: 'You cannot change this record.',
      code: ACCESS_SCOPE_ERROR_CODES.writeDenied,
    })
    await expect(before(request(DEAL_A, 'PUT'), context())).resolves.toEqual({ ok: true })
  })

  it('answers 404 when the request carries no usable access subject', async () => {
    const { before } = setup({ readable: [DEAL_A], throwSubjectRequired: true })
    const result = await before(request(DEAL_A), context({ auth: undefined }))
    expect(result).toMatchObject({ ok: false, statusCode: 404 })
  })

  it('matches declared routes by normalized pattern and decodes the id segment', () => {
    expect(matchDeclaredRoute([route], 'customers/deals/[id]/', 'http://localhost/api/customers/deals/a%20b')).toEqual({ route, recordId: 'a b' })
    expect(matchDeclaredRoute([route], '/customers/deals/[id]', 'http://localhost/api/customers/deals/x/extra')).toEqual({ route, recordId: null })
    expect(matchDeclaredRoute([route], undefined, 'http://localhost/api/customers/deals/x')).toBeNull()
  })
})

describe('declared route matcher', () => {
  const deal = owned(defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }))
  const accept = owned(defineRoute({ entityId: DEAL, path: '/api/catalog/category-suggestions/[id]/accept', idParam: 'id' }))
  const match = (routes: Array<typeof deal>, path: string) => createDeclaredRouteMatcher(() => routes)({ path, method: 'GET', scope: 'request' })

  it('selects only concrete paths of declared routes', () => {
    expect(match([deal, accept], `customers/deals/${DEAL_A}`)).toBe(true)
    expect(match([deal, accept], `/api/catalog/category-suggestions/${DEAL_A}/accept`)).toBe(true)
    expect(match([deal, accept], 'customers/deals')).toBe(false)
    expect(match([deal, accept], `customers/deals/${DEAL_A}/extra`)).toBe(false)
    expect(match([deal, accept], `customers/people/${DEAL_A}`)).toBe(false)
    expect(match([deal, accept], `catalog/category-suggestions/${DEAL_A}/reject`)).toBe(false)
  })

  it('selects nothing without declared routes and follows registry changes', () => {
    let routes: Array<typeof deal> = []
    const matcher = createDeclaredRouteMatcher(() => routes)
    expect(matcher({ path: `customers/deals/${DEAL_A}`, method: 'GET', scope: 'request' })).toBe(false)
    routes = [deal]
    expect(matcher({ path: `customers/deals/${DEAL_A}`, method: 'GET', scope: 'request' })).toBe(true)
  })

  it('matches catch-all segments', () => {
    const files = owned(defineRoute({ entityId: DEAL, path: '/api/files/[...path]', idParam: 'path' }))
    const optional = owned(defineRoute({ entityId: DEAL, path: '/api/docs/[[...path]]', idParam: 'path' }))
    expect(match([files], 'files/a/b')).toBe(true)
    expect(match([files], 'files')).toBe(false)
    expect(match([optional], 'docs')).toBe(true)
    expect(match([optional], 'docs/a/b')).toBe(true)
  })
})

describe('route feature resolution from the API manifest', () => {
  const previous = getApiRouteManifests()
  afterEach(() => registerApiRouteManifests(previous))

  it('reads the per-method requireFeatures of the matched route file', async () => {
    registerApiRouteManifests([{
      moduleId: 'customers',
      kind: 'route-file',
      path: '/customers/deals/[id]',
      methods: ['GET', 'PUT'],
      load: async () => ({ metadata: { GET: { requireFeatures: [VIEW_FEATURE] }, PUT: { requireFeatures: [EDIT_FEATURE] } } }),
    }])
    await expect(resolveManifestRouteFeatures('/customers/deals/[id]', 'GET')).resolves.toEqual([VIEW_FEATURE])
    await expect(resolveManifestRouteFeatures('customers/deals/[id]', 'PUT')).resolves.toEqual([EDIT_FEATURE])
    await expect(resolveManifestRouteFeatures('/customers/deals/[id]', 'DELETE')).resolves.toEqual([])
  })
})

describe('declared command interceptor', () => {
  const dealCommands = owned(defineCommandBinding({
    entityId: DEAL,
    commandIds: ['customers.deals.create', 'customers.deals.update', 'customers.deals.delete', 'customers.deals.bulk_update'],
    writeFeatures: [EDIT_FEATURE],
  }))
  const noteCommands = owned(defineCommandBinding({ entityId: NOTE, commandIds: ['customers.deal_notes.create'], writeFeatures: [EDIT_FEATURE] }))
  const dealBindings = bindings({
    entityId: DEAL,
    restrictions: [owned(defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code' }))],
  })
  const nullableDealBindings = bindings({
    entityId: DEAL,
    restrictions: [owned(defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code', nullPolicy: 'allow' }))],
  })
  const noteBindings = bindings({
    entityId: NOTE,
    parent: owned(defineParentBinding({ entityId: NOTE, parent: { entityId: DEAL, column: 'deal_id' } })),
  })

  type Setup = {
    read?: GuardSpec
    write?: GuardSpec
    scope?: RowAccessScope | null
    entityBindings?: Record<string, AccessScopeEntityBindings>
    commands?: Array<AccessScopeCommandDeclaration & { moduleId: string }>
  }

  function setup(options: Setup = {}) {
    const commandMap = new Map<string, AccessScopeCommandDeclaration & { moduleId: string }>()
    for (const declaration of options.commands ?? [dealCommands, noteCommands]) {
      for (const commandId of declaration.commandIds) commandMap.set(commandId, declaration)
    }
    const subjects: Array<AccessScopeCommandDeclaration | AccessSubject | null> = []
    const deps: DeclaredCommandGuardDeps = {
      commands: () => commandMap,
      bindingsOf: (entityId) => options.entityBindings?.[entityId] ?? null,
      createGuard: jest.fn((_container, subject) => {
        subjects.push(subject)
        return fakeGuard(isWriteSubject(subject) ? options.write ?? {} : options.read ?? {}, subject)
      }),
      resolveScope: jest.fn(async () => options.scope ?? null),
    }
    return { before: createDeclaredCommandBefore(deps), deps, subjects }
  }

  const context = (commandId: string, overrides: Partial<CommandInterceptorContext> = {}): CommandInterceptorContext => ({
    commandId,
    auth,
    selectedOrganizationId: null,
    container,
    ...overrides,
  })

  it('leaves undeclared commands untouched', async () => {
    const { before, deps } = setup()
    await expect(before({ id: DEAL_A }, context('customers.people.update'))).resolves.toBeUndefined()
    expect(deps.createGuard).not.toHaveBeenCalled()
  })

  it('leaves declared commands untouched when no record access hook is active', async () => {
    const { before, deps } = setup({ read: { active: false }, write: { active: false }, entityBindings: { [DEAL]: dealBindings } })
    await expect(before({ id: DEAL_A, territoryCode: 'north' }, context('customers.deals.update'))).resolves.toBeUndefined()
    expect(deps.resolveScope).not.toHaveBeenCalled()
  })

  it('answers 404 for an update of an unreadable record', async () => {
    const { before } = setup({ read: { readable: [] }, write: { readable: [] } })
    await expect(before({ id: DEAL_A }, context('customers.deals.update'))).rejects.toMatchObject({ status: 404 })
  })

  it('answers 404 for a delete of an unreadable record addressed through the body', async () => {
    const { before } = setup({ read: { readable: [] }, write: { readable: [] } })
    await expect(before({ body: { id: DEAL_A } }, context('customers.deals.delete'))).rejects.toMatchObject({ status: 404 })
  })

  it('answers 403 ACCESS_SCOPE_WRITE_DENIED for a readable record outside the write scope', async () => {
    const { before } = setup({ read: { readable: [DEAL_A] }, write: { readable: [] } })
    const error = await before({ id: DEAL_A }, context('customers.deals.delete')).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CrudHttpError)
    expect(error).toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.writeDenied, error: 'You cannot change this record.' } })
  })

  it('admits a writable record and evaluates the write scope with the edit features', async () => {
    const { before, subjects } = setup({ read: { readable: [DEAL_A] }, write: { readable: [DEAL_A] } })
    await expect(before({ id: DEAL_A }, context('customers.deals.update'))).resolves.toBeUndefined()
    expect(subjects).toEqual([
      expect.objectContaining({ kind: 'principal', requiredFeatures: [] }),
      expect.objectContaining({ kind: 'principal', requiredFeatures: [EDIT_FEATURE] }),
    ])
  })

  it('prefers the features of the HTTP route over the declared write features', async () => {
    const request = new Request('http://localhost/api/customers/deals')
    bindRouteFeatureContext(request, { requireFeatures: ['customers.deals.edit_all'], effectiveOrganizationId: null })
    const { before, subjects } = setup({ read: { readable: [DEAL_A] }, write: { readable: [DEAL_A] } })
    await before({ id: DEAL_A }, context('customers.deals.update', { request }))
    expect(subjects[1]).toMatchObject({ requiredFeatures: ['customers.deals.edit_all'] })
  })

  it('evaluates commands without a principal as a system subject', async () => {
    const { before, subjects } = setup({ read: { readable: [DEAL_A] }, write: { readable: [DEAL_A] } })
    await before({ id: DEAL_A }, context('customers.deals.update', { auth: null }))
    expect(subjects[0]).toEqual({ kind: 'system', tenantId: null, reason: COMMAND_WITHOUT_PRINCIPAL_REASON })
  })

  it('answers 404 when the principal cannot form an access subject', async () => {
    const { before } = setup({ read: { throwSubjectRequired: true }, write: { throwSubjectRequired: true } })
    await expect(before({ id: DEAL_A }, context('customers.deals.update'))).rejects.toMatchObject({ status: 404 })
  })

  it('answers 403 ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE when a create sets an out-of-scope value', async () => {
    const { before } = setup({ entityBindings: { [DEAL]: dealBindings }, scope: { organizations: null, restrictions: { territory: ['north'] } } })
    await expect(before({ territoryCode: 'south' }, context('customers.deals.create')))
      .rejects.toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope } })
    await expect(before({ territory_code: 'north' }, context('customers.deals.create'))).resolves.toBeUndefined()
  })

  it('answers 403 when an update changes a bound value to an out-of-scope value', async () => {
    const { before } = setup({
      read: { readable: [DEAL_A] },
      write: { readable: [DEAL_A] },
      entityBindings: { [DEAL]: dealBindings },
      scope: { organizations: null, restrictions: { territory: ['north'] } },
    })
    await expect(before({ id: DEAL_A, body: { territoryCode: 'south' } }, context('customers.deals.update')))
      .rejects.toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope } })
  })

  it('applies the null policy and unrestricted dimensions to written values', async () => {
    const restricted = { organizations: null, restrictions: { territory: ['north'] } }
    const denyNull = setup({ entityBindings: { [DEAL]: dealBindings }, scope: restricted })
    await expect(denyNull.before({ territoryCode: null }, context('customers.deals.create'))).rejects.toMatchObject({ status: 403 })
    const allowNull = setup({ entityBindings: { [DEAL]: nullableDealBindings }, scope: restricted })
    await expect(allowNull.before({ territoryCode: null }, context('customers.deals.create'))).resolves.toBeUndefined()
    const unrestricted = setup({ entityBindings: { [DEAL]: dealBindings }, scope: { organizations: null, restrictions: {} } })
    await expect(unrestricted.before({ territoryCode: 'south' }, context('customers.deals.create'))).resolves.toBeUndefined()
    const noGrants = setup({ entityBindings: { [DEAL]: dealBindings }, scope: null })
    await expect(noGrants.before({ territoryCode: 'south' }, context('customers.deals.create'))).resolves.toBeUndefined()
  })

  it('enforces nullPolicy: deny on create when omitted and skips scope resolution on update or nullPolicy: allow', async () => {
    const restricted = { organizations: null, restrictions: { territory: ['north'] } }
    const denyCreate = setup({ entityBindings: { [DEAL]: dealBindings }, scope: restricted })
    await expect(denyCreate.before({ title: 'Renewal' }, context('customers.deals.create')))
      .rejects.toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope } })
    const allowCreate = setup({ entityBindings: { [DEAL]: nullableDealBindings }, scope: restricted })
    await expect(allowCreate.before({ title: 'Renewal' }, context('customers.deals.create'))).resolves.toBeUndefined()
    expect(allowCreate.deps.resolveScope).not.toHaveBeenCalled()
    const updateWithoutField = setup({
      read: { readable: [DEAL_A] },
      write: { readable: [DEAL_A] },
      entityBindings: { [DEAL]: dealBindings },
      scope: restricted,
    })
    await expect(updateWithoutField.before({ id: DEAL_A, title: 'Renewal' }, context('customers.deals.update'))).resolves.toBeUndefined()
    expect(updateWithoutField.deps.resolveScope).not.toHaveBeenCalled()
  })

  it('answers 403 when a child is created under a parent outside the write scope', async () => {
    const { before } = setup({ write: { readable: [DEAL_A] }, entityBindings: { [NOTE]: noteBindings } })
    await expect(before({ dealId: DEAL_B }, context('customers.deal_notes.create')))
      .rejects.toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope } })
    await expect(before({ dealId: DEAL_A }, context('customers.deal_notes.create'))).resolves.toBeUndefined()
  })

  it('skips out-of-scope rows of a bulk update', async () => {
    const { before } = setup({ read: { readable: [DEAL_A, DEAL_B, DEAL_C] }, write: { readable: [DEAL_A, DEAL_C] } })
    await expect(before({ ids: [DEAL_A, DEAL_B, DEAL_C] }, context('customers.deals.bulk_update')))
      .resolves.toEqual({ modifiedInput: { ids: [DEAL_A, DEAL_C] } })
    await expect(before({ body: { ids: [DEAL_B], stage: 'won' } }, context('customers.deals.bulk_update')))
      .resolves.toEqual({ modifiedInput: { body: { ids: [], stage: 'won' } } })
    await expect(before({ ids: [DEAL_A] }, context('customers.deals.bulk_update'))).resolves.toBeUndefined()
  })

  it('drops bulk rows the caller cannot read even when the write rule admits them', async () => {
    const { before } = setup({ read: { readable: [DEAL_A] }, write: { readable: [DEAL_A, DEAL_B] } })
    await expect(before({ ids: [DEAL_A, DEAL_B] }, context('customers.deals.bulk_update')))
      .resolves.toEqual({ modifiedInput: { ids: [DEAL_A] } })
  })

  it('answers 404 for an update or delete without a record target', async () => {
    const { before } = setup({ read: { readable: [DEAL_A] }, write: { readable: [DEAL_A] } })
    await expect(before({ stage: 'won' }, context('customers.deals.update'))).rejects.toMatchObject({ status: 404 })
    await expect(before({}, context('customers.deals.delete'))).rejects.toMatchObject({ status: 404 })
  })

  it('does not check written values on delete', async () => {
    const { before, deps } = setup({
      read: { readable: [DEAL_A] },
      write: { readable: [DEAL_A] },
      entityBindings: { [DEAL]: dealBindings },
      scope: { organizations: null, restrictions: { territory: ['north'] } },
    })
    await expect(before({ id: DEAL_A, territoryCode: 'south' }, context('customers.deals.delete'))).resolves.toBeUndefined()
    expect(deps.resolveScope).not.toHaveBeenCalled()
  })

  it('infers the command action from the id unless declared', () => {
    expect(inferCommandAction('customers.deals.create')).toBe('create')
    expect(inferCommandAction('customers.deals.delete')).toBe('delete')
    expect(inferCommandAction('customers.deals.bulk_delete')).toBe('delete')
    expect(inferCommandAction('customers.deals.reopen')).toBe('update')
    expect(inferCommandAction('customers.deals.reopen', 'create')).toBe('create')
  })
})

describe('inert by data with the real record access facade', () => {
  it('passes declared routes and commands through when the principal has no grants', async () => {
    const dealBindings = bindings({
      entityId: DEAL,
      restrictions: [owned(defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code' }))],
    })
    const resolveRowAccessScope = jest.fn(async () => ({ subjectId: null, scope: null }))
    const hook = createAccessScopeQueryHook({
      resolveRbac: () => ({ resolveRowAccessScope }),
      resolveTable: () => 'customer_deals',
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
    })
    const scoped = createContainer() as AwilixContainer
    scoped.register({ [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook), rbacService: asValue({ resolveRowAccessScope }) })

    const routeBefore = createDeclaredRouteBefore({
      routes: () => [owned(defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }))],
      resolveRouteFeatures: async () => [VIEW_FEATURE],
      createGuard: createRecordReadGuard,
    })
    await expect(routeBefore(
      { method: 'GET', url: `http://localhost/api/customers/deals/${DEAL_A}`, headers: {} },
      { userId: USER, organizationId: '', tenantId: TENANT, em: {} as InterceptorContext['em'], container: scoped, auth, routePattern: '/customers/deals/[id]' },
    )).resolves.toEqual({ ok: true })

    const commandBefore = createDeclaredCommandBefore({
      commands: () => new Map([['customers.deals.update', owned(defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }))]]),
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      createGuard: createRecordReadGuard,
      resolveScope: async () => null,
    })
    await expect(commandBefore(
      { id: DEAL_A, territoryCode: 'anywhere' },
      { commandId: 'customers.deals.update', auth, selectedOrganizationId: null, container: scoped },
    )).resolves.toBeUndefined()
    expect(resolveRowAccessScope).toHaveBeenCalled()
  })
})

describe('command declaration validation', () => {
  function codes(declarations: AccessScopeDeclarations): string[] {
    return validateAccessScopeDeclarations([{ moduleId: 'test', declarations }]).map((issue) => issue.code)
  }

  it('rejects unknown actions and malformed write features', () => {
    const invalidAction = { entityId: DEAL, commandIds: ['customers.deals.reopen'], action: 'archive' } as unknown as AccessScopeCommandDeclaration
    expect(codes({ commands: [invalidAction] })).toEqual(['invalid_command'])
    const invalidFeatures = { entityId: DEAL, commandIds: ['customers.deals.reopen'], writeFeatures: [''] } as unknown as AccessScopeCommandDeclaration
    expect(codes({ commands: [invalidFeatures] })).toEqual(['invalid_command'])
    expect(codes({ commands: [defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.reopen'], action: 'update', writeFeatures: [EDIT_FEATURE] })] })).toEqual([])
  })
})

describe('undo of a record without a company', () => {
  const COMMAND = 'customers.deals.delete'
  const undoBindings = bindings({
    entityId: DEAL,
    restrictions: [owned(defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code' }))],
  })

  const dealMetadata = {
    tableName: 'customer_deals',
    props: [{ fieldNames: ['id'] }, { fieldNames: ['organization_id'] }, { fieldNames: ['tenant_id'] }],
  }

  function undo(options: { organizations: string[] | null; recordExists: boolean }) {
    const query = {
      select: () => query,
      where: () => query,
      execute: async () => (options.recordExists ? [{ id: DEAL_A, organization_id: null }] : []),
    }
    const scoped = createContainer() as AwilixContainer
    scoped.register({
      em: asValue({
        getKysely: () => ({ selectFrom: () => query }),
        getMetadata: () => ({ find: (name: string) => (name === 'CustomerDeal' ? dealMetadata : undefined), getAll: () => new Map([['CustomerDeal', dealMetadata]]) }),
      }),
      rbacService: asValue({
        resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: options.organizations }),
      }),
    })
    const guard = { isActive: true, canRead: async () => options.recordExists, filterIds: async (_entityId: string, ids: readonly string[]) => [...ids] } as unknown as RecordReadGuard
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => new Map([[COMMAND, owned(defineCommandBinding({ entityId: DEAL, commandIds: [COMMAND], action: 'delete' }))]]),
      bindingsOf: () => undoBindings,
      createGuard: () => guard,
      createWriteGuard: () => guard,
      resolveScope: async () => ({ organizations: options.organizations, restrictions: {} }),
      recordExists: async () => options.recordExists,
    })
    return beforeUndo(
      { input: { id: DEAL_A }, logEntry: { resourceId: DEAL_A, snapshotBefore: { id: DEAL_A, tenantId: TENANT, organizationId: null } }, undoToken: 'undo' },
      { commandId: COMMAND, auth, selectedOrganizationId: null, container: scoped },
    )
  }

  it.each([true, false])('is refused for a company-limited user (record still stored: %s)', async (recordExists) => {
    await expect(undo({ organizations: ['org-a'], recordExists })).resolves.toMatchObject({ ok: false, status: 404 })
    await expect(undo({ organizations: null, recordExists })).resolves.toBeUndefined()
  })

  it('allows an unrestricted caller to undo a physically deleted deal with a real record guard', async () => {
    const dealMetadata = { tableName: 'customer_deals', properties: { organizationId: { fieldNames: ['organization_id'] } } }
    const emptyQuery = { select: () => emptyQuery, where: () => emptyQuery, execute: async () => [] }
    const scoped = createContainer() as AwilixContainer
    scoped.register({
      em: asValue({
        getKysely: () => ({ selectFrom: () => emptyQuery }),
        getMetadata: () => ({
          find: (name: string) => (name === 'CustomerDeal' ? dealMetadata : undefined),
          getAll: () => new Map([['CustomerDeal', dealMetadata]]),
        }),
      }),
      rbacService: asValue({
        resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: null }),
      }),
    })
    const realRecordAccess = createRecordAccess({
      queryHook: {
        governs: () => true,
        decide: async () => ({ kind: 'unrestricted' }),
      },
    })
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => new Map([[COMMAND, owned(defineCommandBinding({ entityId: DEAL, commandIds: [COMMAND], action: 'delete' }))]]),
      bindingsOf: () => undoBindings,
      createGuard: (_container, subject) => createRecordReadGuard(realRecordAccess, subject),
      createWriteGuard: (_container, subject) => createRecordReadGuard(realRecordAccess, subject),
      resolveScope: async () => ({ organizations: null, restrictions: {} }),
      recordExists: async () => false,
    })

    const result = await beforeUndo(
      {
        input: { id: DEAL_A },
        logEntry: {
          resourceId: DEAL_A,
          snapshotBefore: { deal: { id: DEAL_A, tenantId: TENANT, organizationId: 'org-a', ownerUserId: USER } },
        },
        undoToken: 'undo-unrestricted',
      },
      { commandId: COMMAND, auth, selectedOrganizationId: 'org-a', container: scoped },
    )
    expect(result).toBeUndefined()
  })

  it.each([
    { read: false, write: true, expected: { ok: false, status: 404 } },
    { read: true, write: false, expected: { ok: false, status: 403 } },
    { read: true, write: true, expected: undefined },
  ])('checks the snapshot of a physically deleted colleague deal against the caller rules (read: $read, write: $write)', async ({ read, write, expected }) => {
    const colleague = '00000000-0000-4000-8000-000000000099'
    const snapshotAccessible = jest.fn(async (_container: unknown, input: SnapshotAccessInput) => (input.mode === 'read' ? read : write))
    const relationship = owned(defineRelationshipBinding({
      entityId: DEAL,
      owner: ['owner_user_id'],
      recordFeatures: { read: VIEW_FEATURE, write: EDIT_FEATURE },
    }))
    const scoped = createContainer() as AwilixContainer
    scoped.register({
      rbacService: asValue({
        resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: ['org-a'] }),
      }),
    })
    const guard = { isActive: true, canRead: async () => false, filterIds: async () => [] } as unknown as RecordReadGuard
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => new Map([[COMMAND, owned(defineCommandBinding({ entityId: DEAL, commandIds: [COMMAND], action: 'delete' }))]]),
      bindingsOf: () => ({ ...undoBindings, relationship }),
      createGuard: () => guard,
      createWriteGuard: () => guard,
      resolveScope: async () => ({ organizations: ['org-a'], restrictions: {} }),
      recordExists: async () => false,
      snapshotAccessible,
      checkOwnerChange: async (_container, query) => assertOwnerChangeAllowed({
        loadPolicy: async () => ({ read: { restricted: true, own: true, team: true, subordinates: false, shared: false }, write: { restricted: true, own: true, team: true, subordinates: false, shared: false } }),
        resolveCallerUserId: async () => USER,
        loadStored: async () => null,
        hasReassignFeature: async () => false,
        broadWriteOrganizations: async () => [],
      }, query),
    })

    const result = await beforeUndo(
      {
        input: { id: DEAL_A },
        logEntry: {
          resourceId: DEAL_A,
          snapshotBefore: { deal: { id: DEAL_A, tenantId: TENANT, organizationId: 'org-a', ownerUserId: colleague } },
        },
        undoToken: 'undo-colleague-delete',
      },
      { commandId: COMMAND, auth, selectedOrganizationId: 'org-a', container: scoped },
    )
    if (expected) expect(result).toMatchObject(expected)
    else expect(result).toBeUndefined()
    expect(snapshotAccessible).toHaveBeenCalledWith(scoped, expect.objectContaining({
      entityId: DEAL,
      recordId: DEAL_A,
      mode: 'read',
      snapshot: expect.objectContaining({ ownerUserId: colleague }),
    }))
  })
})

describe('customers.todos.unlink', () => {
  const declaration = (builtInDeclarations.commands ?? []).find((command) => command.commandIds.includes('customers.todos.unlink'))

  it('is guarded as a delete of the linked interaction, on execute and on undo', async () => {
    expect(declaration).toMatchObject({ entityId: 'customers:customer_interaction', action: 'delete' })
    const canRead = jest.fn(async () => false)
    const guard = { isActive: true, canRead, filterIds: async () => [] } as unknown as RecordReadGuard
    const deps: DeclaredCommandGuardDeps = {
      commands: () => new Map([['customers.todos.unlink', owned(declaration!)]]),
      bindingsOf: () => null,
      createGuard: () => guard,
      createWriteGuard: () => guard,
      resolveScope: async () => ({ organizations: null, restrictions: {} }),
    }
    const context = { commandId: 'customers.todos.unlink', auth, selectedOrganizationId: null, container: createContainer() as AwilixContainer }

    await expect(createDeclaredCommandBefore(deps)({ linkId: DEAL_A, tenantId: TENANT, organizationId: 'org-a' }, context)).rejects.toMatchObject({ status: 404 })
    await expect(createDeclaredCommandBeforeUndo(deps)(
      { input: {}, logEntry: { resourceId: DEAL_A, snapshotBefore: { interaction: { id: DEAL_A, tenantId: TENANT, organizationId: 'org-a', dealId: DEAL_B } } }, undoToken: 'undo-unlink' },
      context,
    )).resolves.toMatchObject({ ok: false, status: 404 })
    expect(canRead).toHaveBeenCalledTimes(2)
    expect(canRead).toHaveBeenCalledWith('customers:customer_interaction', DEAL_A)
  })
})
