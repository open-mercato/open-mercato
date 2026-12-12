import { GenericContainer, getContainerRuntimeClient, type InspectResult, type StartedTestContainer } from 'testcontainers'

const PORT_BINDING_TIMEOUT_PATTERN = /waiting for container ports to be bound to the host/i
const PORT_BINDING_MAX_ATTEMPTS = 3

export function isTestcontainersPortBindingTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return PORT_BINDING_TIMEOUT_PATTERN.test(message)
}

export class LoopbackPostgresContainer extends GenericContainer {
  override async start(): Promise<StartedTestContainer> {
    const client = await getContainerRuntimeClient()
    if (!['localhost', '127.0.0.1', '::1'].includes(client.info.containerRuntime.host)) {
      throw new Error('[internal] Native ephemeral PostgreSQL requires a local Docker daemon because its database port is bound to loopback. Use a local Docker context or the containerized test runner.')
    }
    let lastError: unknown
    for (let attempt = 1; attempt <= PORT_BINDING_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await super.start()
      } catch (error) {
        lastError = error
        if (!isTestcontainersPortBindingTimeoutError(error) || attempt >= PORT_BINDING_MAX_ATTEMPTS) {
          throw error
        }
        console.warn(
          `[ephemeral] Testcontainers host port binding timed out (attempt ${attempt}/${PORT_BINDING_MAX_ATTEMPTS}); retrying container start...`,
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
      await container.stop()
      throw new Error('[internal] Ephemeral PostgreSQL must be published only on IPv4 loopback.')
    }
  }
}
