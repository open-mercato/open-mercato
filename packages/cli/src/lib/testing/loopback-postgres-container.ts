import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { GenericContainer, getContainerRuntimeClient, type InspectResult, type StartedTestContainer } from 'testcontainers'
import { createNativeLifecycle, NativeLifecycleError, type NativeLifecycle, type NativeLifecycleFailure } from './native-lifecycle'

const PORT_BINDING_TIMEOUT_PATTERN = /waiting for container ports to be bound to the host/i
const PORT_BINDING_MAX_ATTEMPTS = 3

export function isTestcontainersPortBindingTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return PORT_BINDING_TIMEOUT_PATTERN.test(message)
}

export type LoopbackPostgresOptions = {
  maxStartAttempts?: 1 | 3
  lifecycle?: NativeLifecycle
}

export class LoopbackPostgresContainer extends GenericContainer {
  private readonly maxStartAttempts: 1 | 3
  private readonly lifecycle: NativeLifecycle
  private readonly observedContainerIds = new Set<string>()
  private readonly cleanupResults = new Map<string, Promise<readonly NativeLifecycleFailure[]>>()
  private runtimeClient: Awaited<ReturnType<typeof getContainerRuntimeClient>> | null = null

  constructor(image: string, options: LoopbackPostgresOptions = {}) {
    super(image)
    this.maxStartAttempts = options.maxStartAttempts ?? PORT_BINDING_MAX_ATTEMPTS
    if (![1, 3].includes(this.maxStartAttempts)) {
      throw new Error('[internal] Native database start attempts must be 1 or 3.')
    }
    this.lifecycle = options.lifecycle ?? createNativeLifecycle()
  }

  getLifecycleSnapshot() {
    return this.lifecycle.snapshot()
  }

  protected override async containerCreated(containerId: string): Promise<void> {
    this.observedContainerIds.add(containerId)
    await this.lifecycle.observe('database-container-created', containerId)
  }

  async cleanupObservedContainers(): Promise<void> {
    const client = this.runtimeClient
    if (!client) return
    const failures: NativeLifecycleFailure[] = []
    for (const containerId of this.observedContainerIds) {
      let result = this.cleanupResults.get(containerId)
      if (!result) {
        const tolerateAbsent = async (operation: () => Promise<unknown>) => {
          try {
            await operation()
          } catch (error) {
            if (typeof error !== 'object' || error === null || !('statusCode' in error) || error.statusCode !== 404) throw error
            getTelemetryRuntime()?.reportError(error, { module: 'cli', code: 'cli.native_container_absent' })
            await this.lifecycle.observe('database-container-absent-response', containerId)
          }
        }
        result = this.lifecycle.cleanup([
          { phase: `database-container-stop:${containerId}`, run: () => tolerateAbsent(() => client.container.stop(client.container.getById(containerId))) },
          { phase: `database-container-remove:${containerId}`, run: () => tolerateAbsent(() => client.container.remove(client.container.getById(containerId), { removeVolumes: true })) },
        ])
        this.cleanupResults.set(containerId, result)
      }
      failures.push(...await result)
    }
    if (failures.length) throw new NativeLifecycleError(undefined, failures)
  }

  override async start(): Promise<StartedTestContainer> {
    const client = await getContainerRuntimeClient()
    if (!['localhost', '127.0.0.1', '::1'].includes(client.info.containerRuntime.host)) {
      throw new Error('[internal] Native ephemeral PostgreSQL requires a local Docker daemon because its database port is bound to loopback. Use a local Docker context or the containerized test runner.')
    }
    this.runtimeClient = client
    let lastError: unknown
    for (let attempt = 1; attempt <= this.maxStartAttempts; attempt += 1) {
      try {
        return await this.lifecycle.run('database-driver-start', async () => {
          const container = await super.start()
          const containerId = container.getId()
          if (!this.observedContainerIds.has(containerId)) await this.containerCreated(containerId)
          return container
        })
      } catch (error) {
        lastError = error
        try {
          await this.cleanupObservedContainers()
        } catch (cleanupError) {
          throw new NativeLifecycleError(error, [
            { phase: 'database-driver-start', error },
            { phase: 'database-failed-start-cleanup', error: cleanupError },
          ])
        }
        if (!isTestcontainersPortBindingTimeoutError(error) || attempt >= this.maxStartAttempts) {
          throw error
        }
        console.warn(
          `[ephemeral] Testcontainers host port binding timed out (attempt ${attempt}/${this.maxStartAttempts}); retrying container start...`,
        )
      }
    }
    throw lastError
  }

  protected override async beforeContainerCreated(): Promise<void> {
    this.hostConfig.PortBindings = {
      '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }],
    }
  }

  protected override async containerStarted(
    container: StartedTestContainer,
    inspectResult: InspectResult,
  ): Promise<void> {
    const bindings = inspectResult.ports['5432/tcp']
    if (!bindings?.length || bindings.some((binding) => binding.hostIp !== '127.0.0.1')) {
      const error = new Error('[internal] Ephemeral PostgreSQL must be published only on IPv4 loopback.')
      try {
        await container.stop()
      } catch (cleanupError) {
        throw new NativeLifecycleError(error, [{ phase: 'database-bindings', error }, { phase: 'database-binding-cleanup', error: cleanupError }])
      }
      throw error
    }
  }
}
