/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { createEventBus } from '@open-mercato/events/bus'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../../events'
import '../tag-assignments'

// Keep real command effects and subscribers, but capture persistent delivery off disk.
const mockEnqueue = jest.fn(async (_job: unknown) => {})
jest.mock('@open-mercato/queue', () => ({ createQueue: () => ({ enqueue: mockEnqueue }) }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const organizationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const resourceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const tagId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const scope = { tenantId, organizationId }
const input = { ...scope, resourceId, tagId }
const tag = { id: tagId, ...scope }
const resource = { id: resourceId, ...scope, deletedAt: null }
const assignment = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', tag, resource, ...scope }
const prefix = 'resources.resource_tag_assignment.'
const payload = { id: assignment.id, ...scope }
const find = jest.mocked(findOneWithDecryption)

beforeEach(() => {
  jest.clearAllMocks()
  find.mockReset()
})

function fixture(action: string) {
  const em = {
    fork: jest.fn().mockReturnThis(),
    create: jest.fn(() => assignment),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(),
  }
  const container = createContainer().register({ em: asValue(em) })
  const bus = createEventBus({ resolve: container.resolve.bind(container), queueStrategy: 'local' })
  const engine = new DefaultDataEngine(em as unknown as EntityManager, container)
  container.register({ dataEngine: asValue(engine), eventBus: asValue(bus) })
  const ctx: CommandRuntimeContext = {
    container, auth: { sub: 'actor', tenantId, orgId: organizationId },
    organizationScope: null, organizationIds: [organizationId], selectedOrganizationId: organizationId,
  }
  const legacy = jest.fn()
  bus.on(prefix + 'updated', async (payload, context) => { legacy(payload, context.eventScope) })
  const command = commandRegistry.get('resources.resourceTags.' + action)!
  const logEntry: CommandUndoLogEntry = { commandId: command.id, ...scope, commandPayload: { undo: { before: input } } }
  const replay = { ctx, input, logEntry }
  return { em, command, replay, engine, legacy }
}

it.each(['assign', 'unassign'])('delivers scoped legacy and lifecycle events once for %s, undo and redo', async (action) => {
  const { em, command, replay, engine, legacy } = fixture(action)
  const adding = action === 'assign'
  for (const step of ['execute', 'undo', 'redo']) {
    const creating = step === 'undo' ? !adding : adding
    if (creating) find.mockResolvedValueOnce(tag).mockResolvedValueOnce(resource).mockResolvedValueOnce(null)
    else find.mockResolvedValueOnce(assignment)
    if (step === 'undo') await command.undo!(replay)
    else if (step === 'redo' && command.redo) await command.redo(replay)
    else await command.execute(input, replay.ctx)
    expect(legacy).not.toHaveBeenCalled()
    await engine.flushOrmEntityChanges()
    expect(legacy).toHaveBeenCalledTimes(1)
    expect(legacy).toHaveBeenCalledWith(payload, expect.objectContaining(scope))
    expect(mockEnqueue).toHaveBeenCalledTimes(2)
    for (const suffix of [creating ? 'created' : 'deleted', 'updated']) {
      expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ event: prefix + suffix, payload }))
    }
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(creating ? em.persist : em.remove).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCache).toHaveBeenCalledTimes(1)
    jest.clearAllMocks()
  }
})

it.each(['assign', 'unassign'])('preserves only the legacy notice when replaying %s finds an existing link', async (action) => {
  const { em, command, replay, engine, legacy } = fixture(action)
  find.mockResolvedValueOnce(tag).mockResolvedValueOnce(resource).mockResolvedValueOnce(assignment)
  if (action === 'assign') await command.redo!(replay)
  else await command.undo!(replay)
  await engine.flushOrmEntityChanges()
  expect(legacy).toHaveBeenCalledTimes(1)
  expect(legacy).toHaveBeenCalledWith(payload, expect.objectContaining(scope))
  expect(mockEnqueue).toHaveBeenCalledTimes(1)
  expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ event: prefix + 'updated', payload }))
  expect(em.persist).not.toHaveBeenCalled()
  expect(em.flush).not.toHaveBeenCalled()
  expect(invalidateCrudCache).not.toHaveBeenCalled()
})
