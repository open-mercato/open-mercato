import { createContainer, asValue, InjectionMode } from 'awilix'
import { createMemoryStrategy } from '@open-mercato/cache'
import { CommandBus, commandRegistry, registerCommand } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const foreignOrganizationId = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId, organizationId }
const noAccess = { isSuperAdmin: false, features: [], organizations: [] }
const nonUserSubjects = ['system:demo', 'system:example_customers_sync:outbound', 'ecommerce:storefront']

function createAbortingEm() {
  const fail = () => {
    throw new Error('invalid input syntax for type uuid; current transaction is aborted')
  }
  const em = {
    findOne: jest.fn(fail),
    find: jest.fn(fail),
    count: jest.fn(fail),
    fork: jest.fn(fail),
  }
  return em
}

function createService() {
  const serviceEm = createAbortingEm()
  const service = new RbacService(serviceEm as never, createMemoryStrategy(), {
    resolveAncestorIds: jest.fn().mockResolvedValue([]),
  } as never)
  return { service, serviceEm }
}

describe('RbacService with a namespaced non-user subject (#8633)', () => {
  it.each(nonUserSubjects)('denies %s inside a transaction without querying the database', async (subject) => {
    const { service, serviceEm } = createService()
    const transactionalEm = createAbortingEm()

    await expect(service.loadAclWithEntityManager(transactionalEm as never, subject, scope)).resolves.toEqual(noAccess)
    await expect(service.getGrantedFeaturesWithEntityManager(transactionalEm as never, subject, scope)).resolves.toEqual([])
    await expect(
      service.userHasAllFeaturesWithEntityManager(transactionalEm as never, subject, ['customers.deals.edit'], scope),
    ).resolves.toBe(false)

    for (const em of [transactionalEm, serviceEm]) {
      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.find).not.toHaveBeenCalled()
      expect(em.count).not.toHaveBeenCalled()
      expect(em.fork).not.toHaveBeenCalled()
    }
  })

  it.each(nonUserSubjects)('denies %s outside a transaction without querying the database', async (subject) => {
    const { service, serviceEm } = createService()

    await expect(service.loadAcl(subject, scope)).resolves.toEqual(noAccess)
    await expect(service.getGrantedFeatures(subject, scope)).resolves.toEqual([])
    await expect(service.userHasAllFeatures(subject, ['customers.deals.edit'], scope)).resolves.toBe(false)

    expect(serviceEm.findOne).not.toHaveBeenCalled()
    expect(serviceEm.find).not.toHaveBeenCalled()
    expect(serviceEm.fork).not.toHaveBeenCalled()
  })
})

describe('organization scope for a namespaced non-user subject (#8633)', () => {
  function createScopeEm() {
    return {
      find: jest.fn(async () => [
        { id: organizationId, descendantIds: [] },
        { id: foreignOrganizationId, descendantIds: [] },
      ]),
    }
  }

  it.each(nonUserSubjects)('does not widen %s to every organization on an all-organizations selection', async (subject) => {
    const { service } = createService()

    const scope = await resolveOrganizationScope({
      em: createScopeEm() as never,
      rbac: service,
      auth: { sub: subject, tenantId, orgId: null } as never,
      selectedId: ALL_ORGANIZATIONS_COOKIE_VALUE,
    })

    expect(scope.allowedIds).toEqual([])
    expect(scope.filterIds).toEqual([])
    expect(scope.selectedId).toBeNull()
  })

  it.each(nonUserSubjects)('does not let %s select an organization it was never granted', async (subject) => {
    const { service } = createService()

    const scope = await resolveOrganizationScope({
      em: createScopeEm() as never,
      rbac: service,
      auth: { sub: subject, tenantId, orgId: null } as never,
      selectedId: foreignOrganizationId,
    })

    expect(scope.selectedId).toBeNull()
    expect(scope.filterIds).toEqual([])
    expect(scope.allowedIds).toEqual([])
  })
})

describe('CommandBus on transactionalEm with a system actor and interceptors (#8633)', () => {
  afterEach(() => {
    commandRegistry.clear()
    registerCommandInterceptors([])
  })

  it('runs the command on the caller transaction and gives interceptors no features', async () => {
    const transactionalEm = createAbortingEm()
    const { service } = createService()
    const execute = jest.fn(async () => ({ ok: true }))
    registerCommand({ id: 'test.system_actor.transactional', execute })
    const ungated = jest.fn(async () => undefined)
    const gated = jest.fn(async () => undefined)
    registerCommandInterceptors([{
      moduleId: 'test',
      interceptors: [
        { id: 'test.ungated', targetCommand: 'test.*', beforeExecute: ungated },
        { id: 'test.gated', targetCommand: 'test.*', features: ['test.manage'], beforeExecute: gated },
      ],
    }])
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      rbacService: asValue(service),
      actionLogService: asValue({ log: jest.fn(async () => null) }),
    })

    await expect(new CommandBus().execute('test.system_actor.transactional', {
      input: {},
      ctx: {
        container,
        auth: { sub: 'system:demo', tenantId, orgId: organizationId },
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: null,
        transactionalEm: transactionalEm as never,
      },
    })).resolves.toMatchObject({ result: { ok: true } })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(ungated).toHaveBeenCalledTimes(1)
    expect(gated).not.toHaveBeenCalled()
    expect(transactionalEm.findOne).not.toHaveBeenCalled()
    expect(transactionalEm.find).not.toHaveBeenCalled()
  })
})
