import { asValue, createContainer } from 'awilix'
import { CommandBus, commandRegistry, registerCommand, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import handle, { metadata } from '../release-scheduled.worker'

const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'

function createCtx() {
  const commandBus = { execute: jest.fn(async () => ({ result: { released: [], reverted: [], returnedToDraft: [] } })) }
  const ctx = { resolve: jest.fn(() => commandBus) }
  return { commandBus, ctx: ctx as never }
}

describe('messages release-scheduled worker', () => {
  it('listens on the messages-scheduled-release queue', () => {
    expect(metadata.queue).toBe('messages-scheduled-release')
  })

  it('runs messages.messages.release_scheduled for the scheduled organization', async () => {
    const { commandBus, ctx } = createCtx()
    await handle({ id: 'job', payload: { scope: { tenantId, organizationId } } } as never, ctx)
    expect(commandBus.execute).toHaveBeenCalledWith('messages.messages.release_scheduled', expect.objectContaining({
      input: { tenantId, organizationId },
      ctx: expect.objectContaining({ auth: null, selectedOrganizationId: organizationId }),
    }))
  })

  it('forwards the registration-capable worker container through real CommandBus admission', async () => {
    const commandId = 'messages.messages.release_scheduled'
    const previous = commandRegistry.get(commandId)
    const bus = new CommandBus()
    const container = createContainer()
    const seen: CommandRuntimeContext[] = []
    container.register({
      commandBus: asValue(bus),
      em: asValue({ clear: jest.fn() }),
      dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }),
    })
    commandRegistry.unregister(commandId)
    registerCommand({
      id: commandId,
      async execute(_input: unknown, ctx: CommandRuntimeContext) {
        seen.push(ctx)
        return { released: [], reverted: [], returnedToDraft: [] }
      },
    })
    try {
      await handle(
        { id: 'job', createdAt: '2026-12-23T00:00:00.000Z', payload: { scope: { tenantId, organizationId } } },
        {
          jobId: 'job',
          attemptNumber: 1,
          queueName: metadata.queue,
          resolve: container.resolve.bind(container),
          container,
        },
      )
      expect(seen).toHaveLength(1)
      expect(seen[0].container).toBe(container)
      expect(seen[0].container.hasRegistration('commandBus')).toBe(true)
    } finally {
      commandRegistry.unregister(commandId)
      if (previous) registerCommand(previous)
      await container.dispose()
    }
  })

  it('skips a payload without a tenant', async () => {
    const { commandBus, ctx } = createCtx()
    await handle({ id: 'job', payload: {} } as never, ctx)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})
