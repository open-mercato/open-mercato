import { commandRegistry } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  calendarConnectionRunSchema,
  calendarConnectionUpdateSchema,
  calendarEventLinkUpdateSchema,
  calendarExternalEventPromoteSchema,
  calendarSetupRetrySchema,
  calendarSyncSettingsUpdateSchema,
} from '../../data/validators'
import { CalendarConnection, CalendarSyncSettings } from '../../data/entities'
import '../connection'
import '../settings'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CONN_ID = '44444444-4444-4444-8444-444444444444'

function createEm(store: {
  connection?: CalendarConnection | null
  settings?: CalendarSyncSettings | null
}) {
  const em: Record<string, jest.Mock> = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === CalendarConnection) return store.connection ?? null
      if (entity === CalendarSyncSettings) return store.settings ?? null
      return null
    }),
    find: jest.fn(async (entity: unknown) => {
      if (entity === CalendarConnection) return store.connection ? [store.connection] : []
      if (entity === CalendarSyncSettings) return store.settings ? [store.settings] : []
      return []
    }),
    create: jest.fn((entity: new () => Record<string, unknown>, data: Record<string, unknown>) => {
      const obj = Object.assign(new entity(), data)
      if (!obj.id) obj.id = '55555555-5555-4555-8555-555555555555'
      if (!obj.createdAt) obj.createdAt = new Date('2026-12-01T00:00:00Z')
      if (!obj.updatedAt) obj.updatedAt = new Date('2026-12-01T00:00:00Z')
      if (entity === CalendarSyncSettings) store.settings = obj as unknown as CalendarSyncSettings
      return obj
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => {}),
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeCtx(
  em: ReturnType<typeof createEm>,
  options?: { expectedUpdatedAt?: string; catalogBehavior?: unknown },
): CommandRuntimeContext {
  return {
    container: {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (key === 'calendarEventTypeCatalogService') {
          if (options?.catalogBehavior !== undefined) {
            return {
              resolveBehavior: jest.fn(async () => options.catalogBehavior),
            }
          }
          if (opts?.allowUnregistered) return undefined
        }
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unmocked dep ${key}`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['admin'],
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: options?.expectedUpdatedAt
      ? new Request('http://localhost/api/calendar_sync/test', {
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: options.expectedUpdatedAt },
        })
      : undefined,
  }
}

it.each([
  [calendarConnectionUpdateSchema, { id: CONN_ID, shareEventDetails: true }],
  [calendarConnectionRunSchema, { id: CONN_ID, mode: 'incremental' }],
  [calendarSetupRetrySchema, { channelId: CONN_ID }],
  [calendarSyncSettingsUpdateSchema, { autoCreateEnabled: true, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 20 }],
  [calendarExternalEventPromoteSchema, { externalEventId: CONN_ID }],
  [calendarEventLinkUpdateSchema, { interactionId: CONN_ID, connectionId: CONN_ID, pushEnabled: true }],
])('accepts legacy extra fields and strips them before mutation (%#)', (schema, payload) => {
  expect(schema.parse({
    ...payload, clientRequestId: 'legacy', tenantId: CONN_ID, organizationId: CONN_ID, userId: CONN_ID,
  })).toEqual(payload)
})

describe('calendarSyncSettingsUpdateSchema', () => {
  it('normalizes and deduplicates domains', () => {
    const parsed = calendarSyncSettingsUpdateSchema.parse({
      autoCreateEnabled: true,
      autoCreateExcludedDomains: ['Example.COM', 'example.com', 'sub.acme.io'],
      autoCreateMaxAttendees: 15,
    })
    expect(parsed.autoCreateExcludedDomains).toEqual(['example.com', 'sub.acme.io'])
    expect(parsed.autoCreateMaxAttendees).toBe(15)
  })

  it('rejects invalid domain entries and out-of-range attendee cap', () => {
    expect(() =>
      calendarSyncSettingsUpdateSchema.parse({
        autoCreateEnabled: true,
        autoCreateExcludedDomains: ['not a domain'],
        autoCreateMaxAttendees: 15,
      }),
    ).toThrow()
    expect(() =>
      calendarSyncSettingsUpdateSchema.parse({
        autoCreateEnabled: true,
        autoCreateExcludedDomains: [],
        autoCreateMaxAttendees: 0,
      }),
    ).toThrow()
    expect(() =>
      calendarSyncSettingsUpdateSchema.parse({
        autoCreateEnabled: true,
        autoCreateExcludedDomains: [],
        autoCreateMaxAttendees: 101,
      }),
    ).toThrow()
  })
})

describe('calendar_sync.connection.update command', () => {
  const handler = commandRegistry.get('calendar_sync.connection.update')!

  it('updates connection settings and restores previous state on undo', async () => {
    const conn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      shareEventDetails: false,
      importInteractionType: 'meeting',
      pushDefaultEnabled: false,
      notifyAttendeesDefault: false,
      settingsUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    })
    const em = createEm({ connection: conn })
    const ctx = makeCtx(em, {
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
      catalogBehavior: { baseKind: 'meeting' },
    })

    const prepared = await handler.prepare!({ id: CONN_ID }, ctx)
    const result = (await handler.execute(
      {
        id: CONN_ID,
        shareEventDetails: true,
        importInteractionType: 'call',
        pushDefaultEnabled: true,
        notifyAttendeesDefault: true,
      },
      ctx,
    )) as { id: string }

    expect(result.id).toBe(CONN_ID)
    expect(conn.shareEventDetails).toBe(true)
    expect(conn.importInteractionType).toBe('call')
    expect(conn.pushDefaultEnabled).toBe(true)
    expect(conn.notifyAttendeesDefault).toBe(true)

    await handler.undo!({
      input: { id: CONN_ID },
      ctx,
      logEntry: { commandPayload: { __redoInput: {}, undo: { before: prepared?.before } } },
    })

    expect(conn.shareEventDetails).toBe(false)
    expect(conn.importInteractionType).toBe('meeting')
    expect(conn.pushDefaultEnabled).toBe(false)
    expect(conn.notifyAttendeesDefault).toBe(false)
  })

  it('rejects unknown activity type when calendar event type catalog returns null', async () => {
    const conn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      importInteractionType: 'meeting',
      settingsUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    })
    const em = createEm({ connection: conn })
    const ctx = makeCtx(em, {
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
      catalogBehavior: null,
    })

    await expect(
      handler.execute({ id: CONN_ID, importInteractionType: 'invalid_type' }, ctx),
    ).rejects.toBeInstanceOf(CrudHttpError)
  })

  it('authorizes owner replay and rejects another user or admin with 403 on undo and redo', async () => {
    const ADMIN_ID = '77777777-7777-4777-8777-777777777777'
    const conn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      shareEventDetails: false,
      importInteractionType: 'meeting',
      pushDefaultEnabled: false,
      notifyAttendeesDefault: false,
      settingsUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    })
    const em = createEm({ connection: conn })
    const ownerCtx = makeCtx(em)
    const adminCtx: CommandRuntimeContext = {
      ...makeCtx(em),
      auth: { sub: ADMIN_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
    }
    const logEntry = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      resourceId: CONN_ID,
      commandPayload: {
        undo: {
          before: {
            id: CONN_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            userId: USER_ID,
            shareEventDetails: true,
            importInteractionType: 'meeting',
            pushDefaultEnabled: false,
            notifyAttendeesDefault: false,
          },
        },
      },
    }

    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: { id: CONN_ID }, ctx: ownerCtx, logEntry }),
    ).resolves.toBeUndefined()
    await expect(
      handler.authorizeReplay!({ operation: 'redo', input: { id: CONN_ID }, ctx: ownerCtx, logEntry }),
    ).resolves.toBeUndefined()

    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: { id: CONN_ID }, ctx: adminCtx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { id: CONN_ID },
        ctx: adminCtx,
        logEntry: { ...logEntry, actorUserId: null },
      }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      handler.authorizeReplay!({ operation: 'redo', input: { id: CONN_ID }, ctx: adminCtx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { id: CONN_ID },
        ctx: { ...ownerCtx, auth: { ...ownerCtx.auth!, isApiKey: true } },
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})

describe('calendar_sync.settings.update command', () => {
  const handler = commandRegistry.get('calendar_sync.settings.update')!

  it('upserts settings, reports turnedAutoCreateOn, and supports undo', async () => {
    const store: { settings: CalendarSyncSettings | null } = { settings: null }
    const em = createEm(store)
    const ctx = makeCtx(em)

    const prepared1 = await handler.prepare!({}, ctx)
    const res1 = (await handler.execute(
      {
        autoCreateEnabled: true,
        autoCreateExcludedDomains: ['acme.com', 'partner.com'],
        autoCreateMaxAttendees: 12,
      },
      ctx,
    )) as { turnedAutoCreateOn: boolean; autoCreateEnabled: boolean; autoCreateExcludedDomains: string[] }

    expect(res1.turnedAutoCreateOn).toBe(true)
    expect(res1.autoCreateEnabled).toBe(true)
    expect(res1.autoCreateExcludedDomains).toEqual(['acme.com', 'partner.com'])

    const prepared2 = await handler.prepare!({}, ctx)
    const res2 = (await handler.execute(
      {
        autoCreateEnabled: true,
        autoCreateExcludedDomains: ['acme.com'],
        autoCreateMaxAttendees: 12,
      },
      ctx,
    )) as { turnedAutoCreateOn: boolean }
    expect(res2.turnedAutoCreateOn).toBe(false)

    await handler.undo!({
      input: {},
      ctx,
      logEntry: { commandPayload: { __redoInput: {}, undo: { before: prepared2?.before } } },
    })
    expect(store.settings?.autoCreateExcludedDomains).toEqual(['acme.com', 'partner.com'])

    await handler.undo!({
      input: {},
      ctx,
      logEntry: { commandPayload: { __redoInput: {}, undo: { before: prepared1?.before } } },
    })
    expect(store.settings?.autoCreateEnabled).toBe(false)
  })

  it('rejects a second first save without mutating the winning settings', async () => {
    const store: { settings: CalendarSyncSettings | null } = { settings: null }
    const em = createEm(store)
    const expectedUpdatedAt = OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
    const input = { autoCreateEnabled: true, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 20 }
    await handler.execute(input, makeCtx(em, { expectedUpdatedAt }))
    await expect(handler.execute({ ...input, autoCreateEnabled: false }, makeCtx(em, { expectedUpdatedAt })))
      .rejects.toMatchObject({
        status: 409,
        body: { code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt: store.settings?.updatedAt.toISOString() },
      })
    expect(store.settings).toMatchObject(input)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('reports the winning version when simultaneous first inserts collide', async () => {
    const em = createEm({})
    const expectedUpdatedAt = OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
    const updatedAt = new Date('2026-12-01T10:00:00.000Z')
    em.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ updatedAt })
    em.flush.mockRejectedValueOnce({ code: '23505', constraint: 'calendar_sync_settings_scope_uq' })
    const input = { autoCreateEnabled: true, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 20 }
    await expect(handler.execute(input, makeCtx(em, { expectedUpdatedAt }))).rejects.toMatchObject({
      status: 409,
      body: { code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt: updatedAt.toISOString() },
    })
  })

  it('preserves the conflict and reports no raw error when the winning row cannot be read', async () => {
    const em = createEm({})
    const expectedUpdatedAt = OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
    em.findOne.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('[internal] sensitive driver context'))
    em.flush.mockRejectedValueOnce({ code: '23505', constraint: 'calendar_sync_settings_scope_uq' })
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      const input = { autoCreateEnabled: true, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 20 }
      await expect(handler.execute(input, makeCtx(em, { expectedUpdatedAt }))).rejects.toMatchObject({
        status: 409,
        body: { code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt: expectedUpdatedAt },
      })
      expect(report).toHaveBeenCalledWith(new Error('[internal] Calendar settings conflict lookup failed'), {
        module: 'calendar_sync',
        code: 'calendar_sync.settings_conflict_lookup_failed',
      })
    } finally {
      unregister()
    }
  })

  it('rejects stale optimistic lock on update', async () => {
    const existing = Object.assign(new CalendarSyncSettings(), {
      id: '66666666-6666-4666-8666-666666666666',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      autoCreateEnabled: false,
      autoCreateExcludedDomains: [],
      autoCreateMaxAttendees: 10,
      updatedAt: new Date('2026-12-01T12:00:00.000Z'),
    })
    const em = createEm({ settings: existing })
    const ctx = makeCtx(em, { expectedUpdatedAt: '2026-12-01T10:00:00.000Z' })

    await expect(
      handler.execute(
        {
          autoCreateEnabled: true,
          autoCreateExcludedDomains: [],
          autoCreateMaxAttendees: 15,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe('calendar command organization scope', () => {
  it.each([
    { filterIds: [], selectedId: null },
    { allowedIds: [] },
    { selectionRejected: true },
    { selectedId: null, filterIds: [CONN_ID] },
  ])('does not recover the JWT organization after a denied selection %j', async denied => {
    const em = createEm({})
    const ctx = makeCtx(em)
    ctx.organizationScope = { ...ctx.organizationScope!, ...denied }
    const handler = commandRegistry.get('calendar_sync.connection.update')!
    await expect(handler.prepare!({ id: CONN_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
