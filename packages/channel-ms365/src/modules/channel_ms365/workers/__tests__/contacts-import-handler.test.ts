const runContactsImportMock = jest.fn()

jest.mock('../../lib/contacts-import-runner', () => ({
  ...jest.requireActual('../../lib/contacts-import-runner'),
  runContactsImport: (...args: unknown[]) => runContactsImportMock(...args),
}))

import type { AwilixContainer } from 'awilix'
import handle, { metadata, onContactsImportJobAbandoned } from '../contacts-import'
import { createHarness, payload } from './contacts-import-fakes'

function createContext(services: Record<string, unknown>, container?: AwilixContainer) {
  return {
    jobId: 'job',
    attemptNumber: 1,
    queueName: 'channel-ms365-contacts-import',
    container,
    resolve: <T,>(name: string): T => {
      if (name in services) return services[name] as T
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

describe('contacts-import worker', () => {
  beforeEach(() => {
    runContactsImportMock.mockReset()
    runContactsImportMock.mockResolvedValue({ status: 'completed' })
  })

  it('declares the import queue, a stable id, the configured concurrency, one stalled recovery and the abandon hook', () => {
    expect(metadata).toEqual({
      queue: 'channel-ms365-contacts-import',
      id: 'channel_ms365:contacts-import',
      concurrency: 4,
      maxStalledCount: 1,
      onJobAbandoned: onContactsImportJobAbandoned,
    })
  })

  it('lets an error from the runner reach the queue, so the delivery is retried', async () => {
    const harness = createHarness()
    const failure = new Error('terminal write failed')
    runContactsImportMock.mockRejectedValueOnce(failure)

    await expect(handle(
      { id: 'job', payload: payload(), createdAt: new Date().toISOString() },
      createContext({ em: harness.em }, harness.container),
    )).rejects.toBe(failure)
  })

  it('resolves its collaborators softly from DI and delegates the delivery to the runner', async () => {
    const harness = createHarness()
    const matchService = harness.crm.service()
    const credentialsService = { resolve: jest.fn() }
    const services = {
      em: harness.em,
      progressService: harness.progress,
      commandBus: harness.bus,
      rbacService: harness.rbac,
      customerContactMatchService: matchService,
      integrationCredentialsService: credentialsService,
    }

    await handle({ id: 'job', payload: payload(), createdAt: new Date().toISOString() }, createContext(services, harness.container))

    expect(runContactsImportMock).toHaveBeenCalledWith(payload(), {
      em: harness.em,
      commandContainer: harness.container,
      progressService: harness.progress,
      commandBus: harness.bus,
      rbacService: harness.rbac,
      matchService,
      credentialsService,
    })
  })

  it('passes null for services that are not registered', async () => {
    const harness = createHarness()

    await handle(
      { id: 'job', payload: payload(), createdAt: new Date().toISOString() },
      createContext({ em: harness.em }, harness.container),
    )

    expect(runContactsImportMock).toHaveBeenCalledWith(payload(), expect.objectContaining({
      progressService: null,
      commandBus: null,
      rbacService: null,
      matchService: null,
      credentialsService: null,
    }))
  })
})
