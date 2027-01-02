/** @jest-environment node */

import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createCommandHarness } from '../../__tests__/helpers/commandHarness'

const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

import type {
  WebhookCreateCommandResult,
  WebhookDeleteCommandResult,
  WebhookUpdateCommandResult,
} from '../webhooks'

const webhookId = '123e4567-e89b-42d3-a456-426614174000'
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const protectedValues = [
  'whsec_stored-signing-secret',
  'whsec_previous-signing-secret',
  'Bearer stored-header-value',
  'Bearer next-header-value',
  'stored-destination-path',
  'next-destination-path',
  'stored-strategy-value',
]

function makeWebhook() {
  return {
    id: webhookId,
    name: 'Orders',
    description: null,
    url: 'https://example.com/stored-destination-path',
    secret: 'whsec_stored-signing-secret',
    previousSecret: 'whsec_previous-signing-secret',
    subscribedEvents: ['sales.order.created'],
    httpMethod: 'POST',
    customHeaders: { Authorization: 'Bearer stored-header-value' } as Record<string, string> | null,
    isActive: true,
    deliveryStrategy: 'http',
    strategyConfig: { target: 'stored-strategy-value' },
    maxRetries: 10,
    timeoutMs: 15000,
    rateLimitPerMinute: 0,
    consecutiveFailures: 0,
    autoDisableThreshold: 100,
    integrationId: null,
    tenantId,
    organizationId,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
    deletedAt: null as Date | null,
  }
}

const storedSnapshot = {
  id: webhookId,
  name: 'Orders',
  description: null,
  tenantId,
  organizationId,
  subscribedEvents: ['sales.order.created'],
  httpMethod: 'POST',
  customHeaderNames: ['Authorization'],
  deliveryStrategy: 'http',
  isActive: true,
  maxRetries: 10,
  timeoutMs: 15000,
  rateLimitPerMinute: 0,
  autoDisableThreshold: 100,
  integrationId: null,
}

const eventPayload = { id: webhookId, webhookId, tenantId, organizationId }

let webhook: ReturnType<typeof makeWebhook>

function setup(request?: Request) {
  const harness = createCommandHarness((token) => (
    token === 'rbacService' ? { userHasAllFeatures: async () => true, loadAcl: async () => null } : undefined
  ))
  const ctx = {
    container: harness.container,
    auth: { sub: 'user-1', tenantId, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request,
  } as unknown as CommandRuntimeContext
  return { ...harness, ctx, commandBus: new CommandBus() }
}

function expectNoProtectedValues(log: jest.Mock, extra: string[] = []) {
  const recorded = JSON.stringify(log.mock.calls.map(([entry]) => entry))
  for (const value of [...protectedValues, ...extra]) expect(recorded).not.toContain(value)
}

beforeEach(() => {
  jest.clearAllMocks()
  webhook = makeWebhook()
  mockFindOneWithDecryption.mockImplementation(async () => webhook)
})

describe('webhook audit records', () => {
  it('records a created webhook without its secret, destination or header values', async () => {
    const { ctx, commandBus, log, emitEvent } = setup()

    const { result } = await commandBus.execute<Record<string, unknown>, WebhookCreateCommandResult>('webhooks.webhooks.create', {
      input: {
        name: 'Orders',
        url: 'https://example.com/stored-destination-path',
        subscribedEvents: ['sales.order.created'],
        customHeaders: { Authorization: 'Bearer stored-header-value' },
        strategyConfig: { target: 'stored-strategy-value' },
      },
      ctx,
    })

    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatchObject({
      commandId: 'webhooks.webhooks.create',
      actorUserId: 'user-1',
      resourceKind: 'webhooks.endpoint',
      resourceId: webhookId,
      tenantId,
      organizationId,
      snapshotAfter: storedSnapshot,
    })
    expectNoProtectedValues(log, [result.secret])
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith('webhooks.webhook.created', eventPayload, expect.objectContaining({ persistent: true }))
  })

  it('records what an update changed and only names the protected settings', async () => {
    const { ctx, commandBus, log, emitEvent } = setup()

    await commandBus.execute<Record<string, unknown>, WebhookUpdateCommandResult>('webhooks.webhooks.update', {
      input: {
        id: webhookId,
        name: 'Orders and returns',
        url: 'https://example.com/next-destination-path',
        customHeaders: { Authorization: 'Bearer next-header-value' },
      },
      ctx,
    })

    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatchObject({
      commandId: 'webhooks.webhooks.update',
      actorUserId: 'user-1',
      resourceKind: 'webhooks.endpoint',
      resourceId: webhookId,
      snapshotBefore: storedSnapshot,
      snapshotAfter: { ...storedSnapshot, name: 'Orders and returns' },
      changes: { name: { from: 'Orders', to: 'Orders and returns' } },
      context: { changedProtectedFields: ['url', 'customHeaders'] },
    })
    expectNoProtectedValues(log)
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith('webhooks.webhook.updated', eventPayload, expect.objectContaining({ persistent: true }))
  })

  it('records a deleted webhook', async () => {
    const { ctx, commandBus, log, emitEvent } = setup()

    await commandBus.execute<{ id: string }, WebhookDeleteCommandResult>('webhooks.webhooks.delete', {
      input: { id: webhookId },
      ctx,
    })

    expect(webhook.deletedAt).toBeInstanceOf(Date)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatchObject({
      commandId: 'webhooks.webhooks.delete',
      actorUserId: 'user-1',
      resourceKind: 'webhooks.endpoint',
      resourceId: webhookId,
      snapshotBefore: storedSnapshot,
    })
    expectNoProtectedValues(log)
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith('webhooks.webhook.deleted', eventPayload, expect.objectContaining({ persistent: true }))
  })

  it.each([
    ['create', { name: 'Orders', url: 'https://example.com/hook', subscribedEvents: ['sales.order.created'] }],
    ['update', { id: webhookId, name: 'Renamed' }],
    ['delete', { id: webhookId }],
  ])('rolls back %s and emits nothing when the audit record cannot be stored', async (action, input) => {
    const { ctx, commandBus, em, log, emitEvent } = setup()
    log.mockRejectedValueOnce(new Error('[internal] action log unavailable'))

    await expect(commandBus.execute(`webhooks.webhooks.${action}`, { input, ctx })).rejects.toThrow('action log unavailable')

    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['update', { id: webhookId, name: 'Renamed' }],
    ['delete', { id: webhookId }],
  ])('refuses %s on a stale version without a record', async (action, input) => {
    const { ctx, commandBus, log } = setup(new Request('http://localhost/api/webhooks', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-06-01T09:00:00.000Z' },
    }))

    await expect(commandBus.execute(`webhooks.webhooks.${action}`, { input, ctx })).rejects.toMatchObject({ status: 409 })

    expect(webhook).toEqual(makeWebhook())
    expect(log).not.toHaveBeenCalled()
  })

  it.each(['update', 'delete'])('does not %s a webhook outside the organizations of the caller', async (action) => {
    webhook.organizationId = '99999999-9999-4999-8999-999999999999'
    const { ctx, commandBus, log } = setup()

    await expect(commandBus.execute(`webhooks.webhooks.${action}`, { input: { id: webhookId }, ctx }))
      .rejects.toMatchObject({ status: 404 })

    expect(log).not.toHaveBeenCalled()
  })
})
