import { describe, expect, it, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { InitSetupContext } from '@open-mercato/shared/modules/setup'
import { CHECKOUT_EXPIRY_QUEUE } from '../workers/transaction-expiry.worker'
import { CHECKOUT_EXPIRE_SESSIONS_QUEUE } from '../workers/expire-checkout-sessions.worker'

const ensureCheckoutFieldsetsAndDefinitions = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../seed/customFields', () => ({
  ensureCheckoutFieldsetsAndDefinitions: (...args: unknown[]) => ensureCheckoutFieldsetsAndDefinitions(...args),
}))

type ScheduleRegistration = {
  id: string
  organizationId: string
  tenantId: string
  scopeType: string
  targetQueue: string
  scheduleValue?: string
  targetPayload?: Record<string, unknown>
  sourceModule?: string
}

function createSetupContext(options: {
  tenantId?: string
  organizationId?: string
  hasScheduler?: boolean
  register?: (registration: ScheduleRegistration) => Promise<void>
}) {
  const register = jest.fn(options.register ?? (async () => undefined))
  const resolve = jest.fn((name: string) => {
    if (name === 'schedulerService') return { register }
    throw new Error(`[internal] Missing dependency: ${name}`)
  })
  const container = {
    hasRegistration: jest.fn(() => options.hasScheduler ?? true),
    resolve,
  }
  const context: InitSetupContext = {
    tenantId: options.tenantId ?? 'tenant-1',
    organizationId: options.organizationId ?? 'organization-1',
    em: {} as EntityManager,
    container: container as unknown as AwilixContainer,
  }
  return { context, register, resolve }
}

async function seedDefaults(context: InitSetupContext): Promise<void> {
  const { setup } = await import('../setup')
  if (!setup.seedDefaults) throw new Error('[internal] Checkout seedDefaults hook is missing')
  await setup.seedDefaults(context)
}

async function onOrganizationCreated(context: InitSetupContext): Promise<void> {
  const { setup } = await import('../setup')
  if (!setup.onOrganizationCreated) throw new Error('[internal] Checkout onOrganizationCreated hook is missing')
  await setup.onOrganizationCreated(context)
}

describe('checkout setup schedules', () => {
  it('registers one organization-scoped transaction-expiry schedule', async () => {
    const { context, register } = createSetupContext({})

    await seedDefaults(context)

    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'organization-1',
      tenantId: 'tenant-1',
      scopeType: 'organization',
      targetQueue: CHECKOUT_EXPIRY_QUEUE,
    }))
  })

  it('registers the schedule for a later organization without replaying tenant defaults', async () => {
    const { context, register } = createSetupContext({ organizationId: 'organization-2' })
    ensureCheckoutFieldsetsAndDefinitions.mockClear()

    await onOrganizationCreated(context)

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'organization-2' }))
    expect(ensureCheckoutFieldsetsAndDefinitions).not.toHaveBeenCalled()
  })

  it('uses stable IDs that remain distinct across organizations in one tenant', async () => {
    const first = createSetupContext({ organizationId: 'organization-1' })
    const second = createSetupContext({ organizationId: 'organization-2' })
    const repeated = createSetupContext({ organizationId: 'organization-1' })

    await seedDefaults(first.context)
    await seedDefaults(second.context)
    await seedDefaults(repeated.context)

    const firstId = first.register.mock.calls[0][0].id
    const secondId = second.register.mock.calls[0][0].id
    const repeatedId = repeated.register.mock.calls[0][0].id
    expect(firstId).not.toBe(secondId)
    expect(repeatedId).toBe(firstId)
  })

  it('skips schedule registration when the optional scheduler module is absent', async () => {
    const { context, register, resolve } = createSetupContext({ hasScheduler: false })

    await seedDefaults(context)

    expect(register).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('propagates scheduler registration failures', async () => {
    const { context } = createSetupContext({
      register: async () => {
        throw new Error('[internal] scheduler unavailable')
      },
    })

    await expect(seedDefaults(context)).rejects.toThrow('[internal] scheduler unavailable')
  })

  it.each([
    ['seedDefaults', seedDefaults],
    ['onOrganizationCreated', onOrganizationCreated],
  ])('registers both schedules on %s: transaction expiry and the 5-minute session expiry', async (_hook, runHook) => {
    const { context, register } = createSetupContext({ organizationId: 'organization-3' })

    await runHook(context)

    expect(register.mock.calls.map(([registration]) => registration.targetQueue)).toEqual([
      CHECKOUT_EXPIRY_QUEUE,
      CHECKOUT_EXPIRE_SESSIONS_QUEUE,
    ])
    expect(register.mock.calls[1][0]).toEqual(expect.objectContaining({
      scopeType: 'organization',
      tenantId: 'tenant-1',
      organizationId: 'organization-3',
      scheduleValue: '5m',
      targetPayload: { tenantId: 'tenant-1', organizationId: 'organization-3' },
      sourceModule: 'checkout',
    }))
  })

  it('gives the session expiry schedule its own stable id per organization', async () => {
    const first = createSetupContext({ organizationId: 'organization-1' })
    const repeated = createSetupContext({ organizationId: 'organization-1' })
    const other = createSetupContext({ organizationId: 'organization-2' })

    await seedDefaults(first.context)
    await seedDefaults(repeated.context)
    await seedDefaults(other.context)

    const [transactionId, sessionId] = first.register.mock.calls.map(([registration]) => registration.id)
    expect(sessionId).not.toBe(transactionId)
    expect(repeated.register.mock.calls[1][0].id).toBe(sessionId)
    expect(other.register.mock.calls[1][0].id).not.toBe(sessionId)
  })
})
