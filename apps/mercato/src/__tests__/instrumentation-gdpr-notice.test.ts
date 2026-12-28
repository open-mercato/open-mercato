/**
 * @jest-environment node
 */

const mockAssertJwtSecretPolicy = jest.fn()
const mockInitializeQueueProviders = jest.fn(async () => undefined)
const mockInitializeSchedulerTriggerProviders = jest.fn(async () => undefined)
const mockSetRateLimitProviderRegistrations = jest.fn()
const mockPrepareRateLimitProviderSelection = jest.fn(async () => undefined)
const mockInitializeEventTransports = jest.fn(async () => undefined)
const mockStartVaultCapabilityCheck = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  assertJwtSecretPolicy: () => mockAssertJwtSecretPolicy(),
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

jest.mock('@open-mercato/events/transport', () => ({
  initializeEventTransports: () => mockInitializeEventTransports(),
}))

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  startVaultCapabilityCheck: () => mockStartVaultCapabilityCheck(),
  VAULT_CAPABILITY_CHECK_START_DELAY_MS: 0,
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

jest.mock('@/.mercato/generated/rate-limit-admission-providers.generated', () => ({
  rateLimitAdmissionProviders: [],
}))

jest.mock('@open-mercato/shared/lib/ratelimit/admission', () => ({
  readSelectedRateLimitAdmissionProviderId: () => undefined,
}))

jest.mock('@/.mercato/generated/instrumentation-hooks.generated', () => ({
  moduleInstrumentationHooks: [],
}))

import {
  ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
  ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { resetEnterpriseGdprStartupNoticeForTests } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'

describe('instrumentation startup Enterprise GDPR notice', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.resetModules()
    resetEnterpriseGdprStartupNoticeForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
    delete process.env[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]
    delete process.env.OM_DISABLE_GDPR_WARNING
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    process.env.OM_PROCESS_CONTAINER_ROOT = 'off'
    delete process.env.OM_REQUEST_CONTAINER_MEMO
    delete process.env.VECTOR_STORE_PROVIDER
    delete process.env.FULLTEXT_DRIVER
    delete process.env.MEILISEARCH_HOST
    process.env.NEXT_RUNTIME = 'nodejs'
    delete process.env.NEXT_PHASE
  })

  afterEach(() => {
    resetEnterpriseGdprStartupNoticeForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
  })

  it('emits once per process during Node.js server startup when Enterprise is disabled', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { register } = await import('../instrumentation')
      await register()
      await register()

      const matchingWrites = stderrSpy.mock.calls.filter(([chunk]) =>
        String(chunk).trim() === ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
      )
      expect(matchingWrites).toHaveLength(1)
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('skips during phase-production-build', async () => {
    process.env.NEXT_PHASE = 'phase-production-build'
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { register } = await import('../instrumentation')
      await register()

      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('skips when already emitted by mercato CLI parent process', async () => {
    process.env[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV] = '1'
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { register } = await import('../instrumentation')
      await register()

      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('skips when OM_DISABLE_GDPR_WARNING=true', async () => {
    process.env.OM_DISABLE_GDPR_WARNING = 'true'
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { register } = await import('../instrumentation')
      await register()

      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('skips when Enterprise is enabled and installed', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { register } = await import('../instrumentation')
      await register()

      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
    }
  })
})
