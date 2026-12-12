import { GenericContainer, getContainerRuntimeClient, type InspectResult, type StartedTestContainer } from 'testcontainers'
import { LoopbackPostgresContainer } from '../loopback-postgres-container'

jest.mock('testcontainers', () => ({
  ...jest.requireActual('testcontainers'),
  getContainerRuntimeClient: jest.fn(),
}))

class InspectablePostgresContainer extends LoopbackPostgresContainer {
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
    const container = { stop: jest.fn() } as unknown as StartedTestContainer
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
    const container = { stop: jest.fn() } as unknown as StartedTestContainer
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
})
