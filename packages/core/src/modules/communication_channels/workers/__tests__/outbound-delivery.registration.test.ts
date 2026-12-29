import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { createPerJobWorkerHandler } from '@open-mercato/cli/lib/worker-job-handler'
import { createQueue, type JobContext, type QueuedJob } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  CommandBus,
  clearMemoryCommandOperationStore,
  commandRegistry,
  registerCommand,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { SafeCommandPreconditionError } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import type { RecoveryScope } from '@open-mercato/shared/lib/commands/safe-recovery-ledger'
import type { ModuleWorker } from '@open-mercato/shared/modules/registry'
import { drainQueueFromAppRoot } from '@open-mercato/core/helpers/integration/queue-runner'
import { COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID } from '../../commands/deliver-outbound-message'
import handle, { metadata, OUTBOUND_DELIVERY_MAX_ATTEMPTS } from '../outbound-delivery'

jest.mock('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook', () => ({ installNextSubpathResolveHook: jest.fn() }))
jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  bootstrapFromAppRoot: async () => ({ modules: [{ workers: mockWorkers }] }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/queue', () => ({ createQueue: jest.fn() }))
jest.mock('../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { outbound: 'communication-channels-outbound' },
  getCommunicationChannelsQueue: () => ({ enqueue: mockEnqueue }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return { createLogger: () => ({ ...logger, child: () => logger }) }
})

const mockEnqueue = jest.fn(async () => 'retry-job')
let mockWorkers: ModuleWorker[] = []
const ownedContainers: AwilixContainer[] = []
const tenantId = 'c1383552-65a0-4b13-92b4-9ac8ef3b2967'
const organizationId = '63e02f37-865e-4750-9c55-33896dd1c5e1'
const messageId = 'b92fb7b6-c019-4c0c-8963-5b258cf662af'
type WorkerPayload = Parameters<typeof handle>[0]['payload']
type WorkerContext = Parameters<typeof handle>[1]
type LedgerCase = 'absent' | 'unprotected' | 'protected' | 'unavailable' | 'registered-undefined'

function makeJob(organization: string | null = organizationId): QueuedJob<WorkerPayload> {
  return { id: 'outbound-composition', createdAt: '2026-12-19T00:00:00.000Z', payload: { messageId, scope: { tenantId, organizationId: organization }, attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS } }
}

function jobContext(job: QueuedJob<WorkerPayload>): JobContext {
  return { jobId: job.id, attemptNumber: OUTBOUND_DELIVERY_MAX_ATTEMPTS, queueName: metadata.queue }
}

function scenario(kind: LedgerCase = 'absent', effect: () => Promise<void> = async () => undefined) {
  const container = createContainer()
  ownedContainers.push(container)
  const bus = new CommandBus()
  const em = { clear: jest.fn() }
  const dispose = jest.spyOn(container, 'dispose')
  const provider = jest.fn(effect)
  const seen: CommandRuntimeContext[] = []
  const admission = jest.fn(async (_scope: RecoveryScope | null, _commandId: string, _mode: string) => {
    if (kind === 'protected') throw new SafeCommandPreconditionError('migration_required')
    if (kind === 'unavailable') throw new Error('[internal] Ledger unavailable')
  })
  container.register({ commandBus: asValue(bus), em: asValue(em) })
  if (kind !== 'absent') container.register({ commandOperationLedger: asValue(kind === 'registered-undefined' ? undefined : { protocol: 'command-recovery/v1', assertLegacyWriteAllowed: admission }) })
  registerCommand({
    id: COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
    async execute(_input: unknown, ctx: CommandRuntimeContext) {
      seen.push(ctx)
      expect(ctx.container).toBe(container)
      expect(ctx.container.resolve('em')).toBe(em)
      expect(dispose).not.toHaveBeenCalled()
      await provider()
      return { status: 'delivered' as const, messageId, channelLinkId: 'link', externalMessageId: 'external', providerKey: 'fixture' }
    },
  })
  const context = (job: QueuedJob<WorkerPayload>): WorkerContext => ({ ...jobContext(job), container, resolve: container.resolve.bind(container) })
  return { container, bus, em, dispose, provider, admission, seen, context }
}

function stockWorker(): ModuleWorker {
  return { ...metadata, concurrency: metadata.concurrency ?? 1, id: metadata.id!, moduleId: 'communication_channels', handler: (job, ctx) => handle(job as QueuedJob<WorkerPayload>, ctx as WorkerContext) }
}

beforeEach(() => {
  commandRegistry.clear()
  clearMemoryCommandOperationStore()
  jest.clearAllMocks()
  mockWorkers = [stockWorker()]
})

afterEach(async () => {
  for (const container of ownedContainers.splice(0)) await container.dispose()
  commandRegistry.clear()
  clearMemoryCommandOperationStore()
})

it('preserves the original plain-proxy counterexample at actual CommandBus admission', async () => {
  const fixture = scenario()
  const job = makeJob()
  const proxy = { resolve: fixture.container.resolve.bind(fixture.container) }
  const ctx: CommandRuntimeContext = { container: proxy as unknown as AwilixContainer, auth: null, organizationScope: null, tenantId, selectedOrganizationId: organizationId, organizationIds: [organizationId] }
  await expect(fixture.bus.execute(COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID, { input: job.payload, ctx })).rejects.toThrow(TypeError)
  expect(fixture.provider).not.toHaveBeenCalled()
  expect(fixture.seen).toHaveLength(0)
})

it.each([organizationId, null])('preserves the CLI producer container and exact organization %s until awaited work completes', async (organization) => {
  let release: () => void = () => undefined
  let entered: () => void = () => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  const fixture = scenario('absent', async () => { entered(); await held })
  const job = makeJob(organization)
  const producer = createPerJobWorkerHandler([stockWorker()], async () => fixture.container)
  expect(fixture.container.hasRegistration('commandOperationLedger')).toBe(false)
  const pending = Promise.resolve(producer(job, jobContext(job)))
  try {
    await Promise.race([started, pending])
    expect(fixture.dispose).not.toHaveBeenCalled()
    expect(fixture.em.clear).not.toHaveBeenCalled()
  } finally {
    release()
    await pending
  }
  expect(fixture.provider).toHaveBeenCalledTimes(1)
  expect(fixture.seen[0]).toMatchObject({ auth: null, tenantId, selectedOrganizationId: organization, organizationIds: organization ? [organization] : null, organizationScope: null })
  expect(fixture.seen[0].systemActor).toBeUndefined()
  expect(fixture.em.clear).toHaveBeenCalledTimes(1)
  expect(fixture.dispose).toHaveBeenCalledTimes(1)
})

it('passes the drain helper container through the actual worker and bus without replacing or disposing it', async () => {
  const fixture = scenario()
  const job = makeJob(null)
  jest.mocked(createRequestContainer).mockResolvedValue(fixture.container)
  let taken = false
  const close = jest.fn(async () => undefined)
  const process = jest.fn(async (worker: (job: QueuedJob<WorkerPayload>, ctx: JobContext) => Promise<void>) => {
    if (taken) return { processed: 0, failed: 0 }
    taken = true
    await worker(job, jobContext(job))
    expect(fixture.dispose).not.toHaveBeenCalled()
    return { processed: 1, failed: 0 }
  })
  jest.mocked(createQueue).mockReturnValue({ process, close } as unknown as ReturnType<typeof createQueue>)
  await expect(drainQueueFromAppRoot(metadata.queue, { appRoot: '/tmp/outbound-registration-composition', jobLimit: 1 })).resolves.toBe(1)
  expect(fixture.provider).toHaveBeenCalledTimes(1)
  expect(fixture.seen[0].container).toBe(fixture.container)
  expect(fixture.seen[0].selectedOrganizationId).toBeNull()
  expect(close).toHaveBeenCalledTimes(1)
  expect(fixture.dispose).not.toHaveBeenCalled()
})

it.each(['protected', 'unavailable', 'registered-undefined'] as const)('refuses %s ledger through real admission before domain/provider mutation', async (kind) => {
  const fixture = scenario(kind)
  const job = makeJob(null)
  expect(fixture.container.hasRegistration('commandOperationLedger')).toBe(true)
  await expect(handle(job, fixture.context(job))).rejects.toThrow()
  expect(fixture.provider).not.toHaveBeenCalled()
  expect(fixture.seen).toHaveLength(0)
  expect(mockEnqueue).not.toHaveBeenCalled()
  if (kind !== 'registered-undefined') expect(fixture.admission).toHaveBeenCalledWith({ tenantId, organizationId: null }, COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID, 'execute')
})

it('preserves an explicitly unprotected registered ledger admission', async () => {
  const fixture = scenario('unprotected')
  const job = makeJob()
  await handle(job, fixture.context(job))
  expect(fixture.admission).toHaveBeenCalledWith({ tenantId, organizationId }, COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID, 'execute')
  expect(fixture.provider).toHaveBeenCalledTimes(1)
})

it.each(['missing-container', 'missing-membership', 'unregistered-command-bus', 'unknown-membership', 'throwing-membership'] as const)('refuses %s without guessing registration or mutating', async (kind) => {
  const fixture = scenario()
  const job = makeJob()
  const ctx = fixture.context(job)
  if (kind === 'missing-container') delete ctx.container
  if (kind === 'missing-membership') ctx.container = { resolve: fixture.container.resolve.bind(fixture.container) } as unknown as AwilixContainer
  if (kind === 'unregistered-command-bus') {
    const container = createContainer()
    ownedContainers.push(container)
    ctx.container = container
  }
  if (kind === 'unknown-membership') jest.spyOn(fixture.container, 'hasRegistration').mockReturnValue(undefined as unknown as boolean)
  if (kind === 'throwing-membership') jest.spyOn(fixture.container, 'hasRegistration').mockImplementation(() => { throw new Error('[internal] Membership unavailable') })
  await expect(handle(job, ctx)).rejects.toThrow()
  expect(fixture.provider).not.toHaveBeenCalled()
  expect(fixture.seen).toHaveLength(0)
  expect(mockEnqueue).not.toHaveBeenCalled()
})

it.each([undefined, 'registered'] as const)('refuses nonboolean ledger membership %p even when the producer command bus is registered', async (membership) => {
  const fixture = scenario('unprotected')
  const job = makeJob()
  const hasRegistration = fixture.container.hasRegistration.bind(fixture.container)
  jest.spyOn(fixture.container, 'hasRegistration').mockImplementation((name) => (
    name === 'commandOperationLedger' ? membership as unknown as boolean : hasRegistration(name)
  ))
  const execution = handle(job, fixture.context(job))
  await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
  await expect(execution).rejects.toMatchObject({ name: 'SafeCommandPreconditionError', reason: 'unsupported_host', mutationStarted: false })
  expect(fixture.admission).not.toHaveBeenCalled()
  expect(fixture.provider).not.toHaveBeenCalled()
  expect(fixture.seen).toHaveLength(0)
  expect(mockEnqueue).not.toHaveBeenCalled()
})

it('retains the system actor for accepted-delivery persistence with the same container and null organization', async () => {
  const fixture = scenario()
  const job = makeJob(null)
  job.payload = { scope: { tenantId, organizationId: null }, attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS, acceptedDelivery: { messageId, channelLinkId: '6d610089-e3cf-4de6-90a0-80900c283d66', channelId: '2a1c5100-3d3f-4d7b-a73d-30158cfd021c', status: 'sent', externalMessageId: 'accepted-provider-id', providerTimestamp: '2026-12-19T00:00:00.000Z' } }
  await handle(job, fixture.context(job))
  expect(fixture.provider).toHaveBeenCalledTimes(1)
  expect(fixture.seen[0].container).toBe(fixture.container)
  expect(fixture.seen[0].systemActor).toBe(true)
  expect(fixture.seen[0].tenantId).toBe(tenantId)
  expect(fixture.seen[0].selectedOrganizationId).toBeNull()
})
