/** @jest-environment node */

import type { QueuedJob } from '@open-mercato/queue'
import { getAllIntegrations } from '@open-mercato/shared/modules/integrations/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CredentialsEncryptionUnavailableError } from '../../lib/credentials-service'
import handle from '../health-probe'

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/integrations/types'),
  getAllIntegrations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

jest.mock('../../lib/health-service', () => ({
  ...jest.requireActual('../../lib/health-service'),
  getEffectiveHealthCheckConfig: jest.fn(() => ({ service: 'mockHealth' })),
}))

type HandlerContext = Parameters<typeof handle>[1]

const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }
const integrationIds = ['int_1', 'int_2', 'int_3', 'int_4', 'int_5', 'int_6', 'int_7']

function buildContext(runHealthCheck: jest.Mock): HandlerContext {
  const services: Record<string, unknown> = {
    integrationStateService: { isEnabled: jest.fn(async () => true) },
    integrationHealthService: { runHealthCheck },
  }
  return {
    resolve: (name: string) => {
      if (name in services) return services[name]
      throw new Error(`unexpected resolve(${name})`)
    },
  } as unknown as HandlerContext
}

function buildJob(): QueuedJob<{ scope: typeof scope }> {
  return { payload: { scope } } as unknown as QueuedJob<{ scope: typeof scope }>
}

describe('integrations health-probe worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getAllIntegrations as jest.Mock).mockReturnValue(integrationIds.map((id) => ({ id, title: id })))
  })

  it('keeps probing the other integrations when one has credentials no key opens', async () => {
    const runHealthCheck = jest.fn(async (integrationId: string) => {
      if (integrationId === 'int_2') throw new CredentialsEncryptionUnavailableError('tenant-1', 'no-dek')
      return { status: 'healthy', latencyMs: 1, checkedAt: new Date().toISOString() }
    })

    await expect(handle(buildJob(), buildContext(runHealthCheck))).resolves.toBeUndefined()

    expect(runHealthCheck.mock.calls.map(([integrationId]) => integrationId)).toEqual(integrationIds)
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.any(CredentialsEncryptionUnavailableError),
      expect.objectContaining({ code: 'integrations.health_probe_credentials_unavailable' }),
    )
  })

  it('still fails the job on an unexpected probe error', async () => {
    const runHealthCheck = jest.fn(async () => { throw new Error('boom') })

    await expect(handle(buildJob(), buildContext(runHealthCheck))).rejects.toThrow('boom')
  })
})
