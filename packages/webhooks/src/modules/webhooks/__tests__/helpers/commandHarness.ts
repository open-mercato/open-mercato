import { CommandBus } from '@open-mercato/shared/lib/commands'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import '../../commands/webhooks'
import '../../events'

type LogEntry = Record<string, unknown>

/** Runs webhook commands on the real command bus and records what they log and emit. */
export function createCommandHarness(resolveService: (token: string) => unknown = () => undefined) {
  const log = jest.fn(async (_entry: LogEntry, _em?: unknown): Promise<unknown> => null)
  const emitEvent = jest.fn(async (_event: string, _payload: unknown, _options?: unknown) => undefined)
  const em = {
    fork: jest.fn((): unknown => em),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: '123e4567-e89b-42d3-a456-426614174000',
      ...data,
    })),
    persist: jest.fn(),
  }
  const services: Record<string, unknown> = {
    em,
    eventBus: { emitEvent },
    actionLogService: { log },
    commandBus: new CommandBus(),
  }
  const container = {
    hasRegistration: (token: string) => token in services || resolveService(token) !== undefined,
    resolve: (token: string, options?: { allowUnregistered?: boolean }): unknown => {
      const service = resolveService(token) ?? services[token]
      if (service !== undefined || options?.allowUnregistered) return service
      throw new Error(`[internal] ${token} is not registered`)
    },
    createScope: (): unknown => container,
    register: () => undefined,
  }
  services.dataEngine = new DefaultDataEngine(em as never, container as never)
  return { container, em, log, emitEvent }
}
