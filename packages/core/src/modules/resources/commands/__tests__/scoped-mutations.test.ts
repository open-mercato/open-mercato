/** @jest-environment node */

import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ResourcesResource, ResourcesResourceTag, ResourcesResourceTagAssignment } from '../../data/entities'
import '../comments'
import '../activities'
import '../resources'
import '../resource-types'
import '../tags'
import '../tag-assignments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(),
  emitCrudUndoSideEffects: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const organizationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const resourceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const tagId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const assignmentId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const home = '11111111-1111-4111-8111-111111111111'
const scope = { tenantId, organizationId }
const input = { ...scope, resourceId, tagId }
const tag = { id: tagId, ...scope }
const resource = { id: resourceId, ...scope, deletedAt: null }
const assignment = { id: assignmentId, resource, tag, ...scope }
const find = jest.mocked(findOneWithDecryption)
const ruleSetExists = jest.fn()
const em = {
  fork: jest.fn(() => em),
  create: jest.fn((_entity: unknown, values: object) => ({ id: assignmentId, ...values })),
  flush: jest.fn(),
  begin: jest.fn(),
  rollback: jest.fn(),
  commit: jest.fn(),
  remove: jest.fn(),
  persist: jest.fn(),
}
const services: Record<string, unknown> = { em, dataEngine: {}, plannerRuleSetExists: ruleSetExists }
const ctx = {
  container: { resolve: (key: string) => services[key] },
  auth: { sub: 'actor', tenantId, orgId: home },
  organizationScope: { tenantId, selectedId: organizationId, allowedIds: [home, organizationId], filterIds: [organizationId] },
  selectedOrganizationId: organizationId,
  organizationIds: [organizationId],
} as unknown as CommandRuntimeContext

beforeEach(() => {
  jest.clearAllMocks()
  find.mockReset().mockResolvedValue(null)
})

describe.each(['resources', 'resourceTypes', 'resourceTags', 'resource-comments', 'resource-activities'])('%s deletes', (name) => {
  const remove = commandRegistry.get('resources.' + name + '.delete')!
  it('rejects malformed ids before database access', async () => {
    await expect(remove.execute({ id: 'invalid' }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(find).not.toHaveBeenCalled()
  })

  it('queries only the selected organization and returns 404 for absent rows', async () => {
    await expect(remove.execute({ id: resourceId }, ctx)).rejects.toMatchObject({ status: 404 })
    expect(find).toHaveBeenCalledWith(em, expect.any(Function), expect.objectContaining({ id: resourceId, ...scope }), undefined, scope)
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe.each(['resource-comments', 'resource-activities'])('%s scope', (name) => {
  const childInput = { ...scope, id: assignmentId, entityId: resourceId, activityType: 'inspection', body: 'Checked' }
  it.each(['create', 'update'])('requires a live parent in the child organization on %s', async (action) => {
    const command = commandRegistry.get('resources.' + name + '.' + action)!
    if (action === 'update') find.mockResolvedValueOnce({ ...scope, id: assignmentId })
    await expect(command.execute(childInput, ctx)).rejects.toMatchObject({ status: 404 })
    expect(find).toHaveBeenLastCalledWith(em, ResourcesResource, { id: resourceId, ...scope, deletedAt: null }, undefined, scope)
    expect(em.flush).not.toHaveBeenCalled()
  })
  it('declines a soft-deleted parent even if it is already loaded', async () => {
    find.mockResolvedValueOnce({ ...resource, deletedAt: new Date() })
    await expect(commandRegistry.get('resources.' + name + '.create')!.execute(childInput, ctx)).rejects.toMatchObject({ status: 404 })
    expect(em.persist).not.toHaveBeenCalled()
  })
})

it('validates rule sets through planner in the requested tenant and organization', async () => {
  ruleSetExists.mockResolvedValue(false)
  const create = commandRegistry.get('resources.resources.create')!
  await expect(create.execute({ ...scope, name: 'Room', availabilityRuleSetId: resourceId }, ctx)).rejects.toMatchObject({ status: 400 })
  expect(ruleSetExists).toHaveBeenCalledWith(em, scope, resourceId)
  expect(em.commit).not.toHaveBeenCalled()
})

it.each(['create', 'update', 'assign'])('reports a tag %s uniqueness race as a conflict', async (action) => {
  if (action === 'update') find.mockResolvedValueOnce({ ...tag, slug: 'old' })
  if (action === 'assign') find.mockResolvedValueOnce(tag).mockResolvedValueOnce(resource)
  em.flush.mockRejectedValueOnce({ code: '23505' })
  const command = commandRegistry.get('resources.resourceTags.' + action)!
  await expect(command.execute({ ...input, id: tagId, label: 'New', slug: ' new ' }, ctx)).rejects.toMatchObject({ status: 409 })
  if (action === 'update') {
    expect(find).toHaveBeenCalledWith(em, ResourcesResourceTag, { ...scope, slug: 'new' }, undefined, scope)
  }
  expect(emitCrudSideEffects).not.toHaveBeenCalled()
})

it.each(['assign', 'unassign'])('records the assignment id and emits the correct %s and undo events', async (action) => {
  const command = commandRegistry.get('resources.resourceTags.' + action)!
  const adding = action === 'assign'
  if (adding) find.mockResolvedValueOnce(tag).mockResolvedValueOnce(resource).mockResolvedValueOnce(null)
  else find.mockResolvedValueOnce(assignment)
  const result = await command.execute(input, ctx)
  expect(em.flush).toHaveBeenCalledTimes(1)
  expect(emitCrudSideEffects).toHaveBeenCalledWith(expect.objectContaining({
    action: adding ? 'created' : 'deleted',
    identifiers: { id: assignmentId, ...scope },
    events: expect.objectContaining({ entity: 'resource_tag_assignment' }),
  }))
  const log = await command.buildLog!({ input, ctx, result, snapshots: {} })
  expect(log?.resourceId).toBe(assignmentId)
  expect(log?.parentResourceId).toBe(resourceId)
  const logEntry = { commandPayload: log?.payload } as CommandUndoLogEntry
  if (adding) find.mockResolvedValueOnce(assignment)
  else find.mockResolvedValueOnce(tag).mockResolvedValueOnce(resource)
  await command.undo!({ ctx, logEntry, input })
  expect(emitCrudUndoSideEffects).toHaveBeenCalledWith(expect.objectContaining({
    action: adding ? 'deleted' : 'created',
    identifiers: { id: assignmentId, ...scope },
  }))
  expect(invalidateCrudCache).toHaveBeenCalledTimes(2)
  expect(find).toHaveBeenCalledWith(em, ResourcesResourceTagAssignment, expect.objectContaining(scope), undefined, scope)
})

it.each(['assign', 'unassign'])('checks the scope before replaying %s', async (action) => {
  const command = commandRegistry.get('resources.resourceTags.' + action)!
  const logEntry = { commandPayload: { undo: { before: { ...input, organizationId: home } } } } as CommandUndoLogEntry
  await expect(command.undo!({ ctx, logEntry, input })).rejects.toMatchObject({ status: 403 })
  if (command.redo) await expect(command.redo({ ctx, logEntry, input })).rejects.toMatchObject({ status: 403 })
  expect(find).not.toHaveBeenCalled()
})
