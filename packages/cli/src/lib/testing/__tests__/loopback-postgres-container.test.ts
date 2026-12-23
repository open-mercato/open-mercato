import { GenericContainer, getContainerRuntimeClient, type InspectResult, type StartedTestContainer } from 'testcontainers'
import { LoopbackPostgresContainer } from '../loopback-postgres-container'
import { createNativeLifecycle, NativeLifecycleError } from '../native-lifecycle'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: jest.fn(() => undefined) }))

jest.mock('testcontainers', () => ({
  GenericContainer: class {
    hostConfig: { PortBindings?: Record<string, { HostIp: string; HostPort: string }[]> } = {}
    constructor(_image: string) {}
    withExposedPorts() { return this }
    async start(): Promise<never> { throw new Error('Unmocked driver start is forbidden in resource-free tests') }
  },
  getContainerRuntimeClient: jest.fn(),
}))

class InspectablePostgresContainer extends LoopbackPostgresContainer {
  recordCreated(id: string) { return this.containerCreated(id) }

  async preparePortBindings() {
    await this.beforeContainerCreated()
    return this.hostConfig.PortBindings
  }

  verifyBindings(container: StartedTestContainer, ports: InspectResult['ports']) {
    return this.containerStarted(container, {
      name: 'postgres-fixture',
      hostname: 'postgres-fixture',
      ports,
      healthCheckStatus: 'none',
      networkSettings: {},
      state: { status: 'running', running: true, startedAt: new Date(), finishedAt: undefined },
      labels: {},
    })
  }
}

describe('native ephemeral PostgreSQL loopback publication', () => {
  const createContainer = () => new InspectablePostgresContainer('pgvector/pgvector:pg16').withExposedPorts(5432)

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each(['localhost', '127.0.0.1', '::1'])('starts against a local Docker runtime host: %s', async (host) => {
    const container = { getId: () => 'started-driver-id', stop: jest.fn() } as unknown as StartedTestContainer
    jest.mocked(getContainerRuntimeClient).mockResolvedValue({
      info: { containerRuntime: { host } },
    } as Awaited<ReturnType<typeof getContainerRuntimeClient>>)
    const start = jest.spyOn(GenericContainer.prototype, 'start').mockResolvedValue(container)

    await expect(createContainer().start()).resolves.toBe(container)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it.each(['192.0.2.1', 'docker.example.test', '2001:db8::1', 'host.docker.internal'])(
    'rejects remote Docker before pulling or creating a database: %s',
    async (host) => {
      jest.mocked(getContainerRuntimeClient).mockResolvedValue({
        info: { containerRuntime: { host } },
      } as Awaited<ReturnType<typeof getContainerRuntimeClient>>)
      const start = jest.spyOn(GenericContainer.prototype, 'start')

      await expect(createContainer().start()).rejects.toThrow('requires a local Docker daemon')
      expect(start).not.toHaveBeenCalled()
    },
  )

  it('pins the host address while leaving the host port allocated by Docker', async () => {
    await expect(createContainer().preparePortBindings()).resolves.toEqual({
      '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }],
    })
  })

  it('accepts the inspected loopback binding without stopping the database', async () => {
    const stop = jest.fn()
    const container = { stop } as unknown as StartedTestContainer
    await expect(createContainer().verifyBindings(container, {
      '5432/tcp': [{ hostIp: '127.0.0.1', hostPort: 49152 }],
    })).resolves.toBeUndefined()
    expect(stop).not.toHaveBeenCalled()
  })

  it.each(['', '0.0.0.0', '::', '192.0.2.1', '2001:db8::1', '::1'])(
    'stops and refuses an unexpected Docker host binding: %s',
    async (hostIp) => {
      const stop = jest.fn().mockResolvedValue(undefined)
      const container = { stop } as unknown as StartedTestContainer
      await expect(createContainer().verifyBindings(container, {
        '5432/tcp': [{ hostIp: '127.0.0.1', hostPort: 49152 }, { hostIp, hostPort: 49152 }],
      })).rejects.toThrow('must be published only on IPv4 loopback')
      expect(stop).toHaveBeenCalledTimes(1)
    },
  )

  it.each<InspectResult['ports']>([{}, { '5432/tcp': [] }])('stops and refuses missing Docker bindings: %j', async (ports) => {
    const stop = jest.fn().mockResolvedValue(undefined)
    const container = { stop } as unknown as StartedTestContainer
    await expect(createContainer().verifyBindings(container, ports)).rejects.toThrow('must be published only on IPv4 loopback')
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('retries up to 3 times on Testcontainers host port binding timeout', async () => {
    const container = { getId: () => 'started-driver-id', stop: jest.fn() } as unknown as StartedTestContainer
    jest.mocked(getContainerRuntimeClient).mockResolvedValue({
      info: { containerRuntime: { host: 'localhost' } },
    } as Awaited<ReturnType<typeof getContainerRuntimeClient>>)
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    const start = jest
      .spyOn(GenericContainer.prototype, 'start')
      .mockRejectedValueOnce(new Error('Timed out waiting for container ports to be bound to the host'))
      .mockRejectedValueOnce(new Error('Timed out waiting for container ports to be bound to the host'))
      .mockResolvedValueOnce(container)

    await expect(createContainer().start()).resolves.toBe(container)
    expect(start).toHaveBeenCalledTimes(3)
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })

  it('does not retry unrelated container startup failures', async () => {
    jest.mocked(getContainerRuntimeClient).mockResolvedValue({
      info: { containerRuntime: { host: 'localhost' } },
    } as Awaited<ReturnType<typeof getContainerRuntimeClient>>)
    const start = jest
      .spyOn(GenericContainer.prototype, 'start')
      .mockRejectedValueOnce(new Error('No space left on device'))

    await expect(createContainer().start()).rejects.toThrow('No space left on device')
    expect(start).toHaveBeenCalledTimes(1)
  })

  const mockKnownRuntime = () => {
    const nativeContainer = { id: 'real-hook-id' }
    const client = {
      info: { containerRuntime: { host: 'localhost' } },
      container: {
        getById: jest.fn(() => nativeContainer),
        stop: jest.fn(async () => undefined),
        remove: jest.fn(async () => undefined),
      },
    }
    jest.mocked(getContainerRuntimeClient).mockResolvedValue(client as unknown as Awaited<ReturnType<typeof getContainerRuntimeClient>>)
    return client
  }

  it('uses exactly one underlying driver call for the optional policy', async () => {
    mockKnownRuntime()
    const error = new Error('Timed out waiting for container ports to be bound to the host')
    const start = jest.spyOn(GenericContainer.prototype, 'start').mockRejectedValue(error)
    const container = new InspectablePostgresContainer('fixture', { maxStartAttempts: 1 })
    await expect(container.start()).rejects.toBe(error)
    expect(start).toHaveBeenCalledTimes(1)
    expect(container.getLifecycleSnapshot().fullNativeCoverage).toBe(false)
  })

  it('cleans an observed early-failure ID even when stop fails, retaining both failures', async () => {
    const client = mockKnownRuntime()
    const primary = new Error('driver failed after created hook')
    const stopError = new Error('native stop failed')
    client.container.stop.mockRejectedValue(stopError)
    jest.spyOn(GenericContainer.prototype, 'start').mockImplementation(async function(this: GenericContainer) {
      await (this as InspectablePostgresContainer).recordCreated('real-hook-id')
      throw primary
    })
    const container = new InspectablePostgresContainer('fixture', { maxStartAttempts: 1 })
    const failure = await container.start().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(NativeLifecycleError)
    expect((failure as NativeLifecycleError).cause).toBe(primary)
    expect(client.container.stop).toHaveBeenCalledTimes(1)
    expect(client.container.remove).toHaveBeenCalledWith({ id: 'real-hook-id' }, { removeVolumes: true })
    const cleanupError = (failure as NativeLifecycleError).failures[1].error as NativeLifecycleError
    expect(cleanupError.failures.map((entry) => entry.error)).toEqual([stopError])
    await expect(container.cleanupObservedContainers()).rejects.toBeInstanceOf(NativeLifecycleError)
    expect(client.container.stop).toHaveBeenCalledTimes(1)
  })

  it('records a real created ID before an observer failure and still cleans it', async () => {
    const client = mockKnownRuntime()
    const observerError = new Error('created observer failed')
    const lifecycle = createNativeLifecycle({ onEvent: (event) => { if (event.phase === 'database-container-created') throw observerError } })
    jest.spyOn(GenericContainer.prototype, 'start').mockImplementation(async function(this: GenericContainer) {
      await (this as InspectablePostgresContainer).recordCreated('real-hook-id')
      throw new Error('must not reach consumer')
    })
    const container = new InspectablePostgresContainer('fixture', { maxStartAttempts: 1, lifecycle })
    await expect(container.start()).rejects.toBe(observerError)
    expect(lifecycle.snapshot().events).toContainEqual(expect.objectContaining({ phase: 'database-container-created', resourceId: 'real-hook-id' }))
    expect(client.container.stop).toHaveBeenCalledTimes(1)
    expect(client.container.remove).toHaveBeenCalledTimes(1)
  })

  it('does not invent an ID or native cleanup for pre-hook/lost-response failure', async () => {
    const client = mockKnownRuntime()
    const original = new Error('no create response or hook')
    jest.spyOn(GenericContainer.prototype, 'start').mockRejectedValue(original)
    const container = new InspectablePostgresContainer('fixture', { maxStartAttempts: 1 })
    await expect(container.start()).rejects.toBe(original)
    expect(client.container.getById).not.toHaveBeenCalled()
    expect(container.getLifecycleSnapshot().fullNativeCoverage).toBe(false)
  })

  it('tolerates real 404 absence responses without resetting or retrying cleanup', async () => {
    const client = mockKnownRuntime()
    client.container.stop.mockRejectedValue({ statusCode: 404 })
    client.container.remove.mockRejectedValue({ statusCode: 404 })
    const original = new Error('driver failure')
    jest.spyOn(GenericContainer.prototype, 'start').mockImplementation(async function(this: GenericContainer) {
      await (this as InspectablePostgresContainer).recordCreated('real-hook-id')
      throw original
    })
    const container = new InspectablePostgresContainer('fixture', { maxStartAttempts: 1 })
    await expect(container.start()).rejects.toBe(original)
    await container.cleanupObservedContainers()
    expect(client.container.stop).toHaveBeenCalledTimes(1)
    expect(client.container.remove).toHaveBeenCalledTimes(1)
  })

  it('retains the binding rejection when the handle stop also fails', async () => {
    const cleanupError = new Error('handle stop failed')
    const handle = { stop: jest.fn(async () => { throw cleanupError }) } as unknown as StartedTestContainer
    const failure = await createContainer().verifyBindings(handle, {}).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(NativeLifecycleError)
    expect((failure as NativeLifecycleError).cause).toEqual(new Error('[internal] Ephemeral PostgreSQL must be published only on IPv4 loopback.'))
    expect((failure as NativeLifecycleError).failures[1].error).toBe(cleanupError)
  })


  it('does not retry a timeout after known-resource cleanup failed', async () => {
    const client = mockKnownRuntime()
    client.container.stop.mockRejectedValue(new Error('owned stop failed'))
    const original = new Error('Timed out waiting for container ports to be bound to the host')
    const start = jest.spyOn(GenericContainer.prototype, 'start').mockImplementation(async function(this: GenericContainer) {
      await (this as InspectablePostgresContainer).recordCreated('real-hook-id')
      throw original
    })
    const failure = await new InspectablePostgresContainer('fixture').start().catch((error: unknown) => error)
    expect((failure as NativeLifecycleError).cause).toBe(original)
    expect(start).toHaveBeenCalledTimes(1)
    expect(client.container.remove).toHaveBeenCalledTimes(1)
  })

  it('retains the returned driver ID before exposing successful startup', async () => {
    mockKnownRuntime()
    const handle = { getId: () => 'returned-driver-id', stop: jest.fn() } as unknown as StartedTestContainer
    jest.spyOn(GenericContainer.prototype, 'start').mockResolvedValue(handle)
    const container = new InspectablePostgresContainer('fixture')
    await expect(container.start()).resolves.toBe(handle)
    expect(container.getLifecycleSnapshot().events).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'database-container-created', outcome: 'OBSERVED', resourceId: 'returned-driver-id' }),
      expect.objectContaining({ phase: 'database-driver-start', outcome: 'SUCCEEDED' }),
    ]))
  })

  it('rejects invalid attempt policy before any runtime call', () => {
    const calls = jest.mocked(getContainerRuntimeClient).mock.calls.length
    expect(() => new InspectablePostgresContainer('fixture', { maxStartAttempts: 2 as 1 })).toThrow('must be 1 or 3')
    expect(getContainerRuntimeClient).toHaveBeenCalledTimes(calls)
  })

})
