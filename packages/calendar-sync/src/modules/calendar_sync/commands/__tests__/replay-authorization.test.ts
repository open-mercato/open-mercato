/** @jest-environment node */

import { updateConnectionCommand } from '../connection'
import updateEventLinkCommand from '../event-link'
import promoteCommand from '../promote'
import { updateSettingsCommand } from '../settings'

import {
  evaluateCommandReplayAuthorization,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands/replay-authorization'
import type {
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
} from '../../data/entities'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const OWNER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666'
const CONN_ID = '77777777-7777-4777-8777-777777777777'
const LINK_ID = '88888888-8888-4888-8888-888888888888'
const INTERACTION_ID = '99999999-9999-4999-8999-999999999999'
const EXTERNAL_EVENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SETTINGS_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

interface MockStore {
  connection?: Record<string, unknown> | null
  eventLink?: Record<string, unknown> | null
  eventLinks?: Array<Record<string, unknown>>
  externalEvent?: Record<string, unknown> | null
}

function matchesEventLink(record: Record<string, unknown>, where?: Record<string, unknown>): boolean {
  if (where?.id && record.id !== where.id) return false
  if (where?.interactionId && record.interactionId !== where.interactionId) return false
  if (where?.tenantId && record.tenantId !== where.tenantId) return false
  if (where?.organizationId && record.organizationId !== where.organizationId) return false
  if (where?.isPrimary !== undefined && record.isPrimary !== where.isPrimary) return false
  if (where?.deletedAt === null && record.deletedAt != null) return false
  return true
}

function createMockEm(store: MockStore = {}) {
  const allEventLinks = () =>
    store.eventLinks ?? (store.eventLink ? [store.eventLink] : [])
  return {
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === CalendarConnection) {
        if (!store.connection) return null
        if (where?.id && store.connection.id !== where.id) return null
        if (where?.tenantId && store.connection.tenantId !== where.tenantId) return null
        if (where?.organizationId && store.connection.organizationId !== where.organizationId) return null
        if (where?.deletedAt === null && store.connection.deletedAt != null) return null
        return store.connection
      }
      if (entity === CalendarEventLink) {
        return allEventLinks().find((link) => matchesEventLink(link, where)) ?? null
      }
      if (entity === CalendarExternalEvent) {
        if (!store.externalEvent) return null
        if (where?.id && store.externalEvent.id !== where.id) return null
        if (where?.tenantId && store.externalEvent.tenantId !== where.tenantId) return null
        if (where?.organizationId && store.externalEvent.organizationId !== where.organizationId) return null
        if (where?.deletedAt === null && store.externalEvent.deletedAt != null) return null
        return store.externalEvent
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === CalendarEventLink) {
        return allEventLinks().filter((link) => matchesEventLink(link, where))
      }
      return []
    }),
  }
}

function createRbacService(grantedFeatures: string[] = []): ReplayRbacService {
  const granted = new Set(grantedFeatures)
  const hasAll = (required: readonly string[]) =>
    required.every((f) => granted.has(f) || granted.has('*'))
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _userId, required) => hasAll(required)),
    userHasAllFeatures: jest.fn(async (_userId, required) => hasAll(required)),
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em, _userId, required) => ({
      unrestricted: hasAll(required),
      filterOrganizationIds: () => [ORG_A],
    })),
    loadAclWithEntityManager: jest.fn(async () => ({
      isSuperAdmin: false,
      features: [...granted],
      organizations: [ORG_A],
    })),
  }
}

function createCtx(options: {
  userId?: string
  tenantId?: string | null
  orgId?: string | null
  selectedId?: string | null
  allowedIds?: string[] | null
  filterIds?: string[] | null
  selectionRejected?: boolean
  isSuperAdmin?: boolean
  em?: ReturnType<typeof createMockEm>
  rbacService?: ReplayRbacService
}): CommandRuntimeContext {
  const em = options.em ?? createMockEm()
  const rbac = options.rbacService ?? createRbacService(['*'])
  const tenantId = options.tenantId !== undefined ? options.tenantId : TENANT_A
  const orgId = options.orgId !== undefined ? options.orgId : ORG_A
  const selectedId = options.selectedId !== undefined ? options.selectedId : orgId
  const allowedIds = options.allowedIds !== undefined ? options.allowedIds : (orgId ? [orgId] : null)
  const filterIds = options.filterIds !== undefined ? options.filterIds : (selectedId ? [selectedId] : null)
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        throw new Error(`Unregistered: ${name}`)
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: options.userId ?? OWNER_ID,
      tenantId,
      orgId,
      ...(options.isSuperAdmin !== undefined ? { isSuperAdmin: options.isSuperAdmin } : {}),
    },
    organizationScope: {
      tenantId,
      selectedId,
      filterIds,
      allowedIds,
      ...(options.selectionRejected !== undefined ? { selectionRejected: options.selectionRejected } : {}),
    },
    selectedOrganizationId: selectedId,
    organizationIds: filterIds,
    transactionalEm: em as never,
  }
}

describe('calendar_sync replay authorization (#13937)', () => {
  describe('calendar_sync.connection.update', () => {
    const handler = updateConnectionCommand

    it('enforces calendar_sync.connect, connection ownership, and scope on undo, redo', async () => {
      const em = createMockEm({
        connection: {
          id: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          deletedAt: null,
        },
      })
      const redoInput = { id: CONN_ID, shareEventDetails: true }
      const logEntry: CommandUndoLogEntry = {
        resourceId: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            before: {
              id: CONN_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              userId: OWNER_ID,
              shareEventDetails: false,
              importInteractionType: 'meeting',
              pushDefaultEnabled: false,
              notifyAttendeesDefault: false,
            },
          },
          __redoInput: redoInput,
        },
      }

      const ownerCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(['calendar_sync.connect']) })
      const noFeatureCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(['calendar_sync.view']) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService(['calendar_sync.connect']) })
      const wrongOrgCtx = createCtx({ userId: OWNER_ID, orgId: ORG_B, allowedIds: [ORG_B], em, rbacService: createRbacService(['calendar_sync.connect']) })
      const wrongTenantCtx = createCtx({ userId: OWNER_ID, tenantId: TENANT_B, em, rbacService: createRbacService(['calendar_sync.connect']) })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: noFeatureCtx, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'redo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()

      // Non-owner blocked
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // Cross-org and cross-tenant blocked
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: wrongTenantCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('calendar_sync.event_link.update', () => {
    const handler = updateEventLinkCommand

    it('stamps tenantId and organizationId in buildLog', async () => {
      const ctx = createCtx({ userId: OWNER_ID })
      const meta = await handler.buildLog!({
        input: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        result: {
          id: LINK_ID,
          connectionId: CONN_ID,
          pushEnabled: true,
          conferenceRequested: false,
          notifyAttendees: false,
          updatedAt: '2026-12-26T00:00:00.000Z',
          queuedOutbound: true,
        },
        ctx,
        snapshots: { before: null },
      })
      expect(meta).toMatchObject({
        tenantId: TENANT_A,
        organizationId: ORG_A,
        resourceId: LINK_ID,
      })
    })

    it('requires calendar_sync.connect + customers.interactions.manage and connection ownership on undo, redo', async () => {
      const em = createMockEm({
        connection: {
          id: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          deletedAt: null,
        },
      })
      const redoInput = { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true }
      const logEntry: CommandUndoLogEntry = {
        resourceId: LINK_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            before: null,
            after: {
              id: LINK_ID,
              interactionId: INTERACTION_ID,
              connectionId: CONN_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              pushEnabled: true,
              conferenceRequested: false,
              notifyAttendees: false,
            },
          },
          __redoInput: redoInput,
        },
      }

      const ownerCtx = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService(['calendar_sync.connect', 'customers.interactions.manage']),
      })
      const missingManageCtx = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService(['calendar_sync.connect']),
      })
      const otherCtx = createCtx({
        userId: OTHER_USER_ID,
        em,
        rbacService: createRbacService(['calendar_sync.connect', 'customers.interactions.manage']),
      })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: missingManageCtx, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('calendar_sync.external_event.promote', () => {
    const handler = promoteCommand

    it('stamps tenantId and organizationId in buildLog', async () => {
      const ctx = createCtx({ userId: OWNER_ID })
      const meta = await handler.buildLog!({
        input: { externalEventId: EXTERNAL_EVENT_ID },
        result: { interactionId: INTERACTION_ID, created: true },
        ctx,
        snapshots: {},
      })
      expect(meta).toMatchObject({
        tenantId: TENANT_A,
        organizationId: ORG_A,
        resourceId: INTERACTION_ID,
      })
    })

    it('enforces owner or non-redacted visibility (isExternalEventRedactedForViewer) on undo, redo', async () => {
      const redoInput = { externalEventId: EXTERNAL_EVENT_ID }
      const logEntry: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            after: {
              interactionId: INTERACTION_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              created: true,
            },
          },
          __redoInput: redoInput,
        },
      }
      const features = ['calendar_sync.view', 'customers.interactions.manage']

      // 1. Private event -> owner allowed, non-owner denied even if shareEventDetails=true
      const privateConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: OWNER_ID,
        shareEventDetails: true,
        deletedAt: null,
      }
      const privateEm = createMockEm({
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: true,
          deletedAt: null,
        },
        connection: privateConn,
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: true,
          deletedAt: null,
          connection: privateConn,
        },
      })
      const ownerPrivateCtx = createCtx({ userId: OWNER_ID, em: privateEm, rbacService: createRbacService(features) })
      const otherPrivateCtx = createCtx({ userId: OTHER_USER_ID, em: privateEm, rbacService: createRbacService(features) })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerPrivateCtx, em: privateEm })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerPrivateCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerPrivateCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherPrivateCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherPrivateCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // 2. Non-private event with shareEventDetails=false -> non-owner denied (redacted)
      const unsharedConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: OWNER_ID,
        shareEventDetails: false,
        deletedAt: null,
      }
      const unsharedEm = createMockEm({
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
          deletedAt: null,
        },
        connection: unsharedConn,
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: false,
          deletedAt: null,
          connection: unsharedConn,
        },
      })
      const otherUnsharedCtx = createCtx({ userId: OTHER_USER_ID, em: unsharedEm, rbacService: createRbacService(features) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherUnsharedCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // 3. Non-private event with shareEventDetails=true -> non-owner with features allowed
      const sharedConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: OWNER_ID,
        shareEventDetails: true,
        deletedAt: null,
      }
      const sharedEm = createMockEm({
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
          deletedAt: null,
        },
        connection: sharedConn,
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: false,
          deletedAt: null,
          connection: sharedConn,
        },
      })
      const otherSharedCtx = createCtx({ userId: OTHER_USER_ID, em: sharedEm, rbacService: createRbacService(features) })
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: otherSharedCtx, em: sharedEm })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherSharedCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherSharedCtx, logEntry })).resolves.toBeUndefined()

      // 4. Undo fallback via CalendarEventLink when CalendarExternalEvent is absent
      const linkFallbackEm = createMockEm({
        externalEvent: null,
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: false,
          deletedAt: null,
          connection: {
            id: CONN_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            userId: OWNER_ID,
            shareEventDetails: false,
            deletedAt: null,
          },
        },
      })
      const ownerFallbackCtx = createCtx({ userId: OWNER_ID, em: linkFallbackEm, rbacService: createRbacService(features) })
      const otherFallbackCtx = createCtx({ userId: OTHER_USER_ID, em: linkFallbackEm, rbacService: createRbacService(features) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerFallbackCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherFallbackCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // 5. Legacy multi-attendee fallback denies non-owner if ANY sibling link is redacted
      const multiLinkEm = {
        findOne: jest.fn(async () => null),
        find: jest.fn(async () => [
          {
            id: LINK_ID,
            interactionId: INTERACTION_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            isPrivate: false,
            deletedAt: null,
            connection: {
              id: CONN_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              userId: OTHER_USER_ID,
              shareEventDetails: true,
              deletedAt: null,
            },
          },
          {
            id: '99999999-9999-4999-8999-999999999999',
            interactionId: INTERACTION_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            isPrivate: true,
            deletedAt: null,
            connection: {
              id: '88888888-8888-4888-8888-888888888888',
              tenantId: TENANT_A,
              organizationId: ORG_A,
              userId: OWNER_ID,
              shareEventDetails: false,
              deletedAt: null,
            },
          },
        ]),
      } as never
      const otherMultiCtx = createCtx({ userId: OTHER_USER_ID, em: multiLinkEm, rbacService: createRbacService(features) })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherMultiCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('authorizes undo against live CalendarEventLink rows even when CalendarExternalEvent is soft-deleted with isPrivate=false', async () => {
      const features = ['calendar_sync.view', 'customers.interactions.manage']
      const sharedConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: OWNER_ID,
        shareEventDetails: true,
        deletedAt: null,
      }
      const em = createMockEm({
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
          deletedAt: new Date('2026-12-27T00:00:00.000Z'),
        },
        connection: sharedConn,
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: true,
          deletedAt: null,
          connection: sharedConn,
        },
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            after: {
              interactionId: INTERACTION_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              created: true,
              primaryLinkId: LINK_ID,
            },
          },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }
      const ownerCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(features) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService(features) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
    })

    it('checks all sibling CalendarEventLink rows on created=true undo even when primaryLinkId is set', async () => {
      const features = ['calendar_sync.view', 'customers.interactions.manage']
      const SIBLING_LINK_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      const SIBLING_CONN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
      const em = createMockEm({
        eventLinks: [
          {
            id: LINK_ID,
            interactionId: INTERACTION_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            isPrimary: true,
            isPrivate: false,
            deletedAt: null,
            connection: {
              id: CONN_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              userId: OTHER_USER_ID,
              shareEventDetails: true,
              deletedAt: null,
            },
          },
          {
            id: SIBLING_LINK_ID,
            interactionId: INTERACTION_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            isPrimary: false,
            isPrivate: true,
            deletedAt: null,
            connection: {
              id: SIBLING_CONN_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              userId: OWNER_ID,
              shareEventDetails: false,
              deletedAt: null,
            },
          },
        ],
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OTHER_USER_ID,
        commandPayload: {
          undo: {
            after: {
              interactionId: INTERACTION_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              created: true,
              primaryLinkId: LINK_ID,
            },
          },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService(features) })

      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('rejects non-owner redo when live CalendarExternalEvent has populated link.isPrivate=true', async () => {
      const features = ['calendar_sync.view', 'customers.interactions.manage']
      const sharedConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: OWNER_ID,
        shareEventDetails: true,
        deletedAt: null,
      }
      const em = createMockEm({
        connection: sharedConn,
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
          deletedAt: null,
          link: {
            id: LINK_ID,
            isPrivate: true,
            deletedAt: null,
          },
        },
      })
      const redoInput = { externalEventId: EXTERNAL_EVENT_ID }
      const logEntry: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            after: {
              interactionId: INTERACTION_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              created: true,
            },
          },
          __redoInput: redoInput,
        },
      }
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService(features) })
      const ownerCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(features) })

      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
    })
  })

  describe('calendar_sync.settings.update', () => {
    const handler = updateSettingsCommand

    it('requires calendar_sync.configure and enforces tenant/org scope on undo and redo', async () => {
      const redoInput = {
        autoCreateEnabled: true,
        autoCreateExcludedDomains: [],
        autoCreateMaxAttendees: 15,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: SETTINGS_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            before: {
              id: SETTINGS_ID,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              autoCreateEnabled: false,
              autoCreateExcludedDomains: [],
              autoCreateMaxAttendees: 15,
            },
          },
          __redoInput: redoInput,
        },
      }

      const em = createMockEm()
      const configureCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(['calendar_sync.configure']) })
      const noFeatureCtx = createCtx({ userId: OWNER_ID, em, rbacService: createRbacService(['calendar_sync.view']) })
      const wrongOrgCtx = createCtx({ userId: OWNER_ID, orgId: ORG_B, allowedIds: [ORG_B], em, rbacService: createRbacService(['calendar_sync.configure']) })
      const wrongTenantCtx = createCtx({ userId: OWNER_ID, tenantId: TENANT_B, em, rbacService: createRbacService(['calendar_sync.configure']) })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: noFeatureCtx, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: configureCtx, em })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: configureCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: configureCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: wrongTenantCtx, logEntry })).rejects.toMatchObject({ status: 404 })
    })

    it.each([
      { label: 'selected organization', orgId: ORG_A, tenantId: TENANT_A, undoAllowed: true, redoAllowed: true },
      { label: 'visible child organization that is not selected', orgId: ORG_B, tenantId: TENANT_A, undoAllowed: true, redoAllowed: false },
      { label: 'organization outside the scope', orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', tenantId: TENANT_A, undoAllowed: false, redoAllowed: false },
      { label: 'foreign tenant', orgId: ORG_A, tenantId: TENANT_B, undoAllowed: false, redoAllowed: false },
    ])('enforces selected/child/out-of-scope organization and tenant checks: $label', async ({ orgId, tenantId, undoAllowed, redoAllowed }) => {
      const settings = { autoCreateEnabled: false, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 15 }
      const snapshot = { id: SETTINGS_ID, tenantId, organizationId: orgId, ...settings }
      const logEntry: CommandUndoLogEntry = {
        resourceId: SETTINGS_ID,
        tenantId,
        organizationId: orgId,
        actorUserId: OWNER_ID,
        commandPayload: { undo: { before: snapshot, after: snapshot }, __redoInput: settings },
      }
      const em = createMockEm()
      const ctx = createCtx({ em, rbacService: createRbacService(['calendar_sync.configure']) })
      ctx.organizationScope = { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] }
      ctx.organizationIds = [ORG_A, ORG_B]

      for (const [operation, allowed] of [['undo', undoAllowed], ['redo', redoAllowed]] as const) {
        const enforced = await Promise.resolve(handler.authorizeReplay!({ operation, input: settings, ctx, logEntry }))
          .then(() => true, (err: { status?: number }) => {
            expect([403, 404]).toContain(err.status)
            return false
          })
        expect(enforced).toBe(allowed)
      }
    })
  })

  describe('multi-org selectedId !== home orgId, superadmin, and soft-deleted/interactionId guards', () => {
    it('follows selectedId (ORG_B) rather than home auth.orgId (ORG_A) on redo while undo respects allowedIds', async () => {
      const settings = { autoCreateEnabled: true, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 10 }
      const makeLog = (orgId: string): CommandUndoLogEntry => ({
        resourceId: SETTINGS_ID,
        tenantId: TENANT_A,
        organizationId: orgId,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: SETTINGS_ID, tenantId: TENANT_A, organizationId: orgId, ...settings } },
          __redoInput: settings,
        },
      })
      const ctx = createCtx({
        orgId: ORG_A,
        selectedId: ORG_B,
        allowedIds: [ORG_A, ORG_B],
        filterIds: [ORG_B],
        rbacService: createRbacService(['calendar_sync.configure']),
      })

      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'redo', input: settings, ctx, logEntry: makeLog(ORG_B) })).resolves.toBeUndefined()
      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'redo', input: settings, ctx, logEntry: makeLog(ORG_A) })).rejects.toMatchObject({ status: 403 })
      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'undo', input: settings, ctx, logEntry: makeLog(ORG_A) })).resolves.toBeUndefined()
    })

    it('enforces owner checks for superadmin and denies rejected/empty organization scopes on null-org connections', async () => {
      const redoInput = {
        id: CONN_ID,
        shareEventDetails: true,
        importInteractionType: 'meeting',
        pushDefaultEnabled: true,
        notifyAttendeesDefault: false,
      }
      const nullOrgConn = {
        id: CONN_ID,
        tenantId: TENANT_A,
        organizationId: null,
        userId: OWNER_ID,
        deletedAt: null,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: CONN_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { ...nullOrgConn, shareEventDetails: false, importInteractionType: 'meeting', pushDefaultEnabled: false, notifyAttendeesDefault: false } },
          __redoInput: redoInput,
        },
      }
      const em = createMockEm({ connection: nullOrgConn })
      const ownerSuperAdmin = createCtx({ userId: OWNER_ID, orgId: null, selectedId: null, allowedIds: null, filterIds: null, isSuperAdmin: true, em })
      const otherSuperAdmin = createCtx({ userId: OTHER_USER_ID, orgId: null, selectedId: null, allowedIds: null, filterIds: null, isSuperAdmin: true, em })
      const rejectedSuperAdmin = createCtx({ userId: OWNER_ID, orgId: null, selectedId: null, allowedIds: null, filterIds: null, selectionRejected: true, isSuperAdmin: true, em })
      const emptyScopeSuperAdmin = createCtx({ userId: OWNER_ID, orgId: null, selectedId: null, allowedIds: [], filterIds: [], isSuperAdmin: true, em })

      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: redoInput, ctx: ownerSuperAdmin, logEntry })).resolves.toBeUndefined()
      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: redoInput, ctx: otherSuperAdmin, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: redoInput, ctx: rejectedSuperAdmin, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: redoInput, ctx: emptyScopeSuperAdmin, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('denies non-owner superadmin on event_link.update and private external_event.promote', async () => {
      const eventLinkEm = createMockEm({
        connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: null },
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          deletedAt: null,
          connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: null },
        },
      })
      const otherSuperAdmin = createCtx({ userId: OTHER_USER_ID, isSuperAdmin: true, em: eventLinkEm })
      const linkLog: CommandUndoLogEntry = {
        resourceId: LINK_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: LINK_ID, tenantId: TENANT_A, organizationId: ORG_A, connectionId: CONN_ID, interactionId: INTERACTION_ID } },
          __redoInput: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true, conferenceRequested: false, notifyAttendees: false },
        },
      }
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'undo', input: linkLog.commandPayload as never, ctx: otherSuperAdmin, logEntry: linkLog })).rejects.toMatchObject({ status: 403 })

      const privatePromoteEm = createMockEm({
        connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, shareEventDetails: false, deletedAt: null },
        externalEvent: { id: EXTERNAL_EVENT_ID, connectionId: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, ownerUserId: OWNER_ID, isPrivate: true },
      })
      const otherPromoteSuperAdmin = createCtx({ userId: OTHER_USER_ID, isSuperAdmin: true, em: privatePromoteEm })
      const promoteLog: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { after: { interactionId: INTERACTION_ID, tenantId: TENANT_A, organizationId: ORG_A, primaryLinkId: LINK_ID } },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }
      await expect(promoteCommand.authorizeReplay!({ operation: 'redo', input: { externalEventId: EXTERNAL_EVENT_ID } as never, ctx: otherPromoteSuperAdmin, logEntry: promoteLog })).rejects.toMatchObject({ status: 403 })
    })

    it('denies event_link.update when connection is soft-deleted or redo interactionId mismatches', async () => {
      const softDeletedConnEm = createMockEm({
        connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: new Date() },
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          deletedAt: null,
          connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: new Date() },
        },
      })
      const ownerCtx = createCtx({ userId: OWNER_ID, em: softDeletedConnEm })
      const logEntry: CommandUndoLogEntry = {
        resourceId: LINK_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: LINK_ID, tenantId: TENANT_A, organizationId: ORG_A, connectionId: CONN_ID, interactionId: INTERACTION_ID } },
          __redoInput: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true, conferenceRequested: false, notifyAttendees: false },
        },
      }
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'redo', input: (logEntry.commandPayload as Record<string, unknown>).__redoInput as never, ctx: ownerCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      const activeConnEm = createMockEm({
        connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: null },
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          deletedAt: null,
          connection: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, deletedAt: null },
        },
      })
      const activeOwnerCtx = createCtx({ userId: OWNER_ID, em: activeConnEm })
      const mismatchedRedoInput = {
        interactionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        connectionId: CONN_ID,
        pushEnabled: true,
        conferenceRequested: false,
        notifyAttendees: false,
      }
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'redo', input: mismatchedRedoInput as never, ctx: activeOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('rejects promote redo when input externalEventId mismatches logEntry.__redoInput or __redoInput is malformed', async () => {
      const OTHER_EXTERNAL_EVENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
      const em = createMockEm({
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
        },
        connection: {
          id: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          shareEventDetails: true,
          deletedAt: null,
        },
      })
      const ownerCtx = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService(['calendar_sync.view', 'customers.interactions.manage']),
      })
      const promoteLog: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { after: { interactionId: INTERACTION_ID, tenantId: TENANT_A, organizationId: ORG_A, created: true } },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }

      await expect(
        promoteCommand.authorizeReplay!({
          operation: 'redo',
          input: { externalEventId: OTHER_EXTERNAL_EVENT_ID },
          ctx: ownerCtx,
          logEntry: promoteLog,
        }),
      ).rejects.toMatchObject({ status: 403 })

      const malformedLog: CommandUndoLogEntry = {
        ...promoteLog,
        commandPayload: {
          undo: { after: { interactionId: INTERACTION_ID, tenantId: TENANT_A, organizationId: ORG_A, created: true } },
          __redoInput: { externalEventId: 'not-a-uuid' },
        },
      }
      await expect(
        promoteCommand.authorizeReplay!({
          operation: 'redo',
          input: { externalEventId: EXTERNAL_EVENT_ID },
          ctx: ownerCtx,
          logEntry: malformedLog,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('denies tenant-less superadmin (auth.tenantId === null, isSuperAdmin === true) on undo in all 4 commands', async () => {
      const em = createMockEm({
        connection: {
          id: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          shareEventDetails: true,
          deletedAt: null,
        },
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: false,
          deletedAt: null,
          connection: {
            id: CONN_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            userId: OWNER_ID,
            shareEventDetails: true,
            deletedAt: null,
          },
        },
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
        },
      })
      const tenantlessSuperAdmin = createCtx({
        userId: OWNER_ID,
        tenantId: null,
        orgId: ORG_A,
        selectedId: ORG_A,
        allowedIds: [ORG_A],
        filterIds: [ORG_A],
        isSuperAdmin: true,
        em,
      })

      const connectionLog: CommandUndoLogEntry = {
        resourceId: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID } },
        },
      }
      const settingsLog: CommandUndoLogEntry = {
        resourceId: SETTINGS_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: SETTINGS_ID, tenantId: TENANT_A, organizationId: ORG_A, autoCreateEnabled: false, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 15 } },
        },
      }
      const eventLinkLog: CommandUndoLogEntry = {
        resourceId: LINK_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: LINK_ID, tenantId: TENANT_A, organizationId: ORG_A, connectionId: CONN_ID, interactionId: INTERACTION_ID } },
        },
      }
      const promoteLog: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { after: { interactionId: INTERACTION_ID, tenantId: TENANT_A, organizationId: ORG_A, created: true } },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }

      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: tenantlessSuperAdmin, logEntry: connectionLog })).rejects.toMatchObject({ status: 403 })
      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: tenantlessSuperAdmin, logEntry: settingsLog })).rejects.toMatchObject({ status: 403 })
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: tenantlessSuperAdmin, logEntry: eventLinkLog })).rejects.toMatchObject({ status: 403 })
      await expect(promoteCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: tenantlessSuperAdmin, logEntry: promoteLog })).rejects.toMatchObject({ status: 403 })
    })

    it.each([
      { label: 'selectionRejected: true', scopeOverrides: { selectionRejected: true } },
      { label: 'explicitly empty allowedIds: []', scopeOverrides: { allowedIds: [] as string[], filterIds: [] as string[] } },
    ])('denies non-null-org undo with $label even for isSuperAdmin: true in all 4 commands', async ({ scopeOverrides }) => {
      const em = createMockEm({
        connection: {
          id: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          shareEventDetails: true,
          deletedAt: null,
        },
        eventLink: {
          id: LINK_ID,
          interactionId: INTERACTION_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isPrivate: false,
          deletedAt: null,
          connection: {
            id: CONN_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            userId: OWNER_ID,
            shareEventDetails: true,
            deletedAt: null,
          },
        },
        externalEvent: {
          id: EXTERNAL_EVENT_ID,
          connectionId: CONN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          ownerUserId: OWNER_ID,
          isPrivate: false,
        },
      })
      const blockedSuperAdmin = createCtx({
        userId: OWNER_ID,
        tenantId: TENANT_A,
        orgId: ORG_A,
        selectedId: ORG_A,
        isSuperAdmin: true,
        em,
        ...scopeOverrides,
      })

      const connectionLog: CommandUndoLogEntry = {
        resourceId: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: CONN_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID } },
        },
      }
      const settingsLog: CommandUndoLogEntry = {
        resourceId: SETTINGS_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: SETTINGS_ID, tenantId: TENANT_A, organizationId: ORG_A, autoCreateEnabled: false, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 15 } },
        },
      }
      const eventLinkLog: CommandUndoLogEntry = {
        resourceId: LINK_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { before: { id: LINK_ID, tenantId: TENANT_A, organizationId: ORG_A, connectionId: CONN_ID, interactionId: INTERACTION_ID } },
        },
      }
      const promoteLog: CommandUndoLogEntry = {
        resourceId: INTERACTION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { after: { interactionId: INTERACTION_ID, tenantId: TENANT_A, organizationId: ORG_A, created: true } },
          __redoInput: { externalEventId: EXTERNAL_EVENT_ID },
        },
      }

      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: blockedSuperAdmin, logEntry: connectionLog })).rejects.toMatchObject({ status: 403 })
      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: blockedSuperAdmin, logEntry: settingsLog })).rejects.toMatchObject({ status: 403 })
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: blockedSuperAdmin, logEntry: eventLinkLog })).rejects.toMatchObject({ status: 403 })
      await expect(promoteCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: blockedSuperAdmin, logEntry: promoteLog })).rejects.toMatchObject({ status: 403 })
    })

    it('allows pure systemActor (ctx.systemActor === true && !ctx.auth) across all calendar_sync authorizeReplay hooks', async () => {
      const systemCtx = {
        container: { resolve: () => { throw new Error('should not resolve container for systemActor') } },
        auth: null,
        systemActor: true,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      } as unknown as CommandRuntimeContext
      const logEntry: CommandUndoLogEntry = {
        resourceId: CONN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: {},
      }
      await expect(updateConnectionCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(updateSettingsCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(updateEventLinkCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(promoteCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
    })
  })
})
