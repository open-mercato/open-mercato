import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { createContainer, InjectionMode } from 'awilix'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ACTION_LOG_REDACTORS_DI_KEY,
  registerActionLogRedactor,
  resolveActionLogRedactors,
  redactActionLogEntries,
  requiresAuditPayloadViewer,
  type ActionLogRedactor,
} from '../actionLogRedaction'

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
    const hasRegistration = jest.fn((name: string) => name === 'actionLogRedactionProvider')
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
})

describe('action-log redactors', () => {
  beforeEach(() => {
    reportError.mockClear()
  })

  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

  function containerWith(...redactors: ActionLogRedactor[]) {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    for (const redactor of redactors) registerActionLogRedactor(container, redactor)
    return container
  }

  it('runs registered redactors in order after the built-in redaction', async () => {
    const first: ActionLogRedactor = {
      redact: jest.fn(async (entries) => entries.map((entry) => Object.assign(new ActionLog(), entry, { snapshotAfter: { price: 'masked' } }))),
    }
    const second: ActionLogRedactor = {
      redact: jest.fn(async (entries) => entries.filter((entry) => entry.resourceId !== 'hidden')),
    }
    const container = containerWith(first, second)
    const entries = [
      makeEntry({ resourceKind: 'product', resourceId: 'p-1', snapshotAfter: { price: 10 } }),
      makeEntry({ resourceKind: 'product', resourceId: 'hidden', snapshotAfter: { price: 20 } }),
    ]

    const result = await redactActionLogEntries(container, mockEm, scope, 'user-1', entries)

    expect(result).toHaveLength(1)
    expect(result[0].snapshotAfter).toEqual({ price: 'masked' })
    expect(first.redact).toHaveBeenCalledWith(entries, {
      container,
      em: mockEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      viewerUserId: 'user-1',
    })
    expect(second.redact).toHaveBeenCalledTimes(1)
  })

  it('passes a null tenant for a tenant-less caller', async () => {
    const redactor: ActionLogRedactor = { redact: jest.fn(async (entries) => entries) }
    await redactActionLogEntries(containerWith(redactor), mockEm, { tenantId: '', organizationId: null }, null, [makeEntry({ resourceKind: 'product' })])
    expect(redactor.redact).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ tenantId: null, organizationId: null, viewerUserId: null }))
  })

  it('fails closed with a 500 when a redactor throws', async () => {
    const container = containerWith({ redact: async () => { throw new Error('provider down') } })
    const error = await redactActionLogEntries(container, mockEm, scope, 'user-1', [makeEntry({ resourceKind: 'product', snapshotAfter: { price: 10 } })])
      .catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 500, body: { code: 'ACTION_LOG_REDACTION_FAILED' } })
    expect(JSON.stringify((error as { body: unknown }).body)).not.toContain('provider down')
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'audit_logs.action_log_redactor_failed' }))
  })

  it('fails closed when a redactor returns a non-array result', async () => {
    const container = containerWith({ redact: async () => null as unknown as ActionLog[] })
    await expect(redactActionLogEntries(container, mockEm, scope, 'user-1', [makeEntry({ resourceKind: 'product' })]))
      .rejects.toMatchObject({ status: 500 })
  })

  it('fails closed when the redactor registration cannot be resolved', async () => {
    const container = {
      resolve: () => { throw new Error('broken factory') },
      hasRegistration: (name: string) => name === ACTION_LOG_REDACTORS_DI_KEY,
    }
    await expect(redactActionLogEntries(container, mockEm, scope, 'user-1', [makeEntry({ resourceKind: 'product' })]))
      .rejects.toMatchObject({ status: 500 })
  })

  it('does not call redactors for an empty page', async () => {
    const redactor: ActionLogRedactor = { redact: jest.fn(async (entries) => entries) }
    expect(await redactActionLogEntries(containerWith(redactor), mockEm, scope, 'user-1', [])).toEqual([])
    expect(redactor.redact).not.toHaveBeenCalled()
  })

  it('keeps entries unchanged without redactors', async () => {
    const entries = [makeEntry({ resourceKind: 'product', snapshotAfter: { price: 10 } })]
    const result = await redactActionLogEntries(containerWith(), mockEm, scope, 'user-1', entries)
    expect(result).toEqual(entries)
    expect(result[0]).toBe(entries[0])
  })

  it('registers redactors additively, accepts a single registered redactor and ignores invalid entries', () => {
    const one: ActionLogRedactor = { redact: async (entries) => entries }
    const two: ActionLogRedactor = { redact: async (entries) => entries }
    const container = containerWith(one, two, one)
    expect(resolveActionLogRedactors(container)).toEqual([one, two])
    const single = { resolve: () => one, hasRegistration: () => true }
    expect(resolveActionLogRedactors(single)).toEqual([one])
    const invalid = { resolve: () => [{}, one, null], hasRegistration: () => true }
    expect(resolveActionLogRedactors(invalid)).toEqual([one])
  })
})
