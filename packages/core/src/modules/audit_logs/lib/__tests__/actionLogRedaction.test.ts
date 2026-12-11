import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { redactActionLogEntries, requiresAuditPayloadViewer } from '../actionLogRedaction'

const reportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

const mockEm = {} as unknown as EntityManager

function makeEntry(overrides: Partial<ActionLog>): ActionLog {
  return Object.assign(new ActionLog(), overrides)
}

describe('redactActionLogEntries', () => {
  beforeEach(() => {
    reportError.mockClear()
  })

  it('suppresses protected resource kinds when no provider is registered', async () => {
    const container = {
      resolve: () => {
        throw new Error('AwilixResolutionError: Could not resolve actionLogRedactionProvider')
      },
      hasRegistration: () => false,
    }
    const entries = [
      makeEntry({
        resourceKind: 'customers.interaction',
        snapshotBefore: { foo: 'bar' },
        snapshotAfter: { foo: 'baz' },
        changesJson: { foo: { from: 'bar', to: 'baz' } },
      }),
    ]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: null }, 'user-1', entries)

    expect(result).toEqual([
      { ...entries[0], snapshotBefore: null, snapshotAfter: null, changesJson: null },
    ])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('leaves unprotected resource kinds untouched when no provider is registered', async () => {
    const container = {
      resolve: () => {
        throw new Error('AwilixResolutionError: Could not resolve actionLogRedactionProvider')
      },
      hasRegistration: () => false,
    }
    const entries = [makeEntry({ resourceKind: 'product', snapshotBefore: { name: 'Widget' } })]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: null }, 'user-1', entries)

    expect(result).toEqual(entries)
    expect(result[0]).toBe(entries[0])
  })

  it('removes private address bags and their dotted changes without mutating undo data', async () => {
    const entry = makeEntry({
      resourceKind: 'sales.order',
      snapshotAfter: {
        id: 'order-1',
        addresses: [{ addressLine1: 'Demo street', addressCustomValues: { instructions: 'private note' } }],
      },
      changesJson: {
        'addressCustomValues.shipping.instructions': { from: 'old note', to: 'private note' },
        'shippingAddressSnapshot.city': { from: 'Old city', to: 'New city' },
      },
    })
    const [result] = await redactActionLogEntries(
      { hasRegistration: () => false, resolve: jest.fn() },
      mockEm,
      { tenantId: 'tenant-1', organizationId: null },
      'user-1',
      [entry],
    )

    expect(result.snapshotAfter).toEqual({ id: 'order-1', addresses: [{ addressLine1: 'Demo street' }] })
    expect(result.changesJson).toEqual({ 'shippingAddressSnapshot.city': { from: 'Old city', to: 'New city' } })
    expect(entry.changesJson).toHaveProperty(['addressCustomValues.shipping.instructions'])
  })

  it('does not report when the provider is simply unregistered', async () => {
    const hasRegistration = jest.fn(() => false)
    const resolve = jest.fn()
    const container = { resolve, hasRegistration }
    const entries = [makeEntry({ resourceKind: 'customers.interaction', snapshotBefore: { title: 'Private subject' } })]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: null }, 'user-1', entries)

    expect(resolve).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
    expect(result[0].snapshotBefore).toBeNull()
  })

  it('reports and still suppresses when a registered provider fails to resolve', async () => {
    const hasRegistration = jest.fn(() => true)
    const resolveError = new Error('provider construction failed')
    const resolve = jest.fn(() => {
      throw resolveError
    })
    const container = { resolve, hasRegistration }
    const entries = [makeEntry({ resourceKind: 'customers.interaction', snapshotBefore: { title: 'Private subject' } })]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: null }, 'user-1', entries)

    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(resolveError, expect.objectContaining({ module: 'audit_logs' }))
    expect(result[0].snapshotBefore).toBeNull()
  })

  it('loads the redaction context once and redacts every protected entry through the resolved provider', async () => {
    const loadContext = jest.fn().mockResolvedValue({ viewerUserId: 'user-1', sharedConversations: [], sharedChannelIds: [] })
    const redactEntry = jest.fn((entry: ActionLog) => ({ ...entry, redacted: true }))
    const container = {
      resolve: () => ({ loadContext, redactEntry }),
    }
    const entries = [
      makeEntry({ resourceKind: 'customers.interaction', snapshotBefore: { a: 1 } }),
      makeEntry({ resourceKind: 'customers.interaction', snapshotBefore: { a: 2 } }),
    ]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: 'org-1' }, 'user-1', entries)

    expect(loadContext).toHaveBeenCalledTimes(1)
    expect(loadContext).toHaveBeenCalledWith(mockEm, { tenantId: 'tenant-1', organizationId: 'org-1' }, 'user-1', entries)
    expect(redactEntry).toHaveBeenCalledTimes(2)
    expect(result).toEqual([
      { ...entries[0], redacted: true },
      { ...entries[1], redacted: true },
    ])
  })

  it('does not call the resolved provider for unprotected resource kinds', async () => {
    const loadContext = jest.fn().mockResolvedValue({})
    const redactEntry = jest.fn((entry: ActionLog) => ({ ...entry, redacted: true }))
    const container = {
      resolve: () => ({ loadContext, redactEntry }),
    }
    const entries = [makeEntry({ resourceKind: 'product', snapshotBefore: { name: 'Widget' } })]

    const result = await redactActionLogEntries(container, mockEm, { tenantId: 'tenant-1', organizationId: 'org-1' }, 'user-1', entries)

    expect(redactEntry).not.toHaveBeenCalled()
    expect(result).toEqual(entries)
  })
})

it('dispatches mixed history to independent providers and suppresses a missing provider’s rows', async () => {
  const crm = {
    loadContext: jest.fn().mockResolvedValue({}),
    redactEntry: jest.fn((entry: ActionLog) => entry),
  }
  const messaging = {
    loadContext: jest.fn().mockResolvedValue({}),
    redactEntry: jest.fn((entry: ActionLog) => entry),
  }
  const providers: Record<string, unknown> = {
    actionLogRedactionProvider: crm,
    'actionLogRedactionProvider.messages': messaging,
  }
  const container = {
    resolve: <Provider>(name: string) => providers[name] as Provider,
    hasRegistration: (name: string) => Object.hasOwn(providers, name),
  }
  const message = makeEntry({ resourceKind: 'messages.message', snapshotAfter: { body: 'private' } })
  const interaction = makeEntry({ resourceKind: 'customers.interaction' })
  const other = makeEntry({ resourceKind: 'sales.order' })
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const entries = [message, other, interaction]

  await expect(redactActionLogEntries(container, mockEm, scope, 'user-1', entries)).resolves.toEqual(entries)
  expect(crm.loadContext).toHaveBeenCalledWith(mockEm, scope, 'user-1', [interaction])
  expect(messaging.loadContext).toHaveBeenCalledWith(mockEm, scope, 'user-1', [message])

  delete providers['actionLogRedactionProvider.messages']
  const result = await redactActionLogEntries(container, mockEm, scope, 'user-1', entries)
  expect(result).toEqual([
    { ...message, snapshotBefore: null, snapshotAfter: null, changesJson: null },
    other,
    interaction,
  ])
  expect(message.snapshotAfter).toEqual({ body: 'private' })
})

it('treats bare messages resourceKind as viewer-restricted and suppresses it when the provider is absent', async () => {
  expect(requiresAuditPayloadViewer('messages')).toBe(true)
  expect(requiresAuditPayloadViewer('messages.message')).toBe(true)
  expect(requiresAuditPayloadViewer('messages_other')).toBe(false)

  const container = {
    resolve: () => {
      throw new Error('missing provider')
    },
    hasRegistration: () => false,
  }
  const bareMessage = makeEntry({
    resourceKind: 'messages',
    snapshotBefore: { subject: 'Confidential' },
    snapshotAfter: { body: 'Internal content' },
    changesJson: { body: { from: null, to: 'Internal content' } },
  })
  const result = await redactActionLogEntries(
    container,
    mockEm,
    { tenantId: 'tenant-1', organizationId: 'org-1' },
    'user-1',
    [bareMessage],
  )
  expect(result).toEqual([
    { ...bareMessage, snapshotBefore: null, snapshotAfter: null, changesJson: null },
  ])
})
