/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import {
  redactActionLogEntries,
  requiresAuditPayloadViewer,
  suppressActionLogPayload,
} from '../actionLogRedaction'

const mockEm = {} as EntityManager

function makeEntry(overrides: Partial<ActionLog> = {}): ActionLog {
  return {
    id: 'action-1',
    commandId: 'messages.messages.compose',
    actionLabel: 'Compose Message',
    executionState: 'done',
    actorUserId: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    resourceKind: 'messages.message',
    resourceId: 'msg-1',
    parentResourceKind: null,
    parentResourceId: null,
    undoToken: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    snapshotBefore: { message: { subject: 'Before', body: 'Before body' } },
    snapshotAfter: { message: { subject: 'After', body: 'After body' } },
    changesJson: { body: ['Before body', 'After body'] },
    contextJson: null,
    ...overrides,
  } as unknown as ActionLog
}

describe('actionLogRedaction', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('matches messages and messages.* for viewer-restricted payloads without matching unrelated prefixes', () => {
    expect(requiresAuditPayloadViewer('messages')).toBe(true)
    expect(requiresAuditPayloadViewer('messages.message')).toBe(true)
    expect(requiresAuditPayloadViewer('messages.conversation')).toBe(true)
    expect(requiresAuditPayloadViewer('messages_other')).toBe(false)
    expect(requiresAuditPayloadViewer('customers.person')).toBe(false)
    expect(requiresAuditPayloadViewer('sales.order')).toBe(false)
  })

  it('suppresses payload fields on a detached copy while keeping audit metadata', () => {
    const entry = makeEntry()
    const suppressed = suppressActionLogPayload(entry)

    expect(suppressed).not.toBe(entry)
    expect(suppressed.id).toBe(entry.id)
    expect(suppressed.commandId).toBe(entry.commandId)
    expect(suppressed.resourceKind).toBe(entry.resourceKind)
    expect(suppressed.resourceId).toBe(entry.resourceId)
    expect(suppressed.snapshotBefore).toBeNull()
    expect(suppressed.snapshotAfter).toBeNull()
    expect(suppressed.changesJson).toBeNull()
    expect(entry.snapshotAfter).toEqual({ message: { subject: 'After', body: 'After body' } })
  })

  it('suppresses messages entries when provider is absent and preserves unrelated entries including customers', async () => {
    const container = {
      hasRegistration: () => false,
      resolve: () => {
        throw new Error('AwilixResolutionError: Could not resolve actionLogRedactionProvider.messages')
      },
    }
    const message = makeEntry({ resourceKind: 'messages.message' })
    const exactMessages = makeEntry({ id: 'action-2', resourceKind: 'messages' })
    const customer = makeEntry({ id: 'action-3', resourceKind: 'customers.interaction', snapshotAfter: { body: 'CRM note' } })
    const order = makeEntry({ id: 'action-4', resourceKind: 'sales.order', snapshotAfter: { total: 42 } })

    const result = await redactActionLogEntries(
      container,
      mockEm,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      'user-1',
      [message, exactMessages, customer, order],
    )

    expect(result).toEqual([
      { ...message, snapshotBefore: null, snapshotAfter: null, changesJson: null },
      { ...exactMessages, snapshotBefore: null, snapshotAfter: null, changesJson: null },
      customer,
      order,
    ])
    expect(message.snapshotAfter).toEqual({ message: { subject: 'After', body: 'After body' } })
  })

  it('reports telemetry and fails closed when the registered messages provider throws during resolve', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const resolveError = new Error('broken provider')
    const container = {
      hasRegistration: (name: string) => name === 'actionLogRedactionProvider.messages',
      resolve: () => {
        throw resolveError
      },
    }
    const message = makeEntry()

    const result = await redactActionLogEntries(
      container,
      mockEm,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      'user-1',
      [message],
    )

    expect(result).toEqual([{ ...message, snapshotBefore: null, snapshotAfter: null, changesJson: null }])
    expect(reportError).toHaveBeenCalledWith(resolveError, {
      module: 'audit_logs',
      code: 'audit_logs.redaction_provider_resolve_failed',
    })
  })

  it('reports telemetry and fails closed when the messages provider throws in loadContext', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const loadError = new Error('lookup failed')
    const container = {
      hasRegistration: (name: string) => name === 'actionLogRedactionProvider.messages',
      resolve: () => ({
        loadContext: jest.fn().mockRejectedValue(loadError),
        redactEntry: jest.fn((entry: ActionLog) => entry),
      }),
    }
    const message = makeEntry()
    const order = makeEntry({ id: 'action-2', resourceKind: 'sales.order' })

    const result = await redactActionLogEntries(
      container,
      mockEm,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      'user-1',
      [message, order],
    )

    expect(result).toEqual([
      { ...message, snapshotBefore: null, snapshotAfter: null, changesJson: null },
      order,
    ])
    expect(reportError).toHaveBeenCalledWith(loadError, {
      module: 'audit_logs',
      code: 'audit_logs.redaction_provider_failed',
    })
  })

  it('dispatches only matching messages entries to the provider on mixed pages', async () => {
    const messaging = {
      loadContext: jest.fn().mockResolvedValue({ allowed: true }),
      redactEntry: jest.fn((entry: ActionLog) => entry),
    }
    const container = {
      hasRegistration: (name: string) => name === 'actionLogRedactionProvider.messages',
      resolve: <Provider>() => messaging as Provider,
    }
    const message = makeEntry({ resourceKind: 'messages.message' })
    const order = makeEntry({ id: 'action-2', resourceKind: 'sales.order' })
    const customer = makeEntry({ id: 'action-3', resourceKind: 'customers.person' })
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

    const result = await redactActionLogEntries(container, mockEm, scope, 'user-1', [message, order, customer])

    expect(result).toEqual([message, order, customer])
    expect(messaging.loadContext).toHaveBeenCalledTimes(1)
    expect(messaging.loadContext).toHaveBeenCalledWith(mockEm, scope, 'user-1', [message])
    expect(messaging.redactEntry).toHaveBeenCalledTimes(1)
  })
})
