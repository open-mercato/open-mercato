/**
 * @jest-environment node
 */

import fs from 'node:fs'
import path from 'node:path'

const mockAssertJwtSecretPolicy = jest.fn()
const mockAssertEncryptionKeyPolicy = jest.fn()
const mockAssertTenantEncryptionKeyConfigured = jest.fn()
const mockInitializeQueueProviders = jest.fn(async () => undefined)
const mockInitializeSchedulerTriggerProviders = jest.fn(async () => undefined)
const mockSetRateLimitProviderRegistrations = jest.fn()
const mockPrepareRateLimitProviderSelection = jest.fn(async () => undefined)
const mockInitializeEventTransports = jest.fn(async () => undefined)
const mockStartVaultCapabilityCheck = jest.fn()
const mockEmitEnterpriseGdprStartupNoticeOnce = jest.fn()
let currentHooks: Array<() => void | Promise<void>> = []

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  assertJwtSecretPolicy: () => mockAssertJwtSecretPolicy(),
}))

jest.mock('@open-mercato/shared/lib/encryption/keyPolicy', () => ({
  assertEncryptionKeyPolicy: () => mockAssertEncryptionKeyPolicy(),
}))

jest.mock('@open-mercato/shared/lib/encryption/keyRequirement', () => ({
  assertTenantEncryptionKeyConfigured: () => mockAssertTenantEncryptionKeyConfigured(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  isTelemetryBackendEnabled: () => false,
}))

jest.mock('@open-mercato/queue/driver-runtime', () => ({
  initializeQueueProviders: () => mockInitializeQueueProviders(),
}))

jest.mock('@open-mercato/scheduler/trigger-provider', () => ({
  initializeSchedulerTriggerProviders: () => mockInitializeSchedulerTriggerProviders(),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/provider', () => ({
  setRateLimitProviderRegistrations: () => mockSetRateLimitProviderRegistrations(),
  prepareRateLimitProviderSelection: () => mockPrepareRateLimitProviderSelection(),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/admission', () => ({
  readSelectedRateLimitAdmissionProviderId: () => undefined,
}))

jest.mock('@open-mercato/events/transport', () => ({
  initializeEventTransports: () => mockInitializeEventTransports(),
}))

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  startVaultCapabilityCheck: () => mockStartVaultCapabilityCheck(),
  VAULT_CAPABILITY_CHECK_START_DELAY_MS: 0,
}))

jest.mock('@open-mercato/shared/lib/enterprise/gdpr-warning-server', () => ({
  emitEnterpriseGdprStartupNoticeOnce: () => mockEmitEnterpriseGdprStartupNoticeOnce(),
}))

jest.mock('@/.mercato/generated/queue-providers.generated', () => ({
  queueProviders: [],
  queueRouteQualifications: [],
}))

jest.mock('@/.mercato/generated/scheduler-providers.generated', () => ({
  schedulerProviders: [],
}))

jest.mock('@/.mercato/generated/rate-limit-providers.generated', () => ({
  rateLimitProviders: [],
}))

jest.mock('@/.mercato/generated/event-transport-providers.generated', () => ({
  eventTransportProviders: [],
}))

jest.mock('@/.mercato/generated/vector-providers.generated', () => ({
  vectorProviders: [],
}))

jest.mock('@/.mercato/generated/fulltext-providers.generated', () => ({
  fulltextProviders: [],
}))

jest.mock('@/.mercato/generated/instrumentation-hooks.generated', () => ({
  get moduleInstrumentationHooks() {
    return currentHooks
  },
}))

describe('instrumentation module hooks', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.resetModules()
    currentHooks = []
    process.env.NEXT_RUNTIME = 'nodejs'
    process.env.NEXT_PHASE = 'phase-production-server'
    process.env.OM_PROCESS_CONTAINER_ROOT = 'off'
    delete process.env.OM_REQUEST_CONTAINER_MEMO
    delete process.env.VECTOR_STORE_PROVIDER
    delete process.env.FULLTEXT_DRIVER
    delete process.env.MEILISEARCH_HOST
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('executes generated moduleInstrumentationHooks in order during Node.js server boot', async () => {
    const order: string[] = []
    currentHooks = [
      async () => {
        await Promise.resolve()
        order.push('first-async')
      },
      () => {
        order.push('second-sync')
      },
    ]

    const { register } = await import('../instrumentation')
    await register()

    expect(order).toEqual(['first-async', 'second-sync'])
  })

  it.each([
    ['edge', 'phase-production-server'],
    ['nodejs', 'phase-production-build'],
  ])('skips moduleInstrumentationHooks for runtime=%s phase=%s', async (runtime, phase) => {
    const hook = jest.fn()
    currentHooks = [hook]
    process.env.NEXT_RUNTIME = runtime
    process.env.NEXT_PHASE = phase

    const { register } = await import('../instrumentation')
    await register()

    expect(hook).not.toHaveBeenCalled()
  })

  it('keeps the standalone template byte-identical and free of bundler-ignored Enterprise dynamic imports', () => {
    const appSource = fs.readFileSync(path.resolve(__dirname, '../instrumentation.ts'), 'utf8')
    const templateSource = fs.readFileSync(
      path.resolve(__dirname, '../../../../packages/create-app/template/src/instrumentation.ts'),
      'utf8',
    )

    expect(templateSource).toBe(appSource)
    expect(appSource).toContain("await import('@/.mercato/generated/instrumentation-hooks.generated')")
    expect(appSource).not.toContain('webpackIgnore')
    expect(appSource).not.toContain('turbopackIgnore')
    expect(appSource).not.toContain("enabledModuleIds.includes('maintenance')")
  })
})
