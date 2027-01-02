import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CalendarConnection, CalendarEventLink } from '../../data/entities'
import '../event-link'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const ADMIN_ID = '44444444-4444-4444-8444-444444444444'
const CONN_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_CONN_ID = '66666666-6666-4666-8666-666666666666'
const LINK_ID = '77777777-7777-4777-8777-777777777777'
const INTERACTION_ID = '88888888-8888-4888-8888-888888888888'

function createEm(store: {
  connections: CalendarConnection[]
  links?: CalendarEventLink[]
}) {
  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CalendarConnection) {
        return store.connections.find(
          (conn) => conn.id === where.id && conn.tenantId === where.tenantId,
        ) ?? null
      }
      if (entity === CalendarEventLink) {
        return (store.links ?? []).find(
          (link) => link.id === where.id && link.tenantId === where.tenantId,
        ) ?? null
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CalendarConnection) {
        const ids = (where.id as { $in?: string[] } | undefined)?.$in
        return store.connections.filter(
          (conn) => conn.tenantId === where.tenantId && (!ids || ids.includes(conn.id)),
        )
      }
      return []
    }),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeCtx(
  em: ReturnType<typeof createEm>,
  authOverrides?: Partial<NonNullable<CommandRuntimeContext['auth']>> | null,
): CommandRuntimeContext {
  return {
    container: {
      resolve: (key: string) => {
        if (key === 'em') return em
        return undefined
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: authOverrides === null
      ? null
      : {
          sub: OWNER_ID,
          tenantId: TENANT_ID,
          orgId: ORG_ID,
          roles: ['admin'],
          ...authOverrides,
        },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
}

describe('calendar_sync.event_link.update authorizeReplay', () => {
  const handler = commandRegistry.get('calendar_sync.event_link.update')!

  function makeFixtures() {
    const ownerConn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: OWNER_ID,
    })
    const adminConn = Object.assign(new CalendarConnection(), {
      id: OTHER_CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ADMIN_ID,
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: LINK_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionId: INTERACTION_ID,
      connection: ownerConn,
    })
    const logEntry = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: OWNER_ID,
      resourceId: LINK_ID,
      commandPayload: {
        undo: {
          before: null,
          after: {
            id: LINK_ID,
            interactionId: INTERACTION_ID,
            connectionId: CONN_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            pushEnabled: true,
            conferenceRequested: false,
            notifyAttendees: true,
          },
        },
      },
    }
    return { ownerConn, adminConn, link, logEntry }
  }

  it('allows the connection owner to undo and redo', async () => {
    const { ownerConn, link, logEntry } = makeFixtures()
    const em = createEm({ connections: [ownerConn], links: [link] })
    const ownerCtx = makeCtx(em, { sub: OWNER_ID })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: ownerCtx,
        logEntry,
      }),
    ).resolves.toBeUndefined()

    await expect(
      handler.authorizeReplay!({
        operation: 'redo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: ownerCtx,
        logEntry,
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects another user or admin with 403 on undo and redo', async () => {
    const { ownerConn, adminConn, link, logEntry } = makeFixtures()
    const em = createEm({ connections: [ownerConn, adminConn], links: [link] })
    const adminCtx = makeCtx(em, { sub: ADMIN_ID })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: adminCtx,
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: adminCtx,
        logEntry: { ...logEntry, actorUserId: null },
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'redo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: adminCtx,
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'redo',
        input: { interactionId: INTERACTION_ID, connectionId: OTHER_CONN_ID, pushEnabled: true },
        ctx: makeCtx(em, { sub: OWNER_ID }),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed with 403 on missing auth, API key, cross-tenant, or unresolvable owner', async () => {
    const { ownerConn, link, logEntry } = makeFixtures()
    const em = createEm({ connections: [ownerConn], links: [link] })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: makeCtx(em, null),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: makeCtx(em, { sub: OWNER_ID, isApiKey: true }),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: makeCtx(em, { sub: OWNER_ID, tenantId: OTHER_TENANT_ID }),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const emptyEm = createEm({ connections: [], links: [] })
    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        ctx: makeCtx(emptyEm, { sub: OWNER_ID }),
        logEntry: { tenantId: TENANT_ID, organizationId: ORG_ID, actorUserId: null, resourceId: null, commandPayload: {} },
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
