import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AssistedSellingMessage, AssistedSellingProposal, AssistedSellingThread } from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import { assortmentScopeUnavailable, resolveTargetBuyerContext, type AssistedSellingTargetBuyer } from '../lib/buyerResolution'
import { resolveCartService } from '../lib/cartAccess'
import {
  CART_PROPOSAL_CREATE_COMMAND_ID,
  CART_PROPOSAL_REJECT_COMMAND_ID,
  mapCartProposalError,
  type CartProposalCreateCommandInput,
  type CartProposalCreateCommandResult,
  type CartProposalCreateLine,
  type CartProposalRejectCommandInput,
  type CartProposalRejectCommandResult,
  type CartProposalRejectedLine,
} from '../lib/cartProposalCommands'
import { resolveOrBuildRepParticipant } from '../lib/participants'
import { computeAssistedSellingRequestDigest } from '../lib/requestDigest'
import { resolveEffectiveAssistedSellingSettings } from '../lib/settings'
import {
  ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND,
  applyLiveProposalCountDelta,
  enforceAssistedSellingOptimisticLock,
  ensureTenantScope,
  requireAssistedSellingFeatures,
} from './shared'
import {
  PARTICIPANT_UNIQUE_INDEX,
  emitParticipantJoined,
  findRepParticipant,
  joinThreadAsRep,
  lockThreadForWrite,
  requireActorId,
  resolveThreadForCaller,
  threadClosed,
  type AssistedSellingCallerScope,
} from './threads'

const logger = createLogger('assisted_selling').child({ component: 'proposals' })

export const ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES = ['assisted_selling.proposals.author', 'cart.proposals.author']

export const PROPOSAL_IDEMPOTENCY_UNIQUE_INDEX = 'assisted_selling_proposals_thread_idempotency_key_unique'

type RecordScope = { tenantId: string; organizationId: string }

/** The `201` body of authoring and re-author, stored verbatim as `response_snapshot` (spec §6.3). */
export type AssistedSellingProposalSnapshot = {
  proposalId: string
  proposalCartId: string
  messageId: string
  expiresAt: string
  rejectedLines: CartProposalRejectedLine[]
}

export type AssistedSellingProposalAuthorResult = AssistedSellingProposalSnapshot & { replayed: boolean }

export function proposalNotFound(): CrudHttpError {
  return new CrudHttpError(404, { error: 'assisted_selling.errors.proposal_not_found', code: 'proposal_not_found' })
}

export function proposalNotLive(status: string): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.proposal_not_live', code: 'proposal_not_live', status })
}

function proposalAlreadyResolved(status: string): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.proposal_already_resolved', code: 'proposal_already_resolved', status })
}

function proposalAlreadyAccepted(): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.proposal_already_accepted', code: 'proposal_already_accepted' })
}

function proposalAlreadySuperseded(): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.proposal_already_superseded', code: 'proposal_already_superseded' })
}

function proposalEmptyOldCart(): CrudHttpError {
  return new CrudHttpError(422, { error: 'assisted_selling.errors.proposal_empty', code: 'proposal_empty', rejectedLines: [] })
}

function idempotencyKeyMismatch(): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.idempotency_key_mismatch', code: 'idempotency_key_mismatch' })
}

function assistedSellingUnavailable(): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.assisted_selling_unavailable', code: 'assisted_selling_unavailable' })
}

function cartReadUnavailable(): CrudHttpError {
  return new CrudHttpError(503, { error: 'assisted_selling.errors.cart_read_unavailable', code: 'cart_read_unavailable' })
}

function cartNotFound(): CrudHttpError {
  return new CrudHttpError(404, { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' })
}

/** More lines than the store allows is a validation error on `lines`, before any cart call (§8.9). */
export function tooManyProposalLines(maximum: number): z.ZodError {
  return new z.ZodError([
    {
      code: 'too_big',
      origin: 'array',
      maximum,
      inclusive: true,
      path: ['lines'],
      message: `Too big: expected array to have <=${maximum} items`,
      input: undefined,
    },
  ])
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

function scopeOf(record: RecordScope): RecordScope {
  return { tenantId: record.tenantId, organizationId: record.organizationId }
}

/**
 * Nested cart commands run in the record's organization (spec §6.3, rev 6.10): `cart.proposal.create`
 * takes its author scope from the selected organization and `cart.proposal.reject` checks it.
 */
function nestedCartContext(ctx: CommandRuntimeContext, organizationId: string): CommandRuntimeContext {
  return { ...ctx, selectedOrganizationId: organizationId, organizationScope: null }
}

async function executeCartCommand<TInput, TResult>(
  ctx: CommandRuntimeContext,
  organizationId: string,
  commandId: string,
  input: TInput,
): Promise<TResult> {
  const commandBus = ctx.container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<TInput, TResult>(commandId, { input, ctx: nestedCartContext(ctx, organizationId) })
    return result
  } catch (error) {
    return mapCartProposalError(error)
  }
}

export async function rejectProposalCart(
  ctx: CommandRuntimeContext,
  scope: RecordScope,
  proposalCartId: string,
): Promise<CartProposalRejectCommandResult> {
  return executeCartCommand<CartProposalRejectCommandInput, CartProposalRejectCommandResult>(
    ctx,
    scope.organizationId,
    CART_PROPOSAL_REJECT_COMMAND_ID,
    { proposalCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, rejectedBy: 'author' },
  )
}

/**
 * Compensation for a proposal cart no local row will reference (spec §6.3, I3). A failure is
 * reported and swallowed: the orphan is listed nowhere and expires at its own `expires_at`.
 */
export async function rejectProposalCartBestEffort(ctx: CommandRuntimeContext, scope: RecordScope, proposalCartId: string): Promise<void> {
  try {
    await rejectProposalCart(ctx, scope, proposalCartId)
  } catch (error) {
    logger.error('could not reject an orphaned proposal cart', { proposalCartId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.proposal_cart_compensation_failed' })
  }
}

export async function findProposalByIdempotencyKey(
  em: EntityManager,
  thread: RecordScope & { id: string },
  idempotencyKey: string,
): Promise<AssistedSellingProposal | null> {
  return findOneWithDecryption(
    em,
    AssistedSellingProposal,
    { tenantId: thread.tenantId, organizationId: thread.organizationId, threadId: thread.id, idempotencyKey, deletedAt: null },
    undefined,
    scopeOf(thread),
  )
}

function snapshotOf(proposal: AssistedSellingProposal): AssistedSellingProposalSnapshot {
  const stored = proposal.responseSnapshot as Partial<AssistedSellingProposalSnapshot> | null | undefined
  return {
    proposalId: stored?.proposalId ?? proposal.id,
    proposalCartId: stored?.proposalCartId ?? proposal.proposalCartId,
    messageId: stored?.messageId ?? '',
    expiresAt: stored?.expiresAt ?? proposal.expiresAt.toISOString(),
    rejectedLines: stored?.rejectedLines ?? [],
  }
}

/** A replayed key: the same digest answers the stored snapshot, another digest `409` (S23). */
export function replayOrMismatch(existing: AssistedSellingProposal, requestDigest: string): AssistedSellingProposalAuthorResult {
  if (existing.requestDigest !== requestDigest) throw idempotencyKeyMismatch()
  return { ...snapshotOf(existing), replayed: true }
}

/**
 * Spec §6.1: every proposal path resolves the record within the caller's tenant and organizations.
 * A miss, another organization's proposal and an unknown id answer the same `404`.
 */
export async function resolveProposalForCaller(
  em: EntityManager,
  scope: AssistedSellingCallerScope,
  proposalId: string,
): Promise<AssistedSellingProposal> {
  if (Array.isArray(scope.organizationIds) && scope.organizationIds.length === 0) throw proposalNotFound()
  const where: Record<string, unknown> = { id: proposalId, tenantId: scope.tenantId, deletedAt: null }
  if (Array.isArray(scope.organizationIds)) where.organizationId = { $in: scope.organizationIds }
  const decryptionOrganizationId =
    Array.isArray(scope.organizationIds) && scope.organizationIds.length === 1 ? scope.organizationIds[0] : null
  const proposal = await findOneWithDecryption(em, AssistedSellingProposal, where, undefined, {
    tenantId: scope.tenantId,
    organizationId: decryptionOrganizationId,
  })
  if (!proposal) throw proposalNotFound()
  return proposal
}

/** The §8.1 login-merge path: another target basket and buyer, an author who keeps their participant. */
export type AssistedSellingMergeTarget = {
  targetCartId: string
  targetBuyer: AssistedSellingTargetBuyer
}

export type PerformAuthorProposalParams = {
  ctx: CommandRuntimeContext
  thread: AssistedSellingThread
  lines: CartProposalCreateLine[]
  note?: string | null
  idempotencyKey: string
  requestDigest: string
  authorActorId: string
  merge?: AssistedSellingMergeTarget
}

type AuthorWrittenOutcome = {
  kind: 'written'
  thread: AssistedSellingThread
  snapshot: AssistedSellingProposalSnapshot
  participantId: string
  joined: boolean
}

type AuthorWriteOutcome = { kind: 'winner'; winner: AssistedSellingProposal } | AuthorWrittenOutcome

/** What the latest write attempt staged, kept past a thrown commit so a landed write can be reconciled. */
type AuthorWriteAttempt = { staged: AuthorWrittenOutcome | null }

async function writeAuthoredProposal(
  em: EntityManager,
  params: PerformAuthorProposalParams,
  targetCartId: string,
  created: CartProposalCreateCommandResult,
  attempt: AuthorWriteAttempt,
): Promise<AuthorWriteOutcome> {
  const { thread, authorActorId, idempotencyKey, requestDigest, merge } = params
  attempt.staged = null
  let outcome: AuthorWriteOutcome | null = null
  let counted: { thread: AssistedSellingThread; now: Date } | null = null
  await withAtomicFlush(
    em,
    [
      async () => {
        const locked = await lockThreadForWrite(em, thread)
        if (!merge && locked.status !== 'open') throw threadClosed()
        const winner = await findProposalByIdempotencyKey(em, locked, idempotencyKey)
        if (winner) {
          outcome = { kind: 'winner', winner }
          return
        }
        let participantId: string
        let joined = false
        if (merge) {
          const { participant, isNew } = await resolveOrBuildRepParticipant(em, { ...scopeOf(locked), threadId: locked.id }, authorActorId)
          if (isNew) em.persist(participant)
          participantId = participant.id
        } else {
          const present = await findRepParticipant(em, locked, authorActorId)
          const joinOutcome = present && !present.leftAt
            ? { participant: present, joined: false }
            : await joinThreadAsRep(em, locked, authorActorId)
          participantId = joinOutcome.participant.id
          joined = joinOutcome.joined
        }

        const now = new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1))
        const proposalId = randomUUID()
        const messageId = randomUUID()
        const expiresAt = new Date(created.expiresAt)
        const snapshot: AssistedSellingProposalSnapshot = {
          proposalId,
          proposalCartId: created.proposalCartId,
          messageId,
          expiresAt: expiresAt.toISOString(),
          rejectedLines: created.rejectedLines ?? [],
        }
        const proposal = em.create(AssistedSellingProposal, {
          id: proposalId,
          tenantId: locked.tenantId,
          organizationId: locked.organizationId,
          threadId: locked.id,
          proposalCartId: created.proposalCartId,
          targetCartId,
          authoredByActorType: 'rep' as const,
          authoredByActorId: authorActorId,
          status: 'published' as const,
          publishedAt: now,
          expiresAt,
          idempotencyKey,
          requestDigest,
          responseSnapshot: snapshot,
          createdAt: now,
          updatedAt: now,
        })
        const message = em.create(AssistedSellingMessage, {
          id: messageId,
          tenantId: locked.tenantId,
          organizationId: locked.organizationId,
          threadId: locked.id,
          participantId,
          body: params.note?.trim() ?? '',
          bodyFormat: 'text' as const,
          proposalId,
          sentAt: now,
          createdAt: now,
          updatedAt: now,
        })
        locked.lastActivityAt = now
        locked.updatedAt = now
        em.persist(proposal)
        em.persist(message)
        em.persist(locked)
        counted = { thread: locked, now }
        const written: AuthorWrittenOutcome = { kind: 'written', thread: locked, snapshot, participantId, joined }
        outcome = written
        attempt.staged = written
      },
      async () => {
        const pending = counted as { thread: AssistedSellingThread; now: Date } | null
        if (pending) await applyLiveProposalCountDelta(em, pending.thread, 1, pending.now)
      },
    ],
    { transaction: true, label: 'assisted_selling.proposal.author' },
  )
  const finished = outcome as AuthorWriteOutcome | null
  if (!finished) throw new Error('[internal] proposal authoring finished without an outcome')
  return finished
}

/** One retry after a lost participant race (#9359): the winner's row is read under the lock. */
async function writeWithParticipantRetry(
  params: PerformAuthorProposalParams,
  targetCartId: string,
  created: CartProposalCreateCommandResult,
  attempt: AuthorWriteAttempt,
): Promise<AuthorWriteOutcome> {
  try {
    // A fresh unit of work per attempt: the rolled-back attempt must not leave managed rows behind.
    return await writeAuthoredProposal(forkEm(params.ctx), params, targetCartId, created, attempt)
  } catch (error) {
    if (!isUniqueViolation(error, PARTICIPANT_UNIQUE_INDEX)) throw error
    // Retry outside the identity map of the rolled-back participant insertion.
    return writeAuthoredProposal(forkEm(params.ctx), params, targetCartId, created, attempt)
  }
}

/**
 * Spec §6.3 in full, shared by authoring, re-author and the login-merge re-author. The caller has
 * resolved the thread and checked the features in its organization.
 */
export async function performAuthorProposal(params: PerformAuthorProposalParams): Promise<AssistedSellingProposalAuthorResult> {
  const { ctx, thread, lines, idempotencyKey, requestDigest, merge } = params
  const threadScope = scopeOf(thread)

  // Read the replay outside the request identity map so a committed winner is always visible.
  const existing = await findProposalByIdempotencyKey(forkEm(ctx), thread, idempotencyKey)
  if (existing) return replayOrMismatch(existing, requestDigest)

  if (!merge && thread.status !== 'open') throw threadClosed()

  // Settings are read on their own unit of work, never cached on the request EntityManager.
  const settings = await resolveEffectiveAssistedSellingSettings(forkEm(ctx), { ...threadScope, storeId: thread.storeId })
  if (settings.mode !== 'rep') throw assistedSellingUnavailable()
  if (lines.length > settings.maxProposalLines) throw tooManyProposalLines(settings.maxProposalLines)

  const targetCartId = merge?.targetCartId ?? thread.buyerCartId
  const cartService = resolveCartService(ctx.container)
  if (!cartService?.getForOrganizations) throw cartReadUnavailable()
  const basket = await cartService.getForOrganizations({
    tenantId: thread.tenantId,
    organizationIds: [thread.organizationId],
    cartId: targetCartId,
  })
  if (!basket || basket.tenantId !== thread.tenantId || basket.kind !== 'basket') throw cartNotFound()
  if (basket.storeId !== thread.storeId) throw assortmentScopeUnavailable()

  const buyer: AssistedSellingTargetBuyer = merge?.targetBuyer ?? {
    customerId: basket.customerId ?? null,
    customerUserId: basket.customerUserId ?? null,
  }
  const buyerContext = await resolveTargetBuyerContext(ctx.container, { ...threadScope, storeId: thread.storeId }, buyer)

  const created = await executeCartCommand<CartProposalCreateCommandInput, CartProposalCreateCommandResult>(
    ctx,
    thread.organizationId,
    CART_PROPOSAL_CREATE_COMMAND_ID,
    { targetCartId, lines, ttlSeconds: settings.proposalTtlSeconds, buyerContext },
  )

  const attempt: AuthorWriteAttempt = { staged: null }
  let outcome: AuthorWriteOutcome
  try {
    outcome = await writeWithParticipantRetry(params, targetCartId, created, attempt)
  } catch (error) {
    return reconcileFailedAuthoring(params, created, attempt, error)
  }

  if (outcome.kind === 'winner') {
    await rejectProposalCartBestEffort(ctx, threadScope, created.proposalCartId)
    return replayOrMismatch(outcome.winner, requestDigest)
  }

  return publishAuthoredOutcome(outcome)
}

async function publishAuthoredOutcome(outcome: AuthorWrittenOutcome): Promise<AssistedSellingProposalAuthorResult> {
  if (outcome.joined) await emitParticipantJoined(outcome.thread, outcome.participantId)
  await emitProposalAuthored(outcome.thread, outcome.snapshot)
  return { ...outcome.snapshot, replayed: false }
}

async function emitProposalAuthored(
  thread: RecordScope & { id: string },
  snapshot: Pick<AssistedSellingProposalSnapshot, 'proposalId' | 'messageId'>,
): Promise<void> {
  const emitScope = scopeOf(thread)
  await emitAssistedSellingEvent(
    'assisted_selling.proposal.published',
    { threadId: thread.id, proposalId: snapshot.proposalId, ...emitScope },
    emitScope,
  )
  await emitAssistedSellingEvent(
    'assisted_selling.message.posted',
    { threadId: thread.id, messageId: snapshot.messageId, ...emitScope },
    emitScope,
  )
}

/**
 * A thrown write does not prove a rollback: the commit may have landed with its acknowledgement
 * lost. The durable row under the key decides — our own cart there means this write committed and
 * its cart stays, and the staged outcome of that write (its implicit join included) is published;
 * only a cart proven unreferenced is rejected; an unreadable outcome leaves it be.
 */
async function reconcileFailedAuthoring(
  params: PerformAuthorProposalParams,
  created: CartProposalCreateCommandResult,
  attempt: AuthorWriteAttempt,
  error: unknown,
): Promise<AssistedSellingProposalAuthorResult> {
  const { ctx, thread, idempotencyKey, requestDigest } = params
  let durable: AssistedSellingProposal | null
  try {
    durable = await findProposalByIdempotencyKey(forkEm(ctx), thread, idempotencyKey)
  } catch (lookupError) {
    logger.error('could not establish the outcome of a failed proposal write; leaving its cart', {
      proposalCartId: created.proposalCartId,
      err: lookupError,
    })
    getTelemetryRuntime()?.reportError(lookupError, { module: 'assisted_selling', code: 'assisted_selling.proposal_write_outcome_unknown' })
    throw error
  }
  if (durable && durable.proposalCartId === created.proposalCartId) {
    const staged = attempt.staged
    if (staged && staged.snapshot.proposalId === durable.id) return publishAuthoredOutcome(staged)
    const snapshot = snapshotOf(durable)
    await emitProposalAuthored(thread, snapshot)
    return { ...snapshot, replayed: false }
  }
  await rejectProposalCartBestEffort(ctx, scopeOf(thread), created.proposalCartId)
  if (durable) return replayOrMismatch(durable, requestDigest)
  throw error
}

export function normalizeProposalNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim()
  return trimmed ? trimmed : null
}

export type AssistedSellingProposalAuthorInput = AssistedSellingCallerScope & {
  threadId: string
  lines: CartProposalCreateLine[]
  note?: string
  idempotencyKey: string
}

const authorProposalCommand: CommandHandler<AssistedSellingProposalAuthorInput, AssistedSellingProposalAuthorResult> = {
  id: 'assisted_selling.proposal.author',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const authorActorId = requireActorId(ctx)
    const thread = await resolveThreadForCaller(forkEm(ctx), input, input.threadId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES, thread.organizationId)
    const note = normalizeProposalNote(input.note)
    return performAuthorProposal({
      ctx,
      thread,
      lines: input.lines,
      note,
      idempotencyKey: input.idempotencyKey,
      requestDigest: computeAssistedSellingRequestDigest({ lines: input.lines, note }),
      authorActorId,
    })
  },
}

/**
 * The author-side reject (spec §6.4): a cart already `abandoned` is this module's own earlier
 * ending and lets the caller resume; any other resolved outcome won and refuses with its status.
 */
async function rejectOwnProposalCart(ctx: CommandRuntimeContext, proposal: AssistedSellingProposal): Promise<void> {
  const rejected = await rejectProposalCart(ctx, scopeOf(proposal), proposal.proposalCartId)
  if (rejected.alreadyResolved && rejected.status !== 'abandoned') throw proposalAlreadyResolved(rejected.status)
}

/**
 * Conditional `published → withdrawn` of one proposal and, only when it matched, the `−1` delta in
 * the same transaction. Returns whether this caller made the transition.
 */
export async function claimProposalWithdrawn(
  em: EntityManager,
  proposal: Pick<AssistedSellingProposal, 'id' | 'tenantId' | 'organizationId' | 'threadId'>,
  extraWhere: Record<string, unknown> = {},
  label = 'assisted_selling.proposal.withdraw',
): Promise<Date | null> {
  let claimedAt: Date | null = null
  await withAtomicFlush(
    em,
    [
      async () => {
        const now = new Date()
        const claimed = await em.nativeUpdate(
          AssistedSellingProposal,
          { id: proposal.id, tenantId: proposal.tenantId, organizationId: proposal.organizationId, status: 'published', ...extraWhere },
          { status: 'withdrawn' as const, resolvedAt: now, updatedAt: now },
        )
        if (claimed > 0) claimedAt = now
      },
      async () => {
        const now = claimedAt as Date | null
        if (now) {
          await applyLiveProposalCountDelta(
            em,
            { id: proposal.threadId, tenantId: proposal.tenantId, organizationId: proposal.organizationId },
            -1,
            now,
          )
        }
      },
    ],
    { transaction: true, label },
  )
  return claimedAt
}

async function readCommittedProposal(
  ctx: CommandRuntimeContext,
  proposal: Pick<AssistedSellingProposal, 'id' | 'tenantId' | 'organizationId'>,
): Promise<AssistedSellingProposal | null> {
  // Read the committed row outside any identity map that may still hold a stale copy.
  return findOneWithDecryption(
    forkEm(ctx),
    AssistedSellingProposal,
    { id: proposal.id, tenantId: proposal.tenantId, organizationId: proposal.organizationId },
    undefined,
    scopeOf(proposal),
  )
}

async function readProposalStatus(ctx: CommandRuntimeContext, proposal: AssistedSellingProposal): Promise<string> {
  const current = await readCommittedProposal(ctx, proposal)
  return current?.status ?? proposal.status
}

async function emitProposalWithdrawn(proposal: Pick<AssistedSellingProposal, 'id' | 'tenantId' | 'organizationId' | 'threadId'>): Promise<void> {
  const scope = scopeOf(proposal)
  await emitAssistedSellingEvent(
    'assisted_selling.proposal.withdrawn',
    { threadId: proposal.threadId, proposalId: proposal.id, ...scope },
    scope,
  )
}

export type AssistedSellingProposalWithdrawInput = AssistedSellingCallerScope & {
  proposalId: string
  updatedAt?: string
}

export type AssistedSellingProposalWithdrawResult = {
  proposalId: string
  threadId: string
  organizationId: string
  status: 'withdrawn'
  updatedAt: string
}

const withdrawProposalCommand: CommandHandler<AssistedSellingProposalWithdrawInput, AssistedSellingProposalWithdrawResult> = {
  id: 'assisted_selling.proposal.withdraw',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    requireActorId(ctx)
    const proposal = await resolveProposalForCaller(forkEm(ctx), input, input.proposalId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES, proposal.organizationId)
    const expected = input.updatedAt?.trim() || readOptimisticLockExpected(ctx.request ?? null)
    if (expected) await enforceAssistedSellingOptimisticLock(ctx, proposal, ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND, expected)
    if (proposal.status !== 'published') throw proposalNotLive(proposal.status)

    await rejectOwnProposalCart(ctx, proposal)

    // A fresh unit of work for the conditional claim, apart from the lookup's identity map.
    const claimedAt = await claimProposalWithdrawn(forkEm(ctx), proposal)
    if (!claimedAt) throw proposalNotLive(await readProposalStatus(ctx, proposal))

    await emitProposalWithdrawn(proposal)
    return {
      proposalId: proposal.id,
      threadId: proposal.threadId,
      organizationId: proposal.organizationId,
      status: 'withdrawn',
      updatedAt: claimedAt.toISOString(),
    }
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('assisted_selling.audit.proposal.withdraw', 'Withdraw proposal'),
      resourceKind: ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND,
      resourceId: result.proposalId,
      tenantId: input.tenantId,
      organizationId: result.organizationId,
      changes: { status: result.status },
    }
  },
}

type ProposalRef = Pick<AssistedSellingProposal, 'id' | 'tenantId' | 'organizationId' | 'threadId'>

/**
 * One transaction: links the successor onto the old row only while it is still exactly as read
 * (compare-and-swap); a live old row also moves to `superseded` with the `−1` delta. Returns
 * whether this caller won.
 */
async function linkSuccessorAtomically(
  ctx: CommandRuntimeContext,
  oldProposal: ProposalRef,
  originalStatus: AssistedSellingProposal['status'],
  successorProposalId: string,
): Promise<boolean> {
  const wasLive = originalStatus === 'published'
  // A fresh unit of work: the compare-and-swap must not see rows cached by the lookups.
  const em = forkEm(ctx)
  let linkedAt: Date | null = null
  await withAtomicFlush(
    em,
    [
      async () => {
        const now = new Date()
        const affected = await em.nativeUpdate(
          AssistedSellingProposal,
          {
            id: oldProposal.id,
            tenantId: oldProposal.tenantId,
            organizationId: oldProposal.organizationId,
            status: originalStatus,
            supersededByProposalId: null,
          },
          { supersededByProposalId: successorProposalId, updatedAt: now, ...(wasLive ? { status: 'superseded' as const, resolvedAt: now } : {}) },
        )
        if (affected > 0) linkedAt = now
      },
      async () => {
        const now = linkedAt as Date | null
        if (now && wasLive) {
          await applyLiveProposalCountDelta(
            em,
            { id: oldProposal.threadId, tenantId: oldProposal.tenantId, organizationId: oldProposal.organizationId },
            -1,
            now,
          )
        }
      },
    ],
    { transaction: true, label: 'assisted_selling.proposal.link_successor' },
  )
  return linkedAt !== null
}

async function emitProposalSuperseded(oldProposal: ProposalRef): Promise<void> {
  const scope = scopeOf(oldProposal)
  await emitAssistedSellingEvent(
    'assisted_selling.proposal.superseded',
    { threadId: oldProposal.threadId, proposalId: oldProposal.id, ...scope },
    scope,
  )
}

/** Whether the committed old row already points at this successor (a same-key request linked it). */
async function isLinkedTo(ctx: CommandRuntimeContext, oldProposal: ProposalRef, successorProposalId: string): Promise<boolean> {
  const current = await readCommittedProposal(ctx, oldProposal)
  return current?.supersededByProposalId === successorProposalId
}

/**
 * A replayed re-author: the successor committed, but the old row may still lack its link. Re-runs
 * the compare-and-swap and finishes what the first attempt never reached. An `accepted` old row is
 * never linked (its lines are in the buyer's basket), and a successor that was discarded is never
 * linked. Returns whether the replayed answer still stands: `false` when the first attempt ended
 * without a linked successor.
 */
async function completeReplayedSupersede(
  ctx: CommandRuntimeContext,
  oldProposal: AssistedSellingProposal,
  successorProposalId: string,
): Promise<boolean> {
  if (oldProposal.id === successorProposalId) return true
  if (oldProposal.supersededByProposalId) return oldProposal.supersededByProposalId === successorProposalId
  if (oldProposal.status === 'accepted') return true
  const successor = await readCommittedProposal(ctx, { id: successorProposalId, ...scopeOf(oldProposal) })
  if (!successor || successor.status !== 'published') return isLinkedTo(ctx, oldProposal, successorProposalId)
  const wasLive = oldProposal.status === 'published'
  const linked = await linkSuccessorAtomically(ctx, oldProposal, oldProposal.status, successorProposalId)
  if (!linked) return isLinkedTo(ctx, oldProposal, successorProposalId)
  if (wasLive) {
    await rejectProposalCartBestEffort(ctx, scopeOf(oldProposal), oldProposal.proposalCartId)
    await emitProposalSuperseded(oldProposal)
  }
  return true
}

/**
 * A just-authored successor that must not stay live (lost compare-and-swap, or a failure while
 * linking): rejects its cart and withdraws its row, undoing its own count bump once.
 */
async function discardUnlinkedSuccessor(
  ctx: CommandRuntimeContext,
  thread: RecordScope & { id: string },
  successor: AssistedSellingProposalSnapshot,
): Promise<void> {
  await rejectProposalCartBestEffort(ctx, scopeOf(thread), successor.proposalCartId)
  const ref = { id: successor.proposalId, ...scopeOf(thread), threadId: thread.id }
  try {
    // A fresh unit of work for the claim, apart from the identity map of the failed link.
    const claimedAt = await claimProposalWithdrawn(forkEm(ctx), ref, {}, 'assisted_selling.proposal.discard_successor')
    if (claimedAt) await emitProposalWithdrawn(ref)
  } catch (error) {
    logger.error('could not withdraw an unlinked successor proposal', { proposalId: successor.proposalId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.proposal_successor_discard_failed' })
  }
}

/**
 * The old cart was rejected but no successor was authored: mirror that on the old row
 * (`withdrawn`, `−1` once) so no `published` row points at a dead cart. Reported and swallowed,
 * so the authoring error reaches the caller.
 */
async function withdrawRejectedOldProposal(ctx: CommandRuntimeContext, oldProposal: ProposalRef): Promise<void> {
  try {
    // A fresh unit of work: the failed authoring attempt may have left a rolled-back identity map.
    const claimedAt = await claimProposalWithdrawn(
      forkEm(ctx),
      oldProposal,
      { supersededByProposalId: null },
      'assisted_selling.proposal.withdraw_rejected_old',
    )
    if (claimedAt) await emitProposalWithdrawn(oldProposal)
  } catch (error) {
    logger.error('could not withdraw a rejected proposal after a failed re-author', { proposalId: oldProposal.id, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.proposal_withdraw_compensation_failed' })
  }
}

type SupersedeOutcome = { result: AssistedSellingProposalAuthorResult; linked: boolean }

/**
 * Spec §6.4 saga after the guards and pre-checks: reject a live old cart first, author the
 * successor, link it with a compare-and-swap. A compare-and-swap lost to a same-key request that
 * linked this very successor counts as linked; one lost to another successor discards only this
 * call's own successor and reports `linked: false`.
 */
async function supersedeProposal(
  params: Omit<PerformAuthorProposalParams, 'requestDigest'> & {
    oldProposal: AssistedSellingProposal
    requestDigest: string
  },
): Promise<SupersedeOutcome> {
  const { ctx, oldProposal, thread } = params
  const originalStatus = oldProposal.status
  const wasLive = originalStatus === 'published'
  if (wasLive) await rejectOwnProposalCart(ctx, oldProposal)

  let result: AssistedSellingProposalAuthorResult
  try {
    result = await performAuthorProposal(params)
  } catch (error) {
    if (wasLive) await withdrawRejectedOldProposal(ctx, oldProposal)
    throw error
  }
  if (result.replayed) {
    return { result, linked: await completeReplayedSupersede(ctx, oldProposal, result.proposalId) }
  }

  let linked: boolean
  try {
    linked = await linkSuccessorAtomically(ctx, oldProposal, originalStatus, result.proposalId)
  } catch (error) {
    await discardUnlinkedSuccessor(ctx, thread, result)
    if (wasLive) await withdrawRejectedOldProposal(ctx, oldProposal)
    throw error
  }
  if (!linked) {
    if (await isLinkedTo(ctx, oldProposal, result.proposalId)) return { result, linked: true }
    await discardUnlinkedSuccessor(ctx, thread, result)
    return { result, linked: false }
  }
  if (wasLive) await emitProposalSuperseded(oldProposal)
  return { result, linked: true }
}

async function readOldProposalLines(ctx: CommandRuntimeContext, oldProposal: AssistedSellingProposal): Promise<CartProposalCreateLine[]> {
  const cartService = resolveCartService(ctx.container)
  if (!cartService?.getProposalCartLines) throw cartReadUnavailable()
  const lines = await cartService.getProposalCartLines({
    tenantId: oldProposal.tenantId,
    organizationId: oldProposal.organizationId,
    proposalCartId: oldProposal.proposalCartId,
  })
  return lines.map((line) => ({
    productId: line.productId,
    variantId: line.variantId ?? null,
    quantity: line.quantity,
    configuration: line.configuration ?? null,
  }))
}

export type AssistedSellingProposalReauthorInput = AssistedSellingCallerScope & {
  proposalId: string
  idempotencyKey: string
  note?: string
}

export type AssistedSellingProposalReauthorResult = AssistedSellingProposalAuthorResult & {
  previousProposalId: string
  organizationId: string
}

const reauthorProposalCommand: CommandHandler<AssistedSellingProposalReauthorInput, AssistedSellingProposalReauthorResult> = {
  id: 'assisted_selling.proposal.reauthor',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const authorActorId = requireActorId(ctx)
    // Lookups on their own unit of work, apart from the request identity map.
    const lookupEm = forkEm(ctx)
    const oldProposal = await resolveProposalForCaller(lookupEm, input, input.proposalId)
    const thread = await findOneWithDecryption(
      lookupEm,
      AssistedSellingThread,
      { id: oldProposal.threadId, tenantId: oldProposal.tenantId, organizationId: oldProposal.organizationId, deletedAt: null },
      undefined,
      scopeOf(oldProposal),
    )
    if (!thread) throw proposalNotFound()
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES, oldProposal.organizationId)

    const note = normalizeProposalNote(input.note)
    const requestDigest = computeAssistedSellingRequestDigest({ reauthorOf: oldProposal.id, note })
    const previous = { previousProposalId: oldProposal.id, organizationId: oldProposal.organizationId }
    // Read the replay outside the lookup identity map so a committed winner is always visible.
    const existing = await findProposalByIdempotencyKey(forkEm(ctx), thread, input.idempotencyKey)
    if (existing) {
      const replay = replayOrMismatch(existing, requestDigest)
      if (!(await completeReplayedSupersede(ctx, oldProposal, existing.id))) throw proposalAlreadySuperseded()
      return { ...replay, ...previous }
    }

    if (oldProposal.status === 'accepted') throw proposalAlreadyAccepted()
    if (oldProposal.supersededByProposalId) throw proposalAlreadySuperseded()
    if (thread.status !== 'open') throw threadClosed()

    // Settings are read on their own unit of work, never cached on the request EntityManager.
    const settings = await resolveEffectiveAssistedSellingSettings(forkEm(ctx), { ...scopeOf(thread), storeId: thread.storeId })
    if (settings.mode !== 'rep') throw assistedSellingUnavailable()
    const lines = await readOldProposalLines(ctx, oldProposal)
    if (lines.length === 0) throw proposalEmptyOldCart()
    if (lines.length > settings.maxProposalLines) throw tooManyProposalLines(settings.maxProposalLines)

    const { result, linked } = await supersedeProposal({
      ctx,
      thread,
      oldProposal,
      lines,
      note,
      idempotencyKey: input.idempotencyKey,
      requestDigest,
      authorActorId,
    })
    if (!linked) throw proposalAlreadySuperseded()
    return { ...result, ...previous }
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('assisted_selling.audit.proposal.reauthor', 'Re-author proposal'),
      resourceKind: ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND,
      resourceId: result.previousProposalId,
      tenantId: input.tenantId,
      organizationId: result.organizationId,
      changes: { newProposalId: result.proposalId },
    }
  },
}

export type AssistedSellingMergeReauthorParams = {
  ctx: CommandRuntimeContext
  oldProposal: AssistedSellingProposal
  thread: AssistedSellingThread
  lines: CartProposalCreateLine[]
  targetCartId: string
  targetBuyer: AssistedSellingTargetBuyer
  idempotencyKey: string
}

export type AssistedSellingMergeReauthorResult = AssistedSellingProposalAuthorResult & { linked: boolean }

/**
 * Spec §8.1 login-merge re-author (caller in AS4, which builds `ctx`). Runs §6.3 in full against the
 * merged basket and its buyer, as the old proposal's author, on a thread that may be closed. Rejects
 * the old cart first, like the staff path. A lost compare-and-swap discards only its own successor
 * and returns `linked: false` without throwing.
 */
export async function reauthorProposalForMergeRetarget(params: AssistedSellingMergeReauthorParams): Promise<AssistedSellingMergeReauthorResult> {
  const { ctx, oldProposal, thread, lines, targetCartId, targetBuyer, idempotencyKey } = params
  if (oldProposal.status === 'accepted') throw proposalAlreadyAccepted()
  const { result, linked } = await supersedeProposal({
    ctx,
    thread,
    oldProposal,
    lines,
    note: null,
    idempotencyKey,
    requestDigest: computeAssistedSellingRequestDigest({ reauthorOnMergeOf: oldProposal.id, targetCartId }),
    authorActorId: oldProposal.authoredByActorId,
    merge: { targetCartId, targetBuyer },
  })
  return { ...result, linked }
}

registerCommand(authorProposalCommand)
registerCommand(withdrawProposalCommand)
registerCommand(reauthorProposalCommand)

export { authorProposalCommand, withdrawProposalCommand, reauthorProposalCommand }
