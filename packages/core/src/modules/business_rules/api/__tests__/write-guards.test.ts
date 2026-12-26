import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { conflict } from '@open-mercato/shared/lib/crud/errors'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import * as rules from '../rules/route'
import * as sets from '../sets/route'
import * as members from '../sets/[id]/members/route'

const mockAuth = {
  sub: 'user-1',
  tenantId: '123e4567-e89b-12d3-a456-426614174001',
  orgId: '123e4567-e89b-12d3-a456-426614174002',
}
const ruleId = '123e4567-e89b-12d3-a456-426614174003'
const ruleSetId = '123e4567-e89b-12d3-a456-426614174004'
const memberId = '123e4567-e89b-12d3-a456-426614174005'
const otherId = '123e4567-e89b-12d3-a456-426614174006'
const mockExecute = jest.fn<(command: string, options: { input: Record<string, unknown> }) => Promise<unknown>>()
const afterSuccess = jest.fn<NonNullable<MutationGuard['afterSuccess']>>().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'commandBus' ? { execute: mockExecute } : undefined,
  }),
}))

afterEach(() => {
  registerMutationGuards([])
  mockExecute.mockReset()
  afterSuccess.mockClear()
})

function installGuard(targetEntity: string, operation: MutationGuard['operations'][number], validate: MutationGuard['validate']) {
  registerMutationGuards([{
    moduleId: 'test',
    guards: [{ id: 'test.business_rules', targetEntity, operations: [operation], validate, afterSuccess }],
  }])
}

describe.each([
  {
    entity: 'rule', route: rules, path: 'rules', resourceId: ruleId,
    create: { ruleId: 'TEST', ruleName: 'Test', ruleType: 'GUARD', entityType: 'WorkOrder' },
  },
  {
    entity: 'rule_set', route: sets, path: 'sets', resourceId: ruleSetId,
    create: { setId: 'TEST', setName: 'Test' },
  },
  {
    entity: 'rule_set_member', route: members, path: `sets/${ruleSetId}/members`, resourceId: memberId,
    create: { ruleId },
  },
])('business_rules.$entity mutation guards', ({ entity, route, path, resourceId, create }) => {
  const resourceKind = `business_rules.${entity}`
  const isMember = entity === 'rule_set_member'
  const target = { [isMember ? 'memberId' : 'id']: resourceId }
  const url = `http://localhost/api/business_rules/${path}`
  const params = { params: { id: ruleSetId } }

  describe.each([
    {
      operation: 'create', command: isMember ? 'add' : 'create',
      send: () => route.POST(new Request(url, { method: 'POST', body: JSON.stringify(create) }), params),
    },
    {
      operation: 'update', command: 'update',
      send: () => route.PUT(new Request(url, { method: 'PUT', body: JSON.stringify({ ...target, enabled: true }) }), params),
    },
    {
      operation: 'delete', command: isMember ? 'remove' : 'delete',
      send: () => route.DELETE(new Request(`${url}?${new URLSearchParams(target)}`, { method: 'DELETE' }), params),
    },
  ] as const)('$operation', ({ operation, command, send }) => {
    test('returns a registry denial without dispatching', async () => {
      installGuard(resourceKind, operation, async () => ({ ok: false, status: 423, body: { error: 'Frozen' } }))
      const response = await send()
      expect(response.status).toBe(423)
      await expect(response.json()).resolves.toEqual({ error: 'Frozen' })
      expect(mockExecute).not.toHaveBeenCalled()
      expect(afterSuccess).not.toHaveBeenCalled()
    })

    test('pins the guarded target, dispatches once and publishes the committed operation', async () => {
      const scope = { tenantId: mockAuth.tenantId, organizationId: mockAuth.orgId }
      const commandId = `${resourceKind}.${command}`
      const logEntry = { commandId, resourceId, resourceKind, id: 'log-1', undoToken: 'undo-1', createdAt: new Date() }
      mockExecute.mockResolvedValueOnce({ result: { id: resourceId }, logEntry })
      const validate = jest.fn<MutationGuard['validate']>().mockResolvedValue({
        ok: true,
        modifiedPayload: {
          enabled: false, tenantId: otherId, organizationId: otherId, createdBy: otherId,
          id: otherId, ruleSetId: otherId, memberId: otherId,
        },
        shouldRunAfterSuccess: true,
      })
      installGuard(resourceKind, operation, validate)
      const response = await send()

      expect(validate).toHaveBeenCalledWith(expect.objectContaining({
        ...scope, userId: mockAuth.sub, resourceKind, operation,
        resourceId: operation === 'create' ? null : resourceId,
        mutationPayload: expect.objectContaining(operation === 'create' ? create : target),
      }))
      expect(mockExecute).toHaveBeenCalledTimes(1)
      const [dispatched, { input }] = mockExecute.mock.calls[0]
      expect(dispatched).toBe(commandId)
      if (operation === 'create') expect(input).toMatchObject({ ...scope, ...create })
      else expect(input).toMatchObject(target)
      if (operation === 'create' && !isMember) expect(input.createdBy).toBe(mockAuth.sub)
      if (isMember) expect(input.ruleSetId).toBe(ruleSetId)
      if (operation !== 'delete') expect(input.enabled).toBe(false)
      expect(Object.values(input)).not.toContain(otherId)
      expect(response.status).toBe(operation === 'create' ? 201 : 200)
      await expect(response.json()).resolves.toEqual(operation === 'create' ? { id: resourceId } : { ok: true })
      expect(deserializeOperationMetadata(response.headers.get('x-om-operation'))).toMatchObject({
        commandId, resourceId, undoToken: logEntry.undoToken,
      })
      expect(afterSuccess).toHaveBeenCalledTimes(1)
      expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ ...scope, resourceId, operation, resourceKind }))
    })
  })
})

test('rejects invalid changes introduced by a guard before command dispatch', async () => {
  installGuard('business_rules.rule', 'update', async () => ({
    ok: true, modifiedPayload: { priority: -1 }, shouldRunAfterSuccess: true,
  }))
  const response = await rules.PUT(new Request('http://localhost/api/business_rules/rules', {
    method: 'PUT', body: JSON.stringify({ id: ruleId, priority: 12 }),
  }))
  expect(response.status).toBe(400)
  expect(mockExecute).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

test.each([
  { rejection: conflict('Stale rule'), status: 409, body: { error: 'Stale rule' } },
  {
    rejection: new CommandInterceptorError('Frozen', { status: 422, body: { error: 'Frozen', policy: 'freeze' } }),
    status: 422,
    body: { error: 'Frozen', policy: 'freeze' },
  },
])('preserves a $status command rejection without running the success callback', async ({ rejection, status, body }) => {
  installGuard('business_rules.rule', 'update', async () => ({ ok: true, shouldRunAfterSuccess: true }))
  mockExecute.mockRejectedValueOnce(rejection)
  const response = await rules.PUT(new Request('http://localhost/api/business_rules/rules', {
    method: 'PUT', body: JSON.stringify({ id: ruleId, enabled: false }),
  }))
  expect(response.status).toBe(status)
  await expect(response.json()).resolves.toEqual(body)
  expect(response.headers.has('x-om-operation')).toBe(false)
  expect(afterSuccess).not.toHaveBeenCalled()
})
