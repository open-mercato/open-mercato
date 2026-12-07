import { GenericContainer, type InspectResult, type StartedTestContainer } from 'testcontainers'

export class LoopbackPostgresContainer extends GenericContainer {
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
