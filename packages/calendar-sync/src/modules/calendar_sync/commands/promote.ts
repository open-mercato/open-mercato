import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { executeInteractionUpdateWithWatermark } from '../lib/apply-normalized-event'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { commandOrganizationId } from '../lib/organization'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
} from '../data/entities'
import { calendarExternalEventPromoteSchema } from '../data/validators'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import { acquireInteractionLock, acquireMeetingLocksOrdered, assertReadCommitted, CalendarHubConflictError } from '../lib/meeting-locks'
import { promoteExternalEvent } from '../lib/promote'
import { isExternalEventRedactedForViewer } from '../lib/redaction'
import { createRuntimeApplyDeps, type ResolverLike } from '../lib/runtime-deps'

export type PromoteCommandInput = {
  externalEventId: string
  entityId?: string
  confirmSharePrivate?: boolean
}

type PromotionResult = {
  interactionId: string
  created: boolean
  primaryLinkId?: string
  addedPersonIds?: string[]
  attachedLinkId?: string
}

type PromoteUndoPayload = {
  after?: PromotionResult & {
    tenantId: string
    organizationId: string
  }
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof explicitEm === 'object') return explicitEm as EntityManager
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = tryResolve<EntityManager>(ctx.container, 'em')
    if (!resolved || typeof resolved !== 'object') return null
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  } catch (error) {
    reportTelemetryError(error, { module: 'calendar_sync', code: 'calendar_sync.replay_em_unavailable' })
    return null
  }
}

function readStoredPromoteInput(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): PromoteCommandInput | null {
  const fromLog =
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  let parsedLog: PromoteCommandInput | null = null
  if (fromLog !== null && fromLog !== undefined) {
    const logResult = calendarExternalEventPromoteSchema.safeParse(fromLog)
    if (!logResult.success) return null
    parsedLog = logResult.data
  }
  if (operation !== 'redo') {
    return parsedLog
  }
  let parsedInput: PromoteCommandInput | null = null
  if (input !== null && input !== undefined) {
    const inputResult = calendarExternalEventPromoteSchema.safeParse(input)
    if (!inputResult.success) return null
    parsedInput = inputResult.data
  }
  const consistent = resolveConsistentId([parsedInput?.externalEventId, parsedLog?.externalEventId])
  if (!consistent.ok) return null
  return parsedInput ?? parsedLog
}

function resolveConsistentId(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
  let resolved: string | null = null
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (resolved !== null && resolved !== trimmed) return { ok: false }
    resolved = trimmed
  }
  return { ok: true, value: resolved }
}

async function evaluatePromoteReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = typeof ctx.auth?.sub === 'string' && ctx.auth.isApiKey !== true ? ctx.auth.sub.trim() : ''
  if (!actorUserId) return false
  const em = resolveReplayEm(ctx, explicitEm)
  if (!em) return false

  const payload = extractUndoPayload<PromoteUndoPayload>(logEntry)
  const after = payload?.after ?? null
  const storedInput = readStoredPromoteInput(operation, input, logEntry)
  if (operation === 'redo' && !storedInput) return false

  const tenantIdRes = resolveConsistentId([after?.tenantId, logEntry.tenantId])
  const orgIdRes = resolveConsistentId([after?.organizationId, logEntry.organizationId])
  if (!tenantIdRes.ok || !tenantIdRes.value || !orgIdRes.ok || !orgIdRes.value) {
    return false
  }
  const tenantId = tenantIdRes.value
  const organizationId = orgIdRes.value

  const actorTenantId = typeof ctx.auth?.tenantId === 'string' ? ctx.auth.tenantId.trim() : ''
  if (!actorTenantId || actorTenantId !== tenantId) return false
  if (
    ctx.organizationScope
    && (ctx.organizationScope.selectionRejected === true || isExplicitlyEmptyOrganizationScope(ctx.organizationScope))
  ) {
    return false
  }

  try {
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
    if (operation === 'redo' && commandOrganizationId(ctx) !== organizationId) {
      return false
    }
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }

  if (operation === 'redo') {
    if (!storedInput?.externalEventId) return false
    const externalEvent = await em.findOne(
      CalendarExternalEvent,
      {
        id: storedInput.externalEventId,
        tenantId,
        organizationId,
        deletedAt: null,
      },
      { populate: ['link'] },
    )
    if (!externalEvent) return false
    const conn = await em.findOne(CalendarConnection, {
      id: externalEvent.connectionId,
      tenantId,
      organizationId,
      deletedAt: null,
    })
    if (!conn) return false
    const isPrivate = Boolean(externalEvent.isPrivate || externalEvent.link?.isPrivate)
    return (
      conn.userId === actorUserId
      || !isExternalEventRedactedForViewer(
        { ownerUserId: externalEvent.ownerUserId, isPrivate },
        conn,
        actorUserId,
      )
    )
  }

  const interactionId = after?.interactionId ?? (typeof logEntry.resourceId === 'string' ? logEntry.resourceId : null)
  const isLinkAllowed = (candidate: CalendarEventLink): boolean => {
    if (!candidate.connection || candidate.connection.deletedAt != null) return false
    if (candidate.connection.tenantId && candidate.connection.tenantId !== tenantId) return false
    if (candidate.connection.organizationId && candidate.connection.organizationId !== organizationId) return false
    return (
      candidate.connection.userId === actorUserId
      || !isExternalEventRedactedForViewer(
        { ownerUserId: candidate.connection.userId, isPrivate: candidate.isPrivate },
        candidate.connection,
        actorUserId,
      )
    )
  }

  const loadInteractionLinks = async (targetInteractionId: string): Promise<CalendarEventLink[]> => {
    if (typeof em.find === 'function') {
      return em.find(
        CalendarEventLink,
        { interactionId: targetInteractionId, tenantId, organizationId, deletedAt: null },
        { populate: ['connection'] },
      )
    }
    const single = await em.findOne(
      CalendarEventLink,
      { interactionId: targetInteractionId, tenantId, organizationId, deletedAt: null },
      { populate: ['connection'] },
    )
    return single ? [single] : []
  }

  if (after?.created === false) {
    const attachedLinkId = typeof after.attachedLinkId === 'string' && after.attachedLinkId.trim()
      ? after.attachedLinkId.trim()
      : null
    if (attachedLinkId) {
      const link = await em.findOne(
        CalendarEventLink,
        { id: attachedLinkId, tenantId, organizationId, deletedAt: null },
        { populate: ['connection'] },
      )
      if (!link || !isLinkAllowed(link)) return false
      if (!after.addedPersonIds?.length) return true
    }
    if (!interactionId) return false
    const resolvedLinks = await loadInteractionLinks(interactionId)
    if (!resolvedLinks.length) return false
    return resolvedLinks.every((candidate) => isLinkAllowed(candidate))
  }

  if (!interactionId) return false
  const resolvedLinks = await loadInteractionLinks(interactionId)
  if (!resolvedLinks.length) return false
  return resolvedLinks.every((candidate) => isLinkAllowed(candidate))
}

const authorizePromoteReplay = async (
  args: CommandReplayAuthorizationArgs<PromoteCommandInput>,
): Promise<void> => {
  const allowed = await evaluatePromoteReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw forbidden()
}

const promoteCommand: CommandHandler<PromoteCommandInput, PromotionResult> = {
  id: 'calendar_sync.external_event.promote',
  replayAuthorization: {
    features: ['calendar_sync.view', 'customers.interactions.manage'],
  },
  authorizeReplay: authorizePromoteReplay,
  async execute(rawInput, ctx) {
    const bodyParsed = calendarExternalEventPromoteSchema.parse(rawInput)
    const externalEventId = bodyParsed.externalEventId
    const tenantId = ctx.auth?.tenantId
    const organizationId = commandOrganizationId(ctx)
    const viewerUserId = ctx.auth?.sub
    if (!tenantId || !organizationId || !viewerUserId || !externalEventId) {
      throw badRequest((await resolveTranslations()).t('calendar_sync.errors.organizationRequired'))
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const externalEvent = await findOneWithDecryption(
      em,
      CalendarExternalEvent,
      { id: externalEventId, tenantId, organizationId, deletedAt: null },
      { populate: ['link'] },
      { tenantId, organizationId },
    )
    if (!externalEvent) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
    }

    const conn = await em.findOne(CalendarConnection, {
      id: externalEvent.connectionId,
      organizationId,
      tenantId,
      deletedAt: null,
    })
    if (!conn) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.connectionNotFound'))
    }

    // Authorization follows the redaction rule
    if (isExternalEventRedactedForViewer(externalEvent, conn, viewerUserId)) {
      throw new CrudHttpError(403, { error: (await resolveTranslations()).t('calendar_sync.errors.eventHidden'), code: 'details_hidden' })
    }

    // Focus-time and out-of-office cannot be promoted by anyone
    if (externalEvent.kind === 'focus_time' || externalEvent.kind === 'out_of_office') {
      throw new CrudHttpError(409, {
        error: (await resolveTranslations()).t('calendar_sync.errors.notPromotable'),
        code: 'kind_not_promotable',
      })
    }

    // Owner promoting their own private event requires explicit confirmation
    if (externalEvent.isPrivate && !bodyParsed.confirmSharePrivate) {
      throw new CrudHttpError(409, {
        error: (await resolveTranslations()).t('calendar_sync.errors.confirmPrivate'),
        code: 'confirmation_required',
      })
    }

    const applyDeps = createRuntimeApplyDeps(ctx.container as unknown as ResolverLike, em)

    // Determine personIds (explicit entityId or matched attendees)
    const personIds: string[] = []
    if (bodyParsed.entityId) {
      personIds.push(bodyParsed.entityId)
    } else if (applyDeps.personMatcher && Array.isArray(externalEvent.attendees)) {
      const emails = [
        ...new Set(
          externalEvent.attendees
            .filter((a) => !a.isResource && a.email)
            .map((a) => a.email.trim().toLowerCase()),
        ),
      ]
      if (emails.length > 0) {
        const matched = await applyDeps.personMatcher.matchPeopleByEmails({
          emails,
          tenantId,
          organizationId,
        })
        if (matched instanceof Map) {
          for (const id of matched.values()) personIds.push(id)
        } else if (Array.isArray(matched)) {
          for (const item of matched) personIds.push(item.personId)
        } else if (matched && typeof matched === 'object') {
          for (const id of Object.values(matched)) personIds.push(id)
        }
      }
    }

    const uniquePersonIds = [...new Set(personIds)]
    if (uniquePersonIds.length === 0) {
      throw new CrudHttpError(409, {
        error: (await resolveTranslations()).t('calendar_sync.errors.noMatch'),
        code: 'no_person',
      })
    }

    const result = await promoteExternalEvent(applyDeps, {
      tenantId,
      organizationId,
      externalEvent,
      link: externalEvent.link,
      connection: conn,
      personIds: uniquePersonIds,
      trigger: bodyParsed.entityId ? 'link_existing' : 'manual',
      actorUserId: viewerUserId,
    })

    return {
      interactionId: result.interactionId,
      created: result.created,
      primaryLinkId: result.primaryLinkId,
      addedPersonIds: result.addedPersonIds,
      attachedLinkId: result.attachedLinkId,
    }
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const tenantId = ctx.auth?.tenantId ?? ''
    const organizationId = commandOrganizationId(ctx)
    return {
      actionLabel: translate(
        'calendar_sync.audit.external_event.promote',
        'Promote external calendar event to CRM meeting',
      ),
      resourceKind: 'calendar_sync.external_event',
      resourceId: result.interactionId,
      tenantId,
      organizationId,
      snapshotAfter: result,
      payload: {
        undo: {
          after: {
            interactionId: result.interactionId,
            tenantId,
            organizationId,
            created: result.created,
            primaryLinkId: result.primaryLinkId,
            addedPersonIds: result.addedPersonIds,
            attachedLinkId: result.attachedLinkId,
          },
        } satisfies PromoteUndoPayload,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<PromoteUndoPayload>(logEntry)
    const after = payload?.after
    if (!after?.interactionId) return
    if (after.tenantId !== ctx.auth?.tenantId || after.organizationId !== commandOrganizationId(ctx)) {
      throw new CrudHttpError(404, { error: (await resolveTranslations()).t('calendar_sync.errors.noMatch') })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const applyDeps = createRuntimeApplyDeps(ctx.container as unknown as ResolverLike, em)
    const now = new Date()

    if (!after.created) {
      const { tenantId, organizationId, interactionId } = after
      if (after.addedPersonIds?.length) {
        const primary = await em.findOne(CalendarEventLink, {
          tenantId, organizationId, interactionId, isPrimary: true, deletedAt: null,
        }, { populate: ['connection'] })
        const row = await applyDeps.interactions.findById({ tenantId, organizationId, interactionId })
        if (primary && row?.linkedEntities) {
          const added = new Set(after.addedPersonIds)
          await executeInteractionUpdateWithWatermark(applyDeps, {
            connection: primary.connection, interactionId, expectedRow: row,
            updatePatch: current => {
              const linkedEntities = current.linkedEntities?.filter(person => (person.type !== 'person' && person.type !== 'company') || !added.has(person.id))
              return linkedEntities?.length === current.linkedEntities?.length ? null : { linkedEntities }
            },
          })
        }
      }
      if (!after.attachedLinkId) return
    }

    if (after.created) {
      await applyDeps.commands.execute(
        'customers.interactions.delete',
        { id: after.interactionId, syncOrigin: 'calendar_sync' },
        {
          tenantId: after.tenantId,
          organizationId: after.organizationId,
          syncOrigin: 'calendar_sync',
          beforeTransactionalWrite: async (txEm) => {
            await assertReadCommitted(txEm)
            await acquireInteractionLock(txEm, after.interactionId)
          },
        },
      )
    }

    // Re-place all links currently pointing at this interaction as external with sticky suppression
    const replaceReqs: Array<{ connectionId: string; linkId: string }> = []
    await runHubReadCommittedTx(em.fork(), async (trx) => {
      const where = {
        tenantId: after.tenantId, organizationId: after.organizationId,
        interactionId: after.interactionId, deletedAt: null,
      }
      const candidates = await trx.find(CalendarEventLink, where, { fields: ['icalUid'] })
      const uids = candidates.map((l) => l.icalUid).filter((u): u is string => Boolean(u))
      await acquireMeetingLocksOrdered(trx, after.organizationId, uids)
      await acquireInteractionLock(trx, after.interactionId)
      const links = await trx.find(CalendarEventLink, where, { populate: ['connection'], refresh: true })
      if (links.some(link => link.icalUid && !uids.includes(link.icalUid))) throw new CalendarHubConflictError()

      for (const link of links) {
        if (link.state === 'unlinked') continue
        if (!after.created && (link.id !== after.attachedLinkId || link.isPrimary)) continue
        link.placement = 'external'
        link.state = 'linked'
        link.stateChangedAt = now
        link.interactionId = null
        link.isPrimary = false
        link.contentHash = null
        link.autoPromoteSuppressedAt = now
        link.autoPromoteSuppressedHashes = [...link.attendeeEmailHashes]
        link.replaceRequestedAt = now
        link.replaceNextAt = now
        link.replaceAttempts = 0
        link.replaceFailedAt = null
        if (link.connection.status !== 'paused' && link.connection.deletedAt == null) {
          replaceReqs.push({ connectionId: link.connection.id, linkId: link.id })
        }
      }
      await trx.flush()
    })

    for (const req of replaceReqs) {
      await applyDeps.queues.enqueueReplace({
        connectionId: req.connectionId,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        linkId: req.linkId,
      })
    }
  },
}

registerCommand(promoteCommand)

export default promoteCommand
