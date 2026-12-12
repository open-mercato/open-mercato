import { AsyncLocalStorage } from 'node:async_hooks'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerDatabaseRuntimeAdapter, type DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { hasPersistedWorkspace, runOnboardingIdentity, runOnboardingTenant, withOnboardingSlowStepWarning } from '../modules/onboarding/lib/tenant-continuation'
import { OnboardingRequest } from '../modules/onboarding/data/entities'

const validateBinding = jest.fn()
const storage = new AsyncLocalStorage<{ context: DatabaseExecutionContext; active: boolean }>()
const containers: unknown[] = []

jest.mock('@open-mercato/shared/lib/db/declarations', () => ({
  validateDeclaredDatabaseBinding: (...args: unknown[]) => validateBinding(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const scope = storage.getStore()
    if (!scope?.active) throw new Error('inactive container scope')
    const container = { scope, resolve: () => ({ scope }), dispose: jest.fn(async () => {
      await Promise.resolve()
      expect(storage.getStore()).toBe(scope)
      expect(scope.active).toBe(true)
    }) }
    containers.push(container)
    return container
  },
}))

beforeAll(() => {
  const run = <Result,>(context: DatabaseExecutionContext, callback: () => Result): Result => {
    const scope = { context, active: true }
    return storage.run(scope, () => {
      const result = callback()
      void Promise.resolve(result).then(() => { scope.active = false }, () => { scope.active = false })
      return result
    })
  }
  registerDatabaseRuntimeAdapter({
    id: 'onboarding-test', version: '1', configurationKey: 'test',
    configurePool: () => ({ ready: async () => {}, dispose: () => {} }),
    run, runFresh: run,
  })
})

beforeEach(() => { jest.clearAllMocks(); containers.length = 0 })

it('requires a live persisted tenant and its matching organization', async () => {
  const request = Object.assign(new OnboardingRequest(), { tenantId: 'tenant-a', organizationId: 'org-a' })
  validateBinding.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  expect(await hasPersistedWorkspace({} as EntityManager, request)).toBe(false)
  expect(validateBinding).toHaveBeenCalledWith({
    context: { kind: 'tenant', tenantId: 'tenant-a', source: 'public-token', operation: 'onboarding-binding' },
    organization: { id: 'org-a' },
  }, { requireValidator: true })
  expect(await hasPersistedWorkspace({} as EntityManager, request)).toBe(true)
  request.deletedAt = new Date()
  expect(await hasPersistedWorkspace({} as EntityManager, request)).toBe(false)
  expect(validateBinding).toHaveBeenCalledTimes(2)
})

it('constructs each continuation container under its own live tenant invocation', async () => {
  await runOnboardingIdentity(async () => {
    await runOnboardingTenant('tenant-a', async () => {
      expect(storage.getStore()?.context).toMatchObject({ kind: 'tenant', tenantId: 'tenant-a' })
      expect(storage.getStore()?.active).toBe(true)
    })
    expect(storage.getStore()?.context.kind).toBe('identity')
    await runOnboardingTenant('tenant-a', async () => {})
  })
  expect(containers).toHaveLength(2)
  expect(containers[0]).not.toBe(containers[1])
})

it('keeps tenant authority for a slow seed hook until it finishes and only warns past the threshold', async () => {
  jest.useFakeTimers()
  try {
    let resume: () => void = () => {}
    let lateAuthority: boolean | undefined
    const onSlow = jest.fn()
    const delayed = new Promise<void>((resolve) => { resume = resolve })
    const result = runOnboardingTenant('tenant-a', async () => withOnboardingSlowStepWarning(15_000, async () => {
      await delayed
      lateAuthority = storage.getStore()?.active
      return 'seeded'
    }, onSlow))
    await jest.advanceTimersByTimeAsync(60_000)
    expect(onSlow).toHaveBeenCalledTimes(1)
    expect(containers).toHaveLength(1)
    expect((containers[0] as { dispose: jest.Mock }).dispose).not.toHaveBeenCalled()
    resume()
    await expect(result).resolves.toBe('seeded')
    expect(lateAuthority).toBe(true)
    expect((containers[0] as { dispose: jest.Mock }).dispose).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})

it('does not warn when a seed hook finishes before the threshold', async () => {
  const onSlow = jest.fn()
  await expect(withOnboardingSlowStepWarning(15_000, async () => 'fast', onSlow)).resolves.toBe('fast')
  expect(onSlow).not.toHaveBeenCalled()
})

test.each(['success', 'failure'])('awaits disposal before ending the %s invocation', async (outcome) => {
  const operation = runOnboardingTenant('tenant-a', async () => {
    if (outcome === 'failure') throw new Error('hook failed')
    return 'done'
  })
  if (outcome === 'failure') await expect(operation).rejects.toThrow('hook failed')
  else await expect(operation).resolves.toBe('done')
  expect(containers).toHaveLength(1)
  expect((containers[0] as { dispose: jest.Mock }).dispose).toHaveBeenCalledTimes(1)
})
