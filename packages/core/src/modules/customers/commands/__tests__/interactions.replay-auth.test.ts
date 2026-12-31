/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  commandRegistry,
  evaluateCommandReplayAuthorization,
  type CommandHandler,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import { CustomerInteraction } from '../../data/entities'
import { CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE } from '../../lib/interactionCompatibility'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const loadCustomFieldSnapshotMock = jest.fn(async () => ({}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: (...args: unknown[]) => loadCustomFieldSnapshotMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => {
    return em.findOne(entity, where)
  }),
}))

import '../interactions'
import '../activities'
import '../todos'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const AUTHOR_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const INTERACTION_ID = '55555555-5555-4555-8555-555555555555'
const ENTITY_ID = '66666666-6666-4666-8666-666666666666'

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Expected command handler ${id}`)
  return handler
}

function makeRbac(grantedFeatures: readonly string[]): ReplayRbacService {
  const granted = new Set(grantedFeatures)
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (_em: unknown, _userId: string, required: string[]) =>
        required.every((feature) => granted.has(feature)),
    ),
  }
}

function makeInteractionState(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: INTERACTION_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    entityId: ENTITY_ID,
    entityKind: 'person',
    dealId: null,
    interactionType: 'call',
    title: 'Follow up',
    body: 'Called customer',
    bodyFormat: null,
    status: 'done',
    scheduledAt: null,
    occurredAt: null,
    priority: null,
    authorUserId: AUTHOR_ID,
    ownerUserId: null,
    appearanceIcon: null,
    appearanceColor: null,
    source: null,
    durationMinutes: null,
    timezone: null,
    location: null,
    meetingUrl: null,
    meetingProvider: null,
    meetingDetails: null,
    allDay: null,
    recurrenceRule: null,
    recurrenceEnd: null,
    participants: null,
    reminderMinutes: null,
    visibility: null,
    linkedEntities: null,
    guestPermissions: null,
    ...overrides,
  }
}

function makeEm(liveRow: Record<string, unknown> | null): EntityManager {
  const hydratedLiveRow = liveRow
    ? {
        deletedAt: null,
        ...liveRow,
        entity: 'entity' in liveRow
          ? liveRow.entity
          : (liveRow.entityId ? { id: liveRow.entityId, kind: liveRow.entityKind ?? null } : null),
      }
    : null
  const em = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (entityClass: unknown, where: Record<string, unknown>) => {
      if (
        entityClass === CustomerInteraction &&
        where.id === INTERACTION_ID &&
        where.tenantId === TENANT_ID &&
        where.organizationId === ORG_ID
      ) {
        return hydratedLiveRow
      }
      return null
    }),
  }
  return em as unknown as EntityManager
}

function makeCtx(
  em: EntityManager,
  rbac: ReplayRbacService,
  authOverrides: Partial<NonNullable<CommandRuntimeContext['auth']>> = {},
): CommandRuntimeContext {
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        return undefined
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: AUTHOR_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      email: 'employee@example.com',
      roles: ['employee'],
      ...authOverrides,
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      allowedIds: [ORG_ID],
      filterIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    transactionalEm: em,
  }
}

function makeLogEntry(
  commandId: string,
  options: {
    before?: { interaction: Record<string, unknown>; custom?: Record<string, unknown> } | null
    after?: { interaction: Record<string, unknown>; custom?: Record<string, unknown> } | null
    actorUserId?: string
  },
): CommandUndoLogEntry {
  return {
    id: `log-${commandId}`,
    commandId,
    resourceId: INTERACTION_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    actorUserId: options.actorUserId ?? AUTHOR_ID,
    snapshotBefore: options.before ?? null,
    snapshotAfter: options.after ?? null,
    commandPayload: {
      undo: {
        ...(options.before !== undefined ? { before: options.before } : {}),
        ...(options.after !== undefined ? { after: options.after } : {}),
      },
    },
  }
}

describe('customers.interactions.*, customers.activities.*, and customers.todos.* replay authorization', () => {
  it('allows customers.interactions.manage on canonical interactions and tasks', async () => {
    const taskState = makeInteractionState({ interactionType: 'task', source: null })
    const em = makeEm(taskState)
    const rbac = makeRbac(['customers.interactions.manage'])
    const ctx = makeCtx(em, rbac)

    for (const commandId of [
      'customers.interactions.create',
      'customers.interactions.update',
      'customers.interactions.delete',
    ] as const) {
      const handler = getHandler(commandId)
      const logEntry = makeLogEntry(commandId, { before: { interaction: taskState }, after: { interaction: taskState } })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx, logEntry })).resolves.toBeUndefined()
      const evaluated = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
      })
      expect(evaluated.allowed).toBe(true)
    }

    expect(getHandler('customers.interactions.complete').replayAuthorization).toEqual({
      features: ['customers.interactions.manage'],
    })
    expect(getHandler('customers.interactions.cancel').replayAuthorization).toEqual({
      features: ['customers.interactions.manage'],
    })
  })

  it('allows customers.activities.manage only for adapter:activity non-task interactions and denies canonical or task rows', async () => {
    const rbac = makeRbac(['customers.activities.manage'])

    const adapterCall = makeInteractionState({
      source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
      interactionType: 'call',
    })
    const adapterEm = makeEm(adapterCall)
    const adapterCtx = makeCtx(adapterEm, rbac)

    for (const commandId of [
      'customers.interactions.create',
      'customers.interactions.update',
      'customers.interactions.delete',
    ] as const) {
      const handler = getHandler(commandId)
      const logEntry = makeLogEntry(commandId, {
        before: { interaction: adapterCall },
        after: { interaction: adapterCall },
      })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: adapterCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: adapterCtx, logEntry })).resolves.toBeUndefined()
      const evaluated = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: adapterCtx,
        em: adapterEm,
        rbacService: rbac,
      })
      expect(evaluated.allowed).toBe(true)
    }

    // Canonical interaction denied
    const canonicalCall = makeInteractionState({ source: null, interactionType: 'call' })
    const canonicalEm = makeEm(canonicalCall)
    const canonicalCtx = makeCtx(canonicalEm, rbac)
    for (const commandId of [
      'customers.interactions.create',
      'customers.interactions.update',
      'customers.interactions.delete',
    ] as const) {
      const handler = getHandler(commandId)
      const logEntry = makeLogEntry(commandId, {
        before: { interaction: canonicalCall },
        after: { interaction: canonicalCall },
      })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: canonicalCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    }

    // Task interaction denied even with adapter:activity source
    const adapterTask = makeInteractionState({
      source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
      interactionType: 'task',
    })
    const taskEm = makeEm(adapterTask)
    const taskCtx = makeCtx(taskEm, rbac)
    const createHandler = getHandler('customers.interactions.create')
    const taskLog = makeLogEntry('customers.interactions.create', { after: { interaction: adapterTask } })
    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: taskCtx, logEntry: taskLog })).rejects.toMatchObject({ status: 403 })
  })

  it('supports employee self-undo/redo of own inbox_ops log_activity and email draft_reply on create, denying non-author and non-email draft_reply', async () => {
    const createHandler = getHandler('customers.interactions.create')

    // 1. Own inbox_ops log_activity (call) allowed with customers.activities.manage
    const inboxCall = makeInteractionState({ source: 'inbox_ops', interactionType: 'call', authorUserId: AUTHOR_ID })
    const callEm = makeEm(inboxCall)
    const activitiesRbac = makeRbac(['customers.activities.manage'])
    const callCtx = makeCtx(callEm, activitiesRbac)
    const callLog = makeLogEntry('customers.interactions.create', { after: { interaction: inboxCall }, actorUserId: AUTHOR_ID })

    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: callCtx, logEntry: callLog })).resolves.toBeUndefined()
    await expect(createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: callCtx, logEntry: callLog })).resolves.toBeUndefined()
    expect(
      (await evaluateCommandReplayAuthorization({
        handler: createHandler,
        operation: 'undo',
        logEntry: callLog,
        ctx: callCtx,
        em: callEm,
        rbacService: activitiesRbac,
      })).allowed,
    ).toBe(true)

    // 2. Non-email inbox_ops denied with only inbox_ops.replies.send
    const repliesOnlyRbac = makeRbac(['inbox_ops.replies.send'])
    const repliesCallCtx = makeCtx(callEm, repliesOnlyRbac)
    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: repliesCallCtx, logEntry: callLog })).rejects.toMatchObject({ status: 403 })

    // 3. Own inbox_ops email draft_reply allowed with inbox_ops.replies.send
    const inboxEmail = makeInteractionState({ source: 'inbox_ops', interactionType: 'email', authorUserId: AUTHOR_ID })
    const emailEm = makeEm(inboxEmail)
    const repliesEmailCtx = makeCtx(emailEm, repliesOnlyRbac)
    const emailLog = makeLogEntry('customers.interactions.create', { after: { interaction: inboxEmail }, actorUserId: AUTHOR_ID })

    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: repliesEmailCtx, logEntry: emailLog })).resolves.toBeUndefined()
    await expect(createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: repliesEmailCtx, logEntry: emailLog })).resolves.toBeUndefined()
    expect(
      (await evaluateCommandReplayAuthorization({
        handler: createHandler,
        operation: 'redo',
        logEntry: emailLog,
        ctx: repliesEmailCtx,
        em: emailEm,
        rbacService: repliesOnlyRbac,
      })).allowed,
    ).toBe(true)

    // 4. Non-author inbox_ops denied for both activities.manage and inbox_ops.replies.send
    const otherActorCtx = makeCtx(emailEm, makeRbac(['customers.activities.manage', 'inbox_ops.replies.send']), {
      sub: OTHER_USER_ID,
    })
    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: otherActorCtx, logEntry: emailLog })).rejects.toMatchObject({ status: 403 })

    // 5. Log authored by another user even if interaction authorUserId matches actor -> denied
    const foreignLog = makeLogEntry('customers.interactions.create', {
      after: { interaction: inboxEmail },
      actorUserId: OTHER_USER_ID,
    })
    await expect(createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: repliesEmailCtx, logEntry: foreignLog })).rejects.toMatchObject({ status: 403 })

    // 6. Inbox_ops task denied without customers.interactions.manage
    const inboxTask = makeInteractionState({ source: 'inbox_ops', interactionType: 'task', authorUserId: AUTHOR_ID })
    const inboxTaskEm = makeEm(inboxTask)
    const inboxTaskLog = makeLogEntry('customers.interactions.create', { after: { interaction: inboxTask }, actorUserId: AUTHOR_ID })
    await expect(
      createHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: makeCtx(inboxTaskEm, activitiesRbac), logEntry: inboxTaskLog }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('enforces author-only visibility-only email update for customers.email.compose', async () => {
    const updateHandler = getHandler('customers.interactions.update')
    const rbac = makeRbac(['customers.email.compose'])
    loadCustomFieldSnapshotMock.mockResolvedValue({ tag: 'vip' })

    const beforeEmail = makeInteractionState({ interactionType: 'email', authorUserId: AUTHOR_ID, visibility: 'private' })
    const afterEmail = makeInteractionState({ interactionType: 'email', authorUserId: AUTHOR_ID, visibility: 'public' })
    const em = makeEm(afterEmail)
    const ctx = makeCtx(em, rbac)

    const visibilityOnlyLog = makeLogEntry('customers.interactions.update', {
      before: { interaction: beforeEmail, custom: { tag: 'vip' } },
      after: { interaction: afterEmail, custom: { tag: 'vip' } },
    })

    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: visibilityOnlyLog })).resolves.toBeUndefined()
    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: { id: INTERACTION_ID, visibility: 'public' },
        ctx,
        logEntry: visibilityOnlyLog,
      }),
    ).resolves.toBeUndefined()
    expect(
      (await evaluateCommandReplayAuthorization({
        handler: updateHandler,
        operation: 'undo',
        logEntry: visibilityOnlyLog,
        ctx,
        em,
        rbacService: rbac,
      })).allowed,
    ).toBe(true)

    // API key actor denied
    const apiKeyCtx = makeCtx(em, rbac, { isApiKey: true, keyId: AUTHOR_ID })
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: apiKeyCtx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })

    // Non-author denied
    const otherCtx = makeCtx(em, rbac, { sub: OTHER_USER_ID })
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: otherCtx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })

    // Soft-deleted live email denied
    const softDeletedCtx = makeCtx(makeEm({ ...afterEmail, deletedAt: new Date('2026-12-01T00:00:00Z') }), rbac)
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: softDeletedCtx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })
    await expect(
      updateHandler.authorizeReplay!({ operation: 'redo', input: { id: INTERACTION_ID, visibility: 'public' }, ctx: softDeletedCtx, logEntry: visibilityOnlyLog }),
    ).rejects.toMatchObject({ status: 403 })

    // Hard-deleted (null) live email denied
    const hardDeletedCtx = makeCtx(makeEm(null), rbac)
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: hardDeletedCtx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })
    await expect(
      updateHandler.authorizeReplay!({ operation: 'redo', input: { id: INTERACTION_ID, visibility: 'public' }, ctx: hardDeletedCtx, logEntry: visibilityOnlyLog }),
    ).rejects.toMatchObject({ status: 403 })

    // Live email with non-visibility drift (title edited later by a manager) denied
    const driftedTitleCtx = makeCtx(makeEm({ ...afterEmail, title: 'Manager updated title' }), rbac)
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx: driftedTitleCtx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })
    await expect(
      updateHandler.authorizeReplay!({ operation: 'redo', input: { id: INTERACTION_ID, visibility: 'public' }, ctx: driftedTitleCtx, logEntry: visibilityOnlyLog }),
    ).rejects.toMatchObject({ status: 403 })

    // Live email with custom field drift denied
    loadCustomFieldSnapshotMock.mockResolvedValueOnce({ tag: 'manager-changed' })
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: visibilityOnlyLog })).rejects.toMatchObject({ status: 403 })

    // Redo input attempting to touch a non-visibility field denied
    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: { id: INTERACTION_ID, visibility: 'public', body: 'Tampered body' },
        ctx,
        logEntry: visibilityOnlyLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Non-visibility-only change (title also changed) denied
    const titleAlsoChangedLog = makeLogEntry('customers.interactions.update', {
      before: { interaction: beforeEmail },
      after: { interaction: { ...afterEmail, title: 'Edited title' } },
    })
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: titleAlsoChangedLog })).rejects.toMatchObject({ status: 403 })

    // Custom field also changed denied
    const customChangedLog = makeLogEntry('customers.interactions.update', {
      before: { interaction: beforeEmail, custom: { tag: 'vip' } },
      after: { interaction: afterEmail, custom: { tag: 'other' } },
    })
    await expect(updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: customChangedLog })).rejects.toMatchObject({ status: 403 })
  })

  it('hardens deprecated customers.activities.* and customers.todos.* bridge commands', async () => {
    const activitiesRbac = makeRbac(['customers.activities.manage'])
    const interactionsRbac = makeRbac(['customers.interactions.manage'])

    const adapterNote = makeInteractionState({
      source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
      interactionType: 'note',
    })
    const canonicalNote = makeInteractionState({ source: null, interactionType: 'note' })
    const taskNote = makeInteractionState({
      source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
      interactionType: 'task',
    })
    const inboxNote = makeInteractionState({ source: 'inbox_ops', interactionType: 'note', authorUserId: AUTHOR_ID })

    for (const commandId of [
      'customers.activities.create',
      'customers.activities.update',
      'customers.activities.delete',
    ] as const) {
      const handler = getHandler(commandId)

      // Allowed for adapter:activity non-task
      const okEm = makeEm(adapterNote)
      const okCtx = makeCtx(okEm, activitiesRbac)
      const okLog = makeLogEntry(commandId, { before: { interaction: adapterNote }, after: { interaction: adapterNote } })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: okCtx, logEntry: okLog })).resolves.toBeUndefined()
      expect(
        (await evaluateCommandReplayAuthorization({
          handler,
          operation: 'undo',
          logEntry: okLog,
          ctx: okCtx,
          em: okEm,
          rbacService: activitiesRbac,
        })).allowed,
      ).toBe(true)

      // Denied for canonical, task, and inbox_ops without customers.interactions.manage
      for (const deniedState of [canonicalNote, taskNote, inboxNote]) {
        const deniedEm = makeEm(deniedState)
        const deniedCtx = makeCtx(deniedEm, activitiesRbac)
        const deniedLog = makeLogEntry(commandId, {
          before: { interaction: deniedState },
          after: { interaction: deniedState },
        })
        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: deniedCtx, logEntry: deniedLog })).rejects.toMatchObject({ status: 403 })
      }
    }

    // Deprecated customers.todos.{create,unlink} require customers.interactions.manage
    for (const todoCommandId of ['customers.todos.create', 'customers.todos.unlink'] as const) {
      const handler = getHandler(todoCommandId)
      const em = makeEm(taskNote)
      const logEntry = makeLogEntry(todoCommandId, { after: { interaction: taskNote } })

      const denied = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: makeCtx(em, activitiesRbac),
        em,
        rbacService: activitiesRbac,
      })
      expect(denied).toMatchObject({ allowed: false, reason: 'missing_features' })

      const allowed = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: makeCtx(em, interactionsRbac),
        em,
        rbacService: interactionsRbac,
      })
      expect(allowed.allowed).toBe(true)
    }
  })
})
