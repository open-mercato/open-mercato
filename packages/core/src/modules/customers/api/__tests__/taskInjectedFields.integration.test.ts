/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { CommandBus, commandRegistry, registerCommand } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import * as interactions from '../interactions/route'
import * as todos from '../todos/route'

const tenantId = randomUUID()
const organizationId = randomUUID()
const entityId = randomUUID()
const interactionId = randomUUID()
const auth = { sub: randomUUID(), tenantId, orgId: organizationId }
const em = { fork: () => em, findOne: async () => ({ id: interactionId }) }
const container = createContainer().register({
  commandBus: asValue(new CommandBus()),
  em: asValue(em),
  queryEngine: asValue({}),
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => auth,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId],
  }),
}))
jest.mock('../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: async () => ({ unified: true, legacyAdapters: true }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const widget = z.object({ reminderOffset: z.number().nullable(), severity: z.boolean() })

afterEach(() => {
  registerCommandInterceptors([])
  commandRegistry.clear()
})

it.each(['interactions', 'todos'])('delivers task fields to registered interceptors via %s', async (path) => {
  const canonical = path === 'interactions'
  const route = canonical ? interactions : todos
  const url = `http://localhost/api/customers/${path}`
  const stored = new Map<string, z.infer<typeof widget>>()
  const observed = jest.fn()
  const commands = ['customers.interactions.create', 'customers.interactions.update']
  for (const id of commands) {
    registerCommand({ id, execute: async () => ({ interactionId }) })
  }
  registerCommandInterceptors([{
    moduleId: 'task_widget',
    interceptors: commands.map(targetCommand => ({
      id: `task_widget.${targetCommand}`,
      targetCommand,
      async beforeExecute(input, context) {
        observed(context.commandId, context.auth?.tenantId, context.selectedOrganizationId, input)
      },
      async afterExecute(input, result) {
        const { injectedFields } = z.object({ injectedFields: widget }).parse(input)
        const record = z.object({ interactionId: z.string() }).parse(result)
        stored.set(record.interactionId, injectedFields)
      },
    })),
  }])

  const injectedFields = {
    reminderOffset: 0, severity: false,
    tenantId: 'widget', organizationId: 'widget', id: 'widget', entityId: 'widget',
  }
  const customValues = { severity: 'high' }
  const headers = { 'content-type': 'application/json' }
  const created = await route.POST(new Request(url, {
    method: 'POST', headers,
    body: JSON.stringify({
      entityId, title: 'Follow up', injectedFields,
      ...(canonical ? { interactionType: 'task', customValues } : { todoCustom: customValues }),
    }),
  }))
  expect(created.status).toBe(201)
  const data: unknown = await created.json()
  const id = canonical
    ? z.object({ id: z.string() }).parse(data).id
    : z.object({ todoId: z.string() }).parse(data).todoId
  expect(id).toBe(interactionId)
  const custom = canonical ? { customFields: customValues } : { customValues }
  expect(observed).toHaveBeenNthCalledWith(1, commands[0], tenantId, organizationId, expect.objectContaining({
    tenantId, organizationId, entityId, interactionType: 'task', injectedFields, ...custom,
  }))
  expect(stored.get(id)).toEqual({ reminderOffset: 0, severity: false })

  const cleared = { ...injectedFields, reminderOffset: null }
  const updated = await route.PUT(new Request(url, {
    method: 'PUT', headers,
    body: JSON.stringify({
      id, injectedFields: cleared,
      ...(canonical ? { status: 'waiting', customValues } : { is_done: true, customFields: customValues }),
    }),
  }))
  expect(updated.status).toBe(200)
  expect(observed).toHaveBeenCalledTimes(2)
  expect(observed).toHaveBeenNthCalledWith(2, commands[1], tenantId, organizationId, expect.objectContaining({
    id, status: canonical ? 'waiting' : 'done', injectedFields: cleared, ...custom,
  }))
  expect(stored.get(id)).toEqual({ reminderOffset: null, severity: false })
})
