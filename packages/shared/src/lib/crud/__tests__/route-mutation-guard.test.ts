import type { AwilixContainer } from 'awilix'
import { registerMutationGuards } from '../mutation-guard-store'
import { bridgeLegacyGuard, type MutationGuard } from '../mutation-guard-registry'
import { runRouteMutationGuards, toRegistryMutationOperation } from '../route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import * as telemetry from '../../telemetry/runtime'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})
const loggerError = createLogger('shared').error as jest.Mock
const loggerWarn = createLogger('shared').warn as jest.Mock

type Registrations = Record<string, unknown>

function makeContainer(registrations: Registrations = {}): AwilixContainer {
  return {
    hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(registrations, name),
    resolve: (name: string) => {
      if (Object.prototype.hasOwnProperty.call(registrations, name)) return registrations[name]
      throw new Error(`[test] no registration for ${name}`)
    },
  } as unknown as AwilixContainer
}

function makeRequest(method = 'POST'): Request {
  return new Request('https://example.test/api/things', { method })
}

function makeGuard(overrides: Partial<MutationGuard> & { id: string }): MutationGuard {
  return {
    targetEntity: 'things.thing',
    operations: ['create', 'update', 'delete'],
    priority: 50,
    validate: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  }
}

function registerStoreGuards(guards: MutationGuard[]) {
  registerMutationGuards([{ moduleId: 'things', guards }])
}

const baseAuth = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userFeatures: [] as string[],
}
const baseInput = {
  resourceKind: 'things.thing',
  resourceId: 'thing-1',
  operation: 'update' as const,
  mutationPayload: { title: 'Updated' },
}

afterEach(() => {
  registerMutationGuards([])
  jest.restoreAllMocks()
})

describe('toRegistryMutationOperation', () => {
  it('passes create and delete through and maps update/custom/undefined to update', () => {
    expect(toRegistryMutationOperation('create')).toBe('create')
    expect(toRegistryMutationOperation('delete')).toBe('delete')
    expect(toRegistryMutationOperation('update')).toBe('update')
    expect(toRegistryMutationOperation('custom')).toBe('update')
    expect(toRegistryMutationOperation(undefined)).toBe('update')
  })
})

describe('runRouteMutationGuards', () => {
  it('runs a registry-store guard the legacy bridge path would have skipped', async () => {
    const guard = makeGuard({ id: 'store-guard' })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: baseInput,
    })

    expect(result.ok).toBe(true)
    expect(guard.validate).toHaveBeenCalledTimes(1)
  })

  it('blocks and returns a ready response when a store guard rejects', async () => {
    const guard = makeGuard({
      id: 'blocking-guard',
      validate: jest.fn().mockResolvedValue({ ok: false, status: 422, body: { error: 'nope' } }),
    })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: baseInput,
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected blocked result')
    expect(result.errorStatus).toBe(422)
    expect(result.errorBody).toEqual({ error: 'nope' })
    expect(result.response.status).toBe(422)
    await expect(result.response.json()).resolves.toEqual({ error: 'nope' })
  })

  it('threads modifiedPayload from a store guard', async () => {
    const guard = makeGuard({
      id: 'transform-guard',
      validate: jest.fn().mockResolvedValue({ ok: true, modifiedPayload: { extra: true } }),
    })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: baseInput,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected passed result')
    expect(result.modifiedPayload).toEqual({ title: 'Updated', extra: true })
  })

  it('runs afterSuccess callbacks via runAfterSuccess()', async () => {
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    const guard = makeGuard({
      id: 'after-guard',
      validate: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { ping: 1 } }),
      afterSuccess,
    })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: baseInput,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected passed result')
    expect(afterSuccess).not.toHaveBeenCalled()

    await result.runAfterSuccess()

    expect(afterSuccess).toHaveBeenCalledTimes(1)
    expect(afterSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'things.thing', resourceId: 'thing-1', metadata: { ping: 1 } }),
    )
  })

  it.each([['create', 'create', 'create'], ['custom', 'custom', 'update'], ['custom', 'create', 'create']] as const)(
    'preserves legacy %s while route %s runs registry %s with the committed resource ID',
    async (legacyOperation, routeOperation, operation) => {
      const service = {
        validateMutation: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
        afterMutationSuccess: jest.fn(),
      }
      const guard = makeGuard({
        id: 'registry',
        validate: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
        afterSuccess: jest.fn(),
      })
      registerStoreGuards([guard])
      const result = await runRouteMutationGuards({
        container: makeContainer({ crudMutationGuardService: service }),
        req: makeRequest(),
        auth: baseAuth,
        input: { ...baseInput, operation: routeOperation },
        legacyOperation,
        legacyValidationResourceId: '',
      })
      expect(service.validateMutation).toHaveBeenCalledWith(expect.objectContaining({
        operation: legacyOperation, resourceId: '',
      }))
      expect(guard.validate).toHaveBeenCalledWith(expect.objectContaining({ operation, resourceId: baseInput.resourceId }))
      if (!result.ok) throw new Error('expected passed result')
      await result.runAfterSuccess('committed-id')
      expect(service.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({ operation: legacyOperation, resourceId: 'committed-id' }))
      expect(guard.afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ operation, resourceId: 'committed-id' }))
    },
  )

  it('keeps the legacy callback resource identity when a create guard receives the committed ID', async () => {
    const service = {
      validateMutation: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
      afterMutationSuccess: jest.fn(),
    }
    const guard = makeGuard({
      id: 'registry',
      validate: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess: jest.fn(),
    })
    registerStoreGuards([guard])
    const result = await runRouteMutationGuards({
      container: makeContainer({ crudMutationGuardService: service }),
      req: makeRequest(),
      auth: baseAuth,
      input: { ...baseInput, resourceId: 'legacy-organization-id', operation: 'create' },
      legacyOperation: 'create',
    })

    if (!result.ok) throw new Error('expected passed result')
    await result.runAfterSuccess('committed-label-id', 'legacy-organization-id')

    expect(service.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'legacy-organization-id' }))
    expect(guard.afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'committed-label-id' }))
  })

  it('reports afterSuccess errors without failing the committed write during a telemetry outage', async () => {
    loggerError.mockClear()
    const failure = new Error('after boom')
    const guard = makeGuard({
      id: 'throwing-after-guard',
      validate: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess: jest.fn().mockRejectedValue(failure),
    })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: baseInput,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected passed result')
    const reportError = jest.fn(() => { throw new Error('telemetry unavailable') })
    const runtime = jest.spyOn(telemetry, 'getTelemetryRuntime').mockReturnValue({ reportError } as unknown as telemetry.TelemetryRuntime)
    try {
      await expect(result.runAfterSuccess()).resolves.toBeUndefined()
      expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'shared.route_mutation_guard_after_success_failed' }))
    } finally {
      runtime.mockRestore()
    }
    expect(loggerError).toHaveBeenCalledWith('Mutation guard afterSuccess failed', expect.objectContaining({ guardId: 'throwing-after-guard' }))
  })

  it('skips feature-gated guards when the caller lacks the feature', async () => {
    const guard = makeGuard({
      id: 'gated-guard',
      features: ['premium.locks'],
      validate: jest.fn().mockResolvedValue({ ok: false, message: 'should not run' }),
    })
    registerStoreGuards([guard])

    const passes = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: { ...baseAuth, userFeatures: [] },
      input: baseInput,
    })
    expect(passes.ok).toBe(true)
    expect(guard.validate).not.toHaveBeenCalled()

    const blocks = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: { ...baseAuth, userFeatures: ['premium.locks'] },
      input: baseInput,
    })
    expect(blocks.ok).toBe(false)
  })

  it('resolves userFeatures from rbacService when not pre-supplied', async () => {
    const getGrantedFeatures = jest.fn().mockResolvedValue(['premium.locks'])
    const guard = makeGuard({
      id: 'gated-guard',
      features: ['premium.locks'],
      validate: jest.fn().mockResolvedValue({ ok: false, message: 'blocked via rbac-resolved features' }),
    })
    registerStoreGuards([guard])

    const result = await runRouteMutationGuards({
      container: makeContainer({ rbacService: { getGrantedFeatures } }),
      req: makeRequest(),
      auth: { userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      input: baseInput,
    })

    expect(getGrantedFeatures).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(result.ok).toBe(false)
  })

  it('matches guards against the authenticated subject while keeping the callback actor', async () => {
    const getGrantedFeatures = jest.fn(async (subject: string) =>
      subject === 'api_key:staff' ? ['keys.lock'] : ['staff.lock'],
    )
    const keyGuard = makeGuard({
      id: 'key-guard',
      features: ['keys.lock'],
      validate: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess: jest.fn(),
    })
    const staffGuard = makeGuard({ id: 'staff-guard', features: ['staff.lock'] })
    registerStoreGuards([keyGuard, staffGuard])
    const result = await runRouteMutationGuards({
      container: makeContainer({ rbacService: { getGrantedFeatures } }),
      req: makeRequest(),
      auth: { userId: 'staff', featurePrincipalId: 'api_key:staff', tenantId: 'tenant', organizationId: 'org' },
      input: baseInput,
    })
    expect(getGrantedFeatures).toHaveBeenCalledWith('api_key:staff', { tenantId: 'tenant', organizationId: 'org' })
    expect(keyGuard.validate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'staff' }))
    expect(staffGuard.validate).not.toHaveBeenCalled()
    if (!result.ok) throw new Error('expected passed result')
    await result.runAfterSuccess()
    expect(keyGuard.afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'staff' }))
  })

  it('maps a custom operation to update so update-scoped guards run', async () => {
    const updateGuard = makeGuard({
      id: 'update-only-guard',
      operations: ['update'],
      validate: jest.fn().mockResolvedValue({ ok: true }),
    })
    const createGuard = makeGuard({
      id: 'create-only-guard',
      operations: ['create'],
      validate: jest.fn().mockResolvedValue({ ok: true }),
    })
    registerStoreGuards([updateGuard, createGuard])

    const result = await runRouteMutationGuards({
      container: makeContainer(),
      req: makeRequest(),
      auth: baseAuth,
      input: { ...baseInput, operation: 'custom' },
    })

    expect(result.ok).toBe(true)
    expect(updateGuard.validate).toHaveBeenCalledTimes(1)
    expect(createGuard.validate).not.toHaveBeenCalled()
  })

  it('includes the bridged legacy DI guard', async () => {
    const legacyService = {
      validateMutation: jest.fn().mockResolvedValue({ ok: false, status: 409, body: { error: 'locked' } }),
      afterMutationSuccess: jest.fn().mockResolvedValue(undefined),
    }

    const result = await runRouteMutationGuards({
      container: makeContainer({ crudMutationGuardService: legacyService }),
      req: makeRequest('PUT'),
      auth: baseAuth,
      input: baseInput,
    })

    expect(legacyService.validateMutation).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected blocked result')
    expect(result.errorStatus).toBe(409)
    expect(result.errorBody).toEqual({ error: 'locked' })
  })

  it('warns only once when the registered legacy guard cannot be resolved', () => {
    delete (globalThis as Record<string, unknown>).__openMercatoCrudMutationGuardResolutionWarningEmitted__
    loggerWarn.mockClear()
    const resolutionError = new Error('Could not resolve scopedEm')
    const container = {
      hasRegistration: () => true,
      resolve: () => {
        throw resolutionError
      },
    } as unknown as AwilixContainer

    expect(bridgeLegacyGuard(container)).toBeNull()
    expect(bridgeLegacyGuard(container)).toBeNull()
    expect(loggerWarn).toHaveBeenCalledTimes(1)
    expect(loggerWarn).toHaveBeenCalledWith(
      'CRUD mutation guard service could not be resolved; the legacy guard bridge is disabled',
      { err: resolutionError },
    )
  })
})
