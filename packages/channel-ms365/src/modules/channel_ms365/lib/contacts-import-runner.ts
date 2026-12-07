/**
 * The Microsoft 365 contacts import attempt (spec § Import flow): row lease,
 * keepalive, worker-side gates, the per-item link / re-match / company checks /
 * pending link / company / person / finalize sequence, and the terminal writes.
 * The queue worker resolves the DI services and delegates here, so every
 * collaborator can be replaced in unit tests.
 */

import { randomUUID } from 'crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { ProgressService, ProgressServiceContext } from '@open-mercato/core/modules/progress/lib/progressService'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import type { CommandExecutionOptions, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Ms365ContactImportLink, Ms365ContactImportResultEntry } from '../data/entities'
import { contactImportItemsSchema, type ContactImportItem } from '../data/validators'
import {
  acquireContactImportLease,
  appendContactImportResult,
  failContactImportAttempt,
  finalizeContactImportItem,
  findContactImport,
  findContactImportLink,
  finishContactImportAttempt,
  hasOtherUserDoneContactImportLink,
  isContactImportLeaseHeld,
  readContactImportLeaseState,
  readContactImportRequestItems,
  recordRejectedContactImportItem,
  resolvePendingContactImportLinkAsExisting,
  touchContactImportLease,
  upsertPendingContactImportLink,
  type ContactImportAttempt,
  type ContactImportLeaseState,
  type ContactImportReconcileCandidate,
  type ContactImportResultCounter,
  type ContactImportScope,
} from './contact-import-store'
import {
  CONTACT_IMPORT_IN_WORKER_PURGE_MAX_BATCHES,
  reconcileContactImport,
  runContactImportRetention,
} from './contact-import-reconciliation'
import {
  MS365_CONTACTS_SOURCE,
  emailDomain,
  mailboxDomains,
  mapCompanyCreateInput,
  mapContactToPersonInput,
  toMatchCandidate,
  type ContactMatchCandidate,
  type Ms365CompanyCreateInput,
} from './contact-mapping'
import {
  classifyContactsGraphError,
  resolveContactsAccess,
  verifyContactsImportChannel,
  type ContactsAccessDeps,
  type ContactsAccessGateCode,
  type ContactsAccessScope,
  type ContactsImportChannelCheckCode,
} from './contacts-access'
import {
  contactsImportJobPayloadSchema,
  enqueueContactsImportRecheck,
  type ContactsImportJobPayload,
} from './contacts-import-queue'
import type { GraphContact, GraphContactsClient } from './graph-contacts-client'
import { GraphApiError } from './graph-request'
import { translateContactsImportError } from './contacts-import-messages'

export const CONTACTS_IMPORT_KEEPALIVE_INTERVAL_MS = 15_000
export const CONTACTS_IMPORT_PROVIDER_FAILURE_LIMIT = 3
export const CONTACTS_IMPORT_COMMAND_REASON = 'channel_ms365.contacts_import'
export const CONTACTS_IMPORT_SYNC_ORIGIN = 'channel_ms365_contacts'
export const CONTACTS_IMPORT_PERSON_CREATE_COMMAND = 'customers.people.create'
export const CONTACTS_IMPORT_COMPANY_CREATE_COMMAND = 'customers.companies.create'
export const CONTACTS_IMPORT_REQUIRED_FEATURES = ['channel_ms365.contacts.import', 'customers.people.manage'] as const
export const CONTACTS_IMPORT_COMPANY_FEATURE = 'customers.companies.manage'

export type ContactsImportJobErrorCode =
  | ContactsAccessGateCode
  | 'permission_revoked'
  | 'channel_changed'
  | 'crm_unavailable'
  | 'provider_unavailable'
  | 'internal_error'

export type ContactsImportItemCode =
  | 'name_missing'
  | 'recovered'
  | 'possible_duplicate'
  | 'company_gone'
  | 'company_domain_missing'
  | 'command_validation_failed'
  | 'command_forbidden'
  | 'finalize_failed'
  | 'provider_unavailable'

export type ContactsImportItemOutcome =
  | 'created'
  | 'skipped_imported'
  | 'skipped_existing'
  | 'skipped_not_found'
  | 'skipped_unreadable'
  | 'failed'

export type ContactsImportCompanyOutcome = 'linked' | 'created' | 'reused'

export type ContactsImportRunResult =
  | {
      status: 'skipped'
      reason: 'invalid_payload' | 'not_found' | 'terminal' | 'lease_held' | 'recheck_enqueued' | 'recheck_failed' | 'reconciled'
    }
  | { status: 'completed' | 'cancelled' | 'lease_lost' }
  | { status: 'failed'; errorCode: ContactsImportJobErrorCode }

export type ContactsImportStorePort = {
  acquireContactImportLease: typeof acquireContactImportLease
  readContactImportLeaseState: typeof readContactImportLeaseState
  findContactImport: typeof findContactImport
  touchContactImportLease: typeof touchContactImportLease
  isContactImportLeaseHeld: typeof isContactImportLeaseHeld
  finishContactImportAttempt: typeof finishContactImportAttempt
  failContactImportAttempt: typeof failContactImportAttempt
  appendContactImportResult: typeof appendContactImportResult
  findContactImportLink: typeof findContactImportLink
  upsertPendingContactImportLink: typeof upsertPendingContactImportLink
  finalizeContactImportItem: typeof finalizeContactImportItem
  recordRejectedContactImportItem: typeof recordRejectedContactImportItem
  resolvePendingContactImportLinkAsExisting: typeof resolvePendingContactImportLinkAsExisting
  hasOtherUserDoneContactImportLink: typeof hasOtherUserDoneContactImportLink
}

export type ContactsImportProgressPort = Pick<
  ProgressService,
  | 'startJob'
  | 'updateProgress'
  | 'incrementProgress'
  | 'completeJob'
  | 'failJob'
  | 'markCancelled'
  | 'isCancellationRequested'
  | 'touchJobHeartbeat'
  | 'getJob'
>

export type ContactsImportCommandBus = {
  execute(commandId: string, options: CommandExecutionOptions<unknown>): Promise<{ result: unknown }>
}

export type ContactsImportRbacPort = {
  userHasAllFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

export type ContactsImportMatchCompany =
  | { type: 'existing'; domain: string; companies: Array<{ entityId: string }> }
  | { type: 'new'; domain: string }
  | { type: 'none'; reason: string }

export type ContactsImportMatchResult = {
  key: string
  state: 'new' | 'existing'
  existingPeople: Array<{ entityId: string }>
  company: ContactsImportMatchCompany
}

export type ContactsImportMatchSession = {
  matchContacts(candidates: ContactMatchCandidate[]): Promise<ContactsImportMatchResult[]>
  rememberPerson(email: string, entityId: string): void
  rememberCompany(domain: string, entityId: string): void
}

export type ContactsImportMatchService = {
  createMatchSession(
    scope: ContactImportScope,
    options?: { em?: EntityManager; excludeDomains?: string[] },
  ): ContactsImportMatchSession
  filterLivePersonIds(ids: string[], scope: ContactImportScope, options?: { em?: EntityManager }): Promise<string[]>
  describePeople(
    ids: string[],
    scope: ContactImportScope,
    options?: { em?: EntityManager },
  ): Promise<Array<{ entityId: string; source: string | null; createdAt: string }>>
  filterLiveCompanyIds(ids: string[], scope: ContactImportScope, options?: { em?: EntityManager }): Promise<string[]>
}

export type ContactsImportItemAccessCheck = { ok: true } | { ok: false; code: ContactsImportChannelCheckCode }

export type ContactsImportAccess =
  | {
      ok: true
      channelId: string
      mailboxEmails: string[]
      withClient<T>(operation: (client: GraphContactsClient) => Promise<T>): Promise<T>
      /**
       * Per-item re-check before the Graph read: the row's channel is still
       * connected, its own credentials row still holds its mailbox's token, and
       * the token is refreshed when it is inside its refresh window.
       */
      prepareItem(): Promise<ContactsImportItemAccessCheck>
    }
  | { ok: false; code: ContactsAccessGateCode }

export type ContactsImportImporter = { tenantId: string | null; deletedAt: Date | null }

export type ContactsImportReconcileHook = (
  em: EntityManager,
  input: { scope: ContactImportScope; candidate: ContactImportReconcileCandidate },
) => Promise<'failed' | 'cancelled' | null>

export type ContactsImportRunnerDeps = {
  em: EntityManager
  commandContainer: AwilixContainer
  progressService?: ContactsImportProgressPort | null
  commandBus?: ContactsImportCommandBus | null
  rbacService?: ContactsImportRbacPort | null
  matchService?: ContactsImportMatchService | null
  credentialsService?: ContactsAccessDeps['credentialsService']
  store?: Partial<ContactsImportStorePort>
  resolveAccess?: (scope: ContactsAccessScope & { channelId: string }) => Promise<ContactsImportAccess>
  findImporter?: (em: EntityManager, scope: ContactsAccessScope) => Promise<ContactsImportImporter | null>
  runRetention?: (em: EntityManager, scope: ContactImportScope) => Promise<unknown>
  reconcileImport?: ContactsImportReconcileHook
  enqueueRecheck?: (payload: ContactsImportJobPayload) => Promise<unknown>
  hasCommand?: (commandId: string) => boolean
  startKeepalive?: (tick: () => Promise<void>, intervalMs: number) => () => void
  createAttemptId?: () => string
  translateError?: (code: string) => Promise<string>
}

const defaultStore: ContactsImportStorePort = {
  acquireContactImportLease,
  readContactImportLeaseState,
  findContactImport,
  touchContactImportLease,
  isContactImportLeaseHeld,
  finishContactImportAttempt,
  failContactImportAttempt,
  appendContactImportResult,
  findContactImportLink,
  upsertPendingContactImportLink,
  finalizeContactImportItem,
  recordRejectedContactImportItem,
  resolvePendingContactImportLinkAsExisting,
  hasOtherUserDoneContactImportLink,
}

const commandResultSchema = z.object({ entityId: z.string().min(1) })

function isUnreadableContactError(error: unknown): boolean {
  return error instanceof GraphApiError && error.status >= 400 && error.status < 500
}

const logger = createLogger('channel_ms365').child({ component: 'contacts-import' })

class ContactsImportJobError extends Error {
  readonly code: ContactsImportJobErrorCode

  constructor(code: ContactsImportJobErrorCode) {
    super(`[internal] Microsoft 365 contacts import stopped: ${code}`)
    this.name = 'ContactsImportJobError'
    this.code = code
  }
}

class ContactsImportLeaseLost extends Error {
  constructor() {
    super('[internal] Microsoft 365 contacts import lost its lease')
    this.name = 'ContactsImportLeaseLost'
  }
}

/**
 * The terminal row write itself did not commit. Rethrown to the queue, so its
 * retry reaches the row through the lease path and resumes the remaining items.
 */
export class ContactsImportTerminalWriteError extends Error {
  constructor(cause: unknown) {
    super('[internal] Microsoft 365 contacts import could not record its terminal status', { cause })
    this.name = 'ContactsImportTerminalWriteError'
  }
}

function reportError(error: unknown, code: string, attributes: Record<string, string | number | boolean>): void {
  getTelemetryRuntime()?.reportError(error, { module: 'channel_ms365', code, attributes })
}

function isZodError(error: unknown): boolean {
  return error instanceof z.ZodError || (error instanceof Error && error.name === 'ZodError')
}

function classifyCommandRejection(error: unknown): 'command_validation_failed' | 'command_forbidden' | 'company_gone' | null {
  if (isZodError(error)) return 'command_validation_failed'
  const status = isCrudHttpError(error) ? error.status : getCommandInterceptorHttpRejection(error)?.status
  if (status === undefined) return null
  if (status === 403) return 'command_forbidden'
  if (status === 404) return 'company_gone'
  if (status >= 400 && status < 500) return 'command_validation_failed'
  return null
}

function defaultStartKeepalive(tick: () => Promise<void>, intervalMs: number): () => void {
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
  return () => clearInterval(timer)
}

async function defaultFindImporter(em: EntityManager, scope: ContactsAccessScope): Promise<ContactsImportImporter | null> {
  const user = await findOneWithDecryption(
    em,
    User,
    { id: scope.userId },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!user) return null
  return { tenantId: user.tenantId ?? null, deletedAt: user.deletedAt ?? null }
}

function createDefaultAccessResolver(
  em: EntityManager,
  credentialsService: ContactsAccessDeps['credentialsService'],
): (scope: ContactsAccessScope & { channelId: string }) => Promise<ContactsImportAccess> {
  return async ({ channelId, ...scope }) => {
    const access = await resolveContactsAccess(scope, { em, credentialsService })
    if (!access.ok) return { ok: false, code: access.code }
    return {
      ok: true,
      channelId: access.channel.id,
      mailboxEmails: access.mailboxEmails,
      withClient: (operation) => access.withClient(operation),
      prepareItem: async () => {
        const check = await verifyContactsImportChannel(
          { ...scope, channelId },
          { em: em.fork(), credentialsService },
        )
        if (!check.ok) return { ok: false, code: check.code }
        return (await access.renewCredentials(check.credentials)) ? { ok: true } : { ok: false, code: 'reauth_required' }
      },
    }
  }
}

function defaultHasCommand(commandId: string): boolean {
  return commandRegistry.has(commandId)
}

export async function runContactsImport(
  rawPayload: unknown,
  deps: ContactsImportRunnerDeps,
): Promise<ContactsImportRunResult> {
  const parsed = contactsImportJobPayloadSchema.safeParse(rawPayload)
  if (!parsed.success) {
    logger.warn('Skipping a contacts import delivery without a valid payload')
    return { status: 'skipped', reason: 'invalid_payload' }
  }
  const payload = parsed.data
  const store: ContactsImportStorePort = { ...defaultStore, ...deps.store }
  const locator = {
    importId: payload.importId,
    tenantId: payload.scope.tenantId,
    organizationId: payload.scope.organizationId,
  }
  const attempt: ContactImportAttempt = { ...locator, attemptId: (deps.createAttemptId ?? randomUUID)() }

  const acquired = await store.acquireContactImportLease(deps.em, attempt)
  if (!acquired) return handleLeaseNotAcquired(payload, store, deps)
  return new ContactsImportAttemptRun(attempt, store, deps).run()
}

async function reconcileDeadRow(
  state: ContactImportLeaseState,
  scope: ContactImportScope,
  deps: ContactsImportRunnerDeps,
): Promise<ContactsImportRunResult> {
  if (state.status !== 'queued' && state.status !== 'running') return { status: 'skipped', reason: 'terminal' }
  const candidate: ContactImportReconcileCandidate = {
    id: state.id,
    userId: state.userId,
    status: state.status,
    progressJobId: state.progressJobId,
    cancelRequestedAt: state.cancelRequestedAt,
    stale: true,
  }
  const reconcile: ContactsImportReconcileHook = deps.reconcileImport
    ?? ((em, input) => reconcileContactImport(em, { ...input, progressService: deps.progressService ?? null }))
  const outcome = await reconcile(deps.em, { scope, candidate })
  logger.info('Contacts import delivery found a dead row and reconciled it', { importId: state.id, outcome })
  return { status: 'skipped', reason: 'reconciled' }
}

async function handleLeaseNotAcquired(
  payload: ContactsImportJobPayload,
  store: ContactsImportStorePort,
  deps: ContactsImportRunnerDeps,
): Promise<ContactsImportRunResult> {
  const scope = { tenantId: payload.scope.tenantId, organizationId: payload.scope.organizationId }
  const state = await store.readContactImportLeaseState(deps.em, { ...scope, importId: payload.importId })
  if (!state) return { status: 'skipped', reason: 'not_found' }
  if (state.status !== 'queued' && state.status !== 'running') return { status: 'skipped', reason: 'terminal' }
  if (state.dead) return reconcileDeadRow(state, scope, deps)
  if (state.status !== 'running') return { status: 'skipped', reason: 'lease_held' }
  if (payload.recheck) {
    logger.info('Contacts import re-check found a live attempt and exits', { importId: payload.importId })
    return { status: 'skipped', reason: 'lease_held' }
  }
  try {
    await (deps.enqueueRecheck ?? enqueueContactsImportRecheck)(payload)
    logger.info('Contacts import delivery found a live attempt and scheduled one re-check', { importId: payload.importId })
    return { status: 'skipped', reason: 'recheck_enqueued' }
  } catch (error) {
    logger.error('Contacts import re-check could not be scheduled', { err: error, importId: payload.importId })
    reportError(error, 'channel_ms365.contacts_import_recheck_failed', { importId: payload.importId })
    return { status: 'skipped', reason: 'recheck_failed' }
  }
}

type ItemContext = {
  index: number
  item: ContactImportItem
}

type ResultCounts = { created: number; skipped: number; failed: number }

type ReadyAccess = Extract<ContactsImportAccess, { ok: true }>

type CompanyPlan =
  | {
      ok: true
      companyEntityId: string | null
      companyOutcome: ContactsImportCompanyOutcome | null
      create: Ms365CompanyCreateInput | null
      personCompanyDomain: string | null
      notes: string[]
    }
  | { ok: false; code: 'company_gone' | 'company_domain_missing' }

class ContactsImportAttemptRun {
  private readonly em: EntityManager
  private readonly progress: ContactsImportProgressPort | null
  private lost = false
  private readonly createdPersonIds = new Set<string>()
  private cancelRequested = false
  private keepaliveInFlight = false
  private keepaliveHalted = false
  private itemWritten = false
  private itemProviderUnavailable = false
  private consecutiveProviderFailures = 0
  private jobId: string | null = null
  private identity: ContactsAccessScope | null = null
  private readonly counts: ResultCounts = { created: 0, skipped: 0, failed: 0 }

  constructor(
    private readonly attempt: ContactImportAttempt,
    private readonly store: ContactsImportStorePort,
    private readonly deps: ContactsImportRunnerDeps,
  ) {
    this.em = deps.em
    this.progress = deps.progressService ?? null
  }

  async run(): Promise<ContactsImportRunResult> {
    let stopKeepalive: (() => void) | null = null
    try {
      const row = await this.store.findContactImport(this.em, this.attempt)
      if (!row) return { status: 'skipped', reason: 'not_found' }
      this.identity = { tenantId: row.tenantId, organizationId: row.organizationId, userId: row.userId }
      this.jobId = row.progressJobId ?? null
      this.counts.created = row.createdCount ?? 0
      this.counts.skipped = row.skippedCount ?? 0
      this.counts.failed = row.failedCount ?? 0
      if (row.cancelRequestedAt || (await this.jobCancelRequested())) {
        this.cancelRequested = true
        return await this.finish('cancelled')
      }
      stopKeepalive = (this.deps.startKeepalive ?? defaultStartKeepalive)(
        () => this.keepalive(),
        CONTACTS_IMPORT_KEEPALIVE_INTERVAL_MS,
      )
      await this.purgeOrganization()
      const done = new Set((row.resultItems ?? []).map((entry) => entry.index))
      await this.progressCall('start', async (progress, jobId, ctx) => {
        await progress.startJob(jobId, ctx)
        await progress.updateProgress(jobId, { processedCount: done.size, meta: { phase: 'importing' } }, ctx)
      })
      if (await this.isCancelled()) return await this.finish('cancelled')

      const items = this.parseItems(row.requestItems)
      if (!items) return await this.fail('internal_error')
      const matchService = this.assertCrmAvailable()
      await this.assertImporterAllowed(items)
      const access = await this.resolveAccess(row.channelId)
      const session = matchService.createMatchSession(this.scope(), {
        excludeDomains: mailboxDomains(access.mailboxEmails),
      })

      for (let index = 0; index < items.length; index += 1) {
        if (done.has(index)) continue
        await this.refreshLease()
        if (this.lost) break
        if (await this.isCancelled()) return await this.finish('cancelled')
        await this.prepareItem(access)
        this.itemWritten = false
        this.itemProviderUnavailable = false
        await this.processItem({ index, item: items[index] }, access, session, matchService)
        if (this.lost) break
        if (this.itemWritten) {
          await this.progressCall('increment', (progress, jobId, ctx) => progress.incrementProgress(jobId, 1, ctx))
        }
        this.consecutiveProviderFailures = this.itemProviderUnavailable ? this.consecutiveProviderFailures + 1 : 0
        if (this.consecutiveProviderFailures >= CONTACTS_IMPORT_PROVIDER_FAILURE_LIMIT) {
          throw new ContactsImportJobError('provider_unavailable')
        }
      }
      if (this.lost) return this.leaseLost()
      return await this.finish('completed')
    } catch (error) {
      if (error instanceof ContactsImportTerminalWriteError) throw error
      if (error instanceof ContactsImportLeaseLost) return this.leaseLost()
      if (error instanceof ContactsImportJobError) {
        logger.info('Contacts import stopped by a worker-side gate', { importId: this.attempt.importId, code: error.code })
        reportError(error, 'channel_ms365.contacts_import_gate_failed', {
          importId: this.attempt.importId,
          gateCode: error.code,
        })
        return await this.fail(error.code)
      }
      logger.error('Contacts import failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_failed', { importId: this.attempt.importId })
      return await this.fail('internal_error')
    } finally {
      stopKeepalive?.()
    }
  }

  private scope(): ContactImportScope {
    const identity = this.requireIdentity()
    return { tenantId: identity.tenantId, organizationId: identity.organizationId }
  }

  private requireIdentity(): ContactsAccessScope {
    if (!this.identity) throw new Error('[internal] contacts import identity is not loaded')
    return this.identity
  }

  private progressContext(): ProgressServiceContext {
    const identity = this.requireIdentity()
    return { tenantId: identity.tenantId, organizationId: identity.organizationId, userId: identity.userId }
  }

  private async progressCall(
    operation: string,
    call: (progress: ContactsImportProgressPort, jobId: string, ctx: ProgressServiceContext) => Promise<unknown>,
  ): Promise<void> {
    if (!this.progress || !this.jobId || !this.identity) return
    try {
      await call(this.progress, this.jobId, this.progressContext())
    } catch (error) {
      logger.warn('Contacts import progress update failed', { err: error, importId: this.attempt.importId, operation })
      reportError(error, 'channel_ms365.contacts_import_progress_failed', { importId: this.attempt.importId, operation })
    }
  }

  private async keepalive(): Promise<void> {
    if (this.keepaliveInFlight || this.lost || this.keepaliveHalted) return
    this.keepaliveInFlight = true
    try {
      const renewed = await this.touchLease(this.em.fork())
      const heartbeat = this.progress?.touchJobHeartbeat
      if (renewed && heartbeat && this.jobId) await heartbeat.call(this.progress, this.jobId, this.progressContext())
    } catch (error) {
      logger.warn('Contacts import keepalive failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_keepalive_failed', { importId: this.attempt.importId })
    } finally {
      this.keepaliveInFlight = false
    }
  }

  /** Renew the lease; `false` when it was lost or is no longer renewed after a cancel request. */
  private async touchLease(em: EntityManager): Promise<boolean> {
    const touched = await this.store.touchContactImportLease(em, this.attempt)
    if (!touched.held) {
      this.lost = true
      return false
    }
    if (touched.cancelRequestedAt) this.cancelRequested = true
    if (!touched.renewed) {
      this.keepaliveHalted = true
      return false
    }
    return true
  }

  private async refreshLease(): Promise<void> {
    await this.touchLease(this.em)
  }

  private async ensureLease(): Promise<void> {
    if (this.lost) throw new ContactsImportLeaseLost()
    const held = await this.store.isContactImportLeaseHeld(this.em, this.attempt)
    if (!held) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
  }

  private async isCancelled(): Promise<boolean> {
    if (this.cancelRequested) return true
    if (!this.progress || !this.jobId) return false
    const identity = this.requireIdentity()
    try {
      return await this.progress.isCancellationRequested(this.jobId, identity.tenantId, identity.organizationId)
    } catch (error) {
      logger.warn('Contacts import cancellation check failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_progress_failed', {
        importId: this.attempt.importId,
        operation: 'cancel_check',
      })
      return false
    }
  }

  /** The job's cancel signal: `cancelRequestedAt` set, or the job already `cancelled` (a top-bar cancel while queued). */
  private async jobCancelRequested(): Promise<boolean> {
    if (!this.progress || !this.jobId || !this.identity) return false
    try {
      if (await this.progress.isCancellationRequested(this.jobId, this.identity.tenantId, this.identity.organizationId)) {
        return true
      }
      const job = await this.progress.getJob(this.jobId, this.progressContext())
      return job?.status === 'cancelled' || Boolean(job?.cancelRequestedAt)
    } catch (error) {
      logger.warn('Contacts import cancellation check failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_progress_failed', {
        importId: this.attempt.importId,
        operation: 'cancel_check',
      })
      return false
    }
  }

  private async purgeOrganization(): Promise<void> {
    const scope = this.scope()
    const run = this.deps.runRetention ?? ((em: EntityManager, purgeScope: ContactImportScope) =>
      runContactImportRetention(em, {
        scope: purgeScope,
        progressService: this.progress,
        maxBatches: CONTACT_IMPORT_IN_WORKER_PURGE_MAX_BATCHES,
      }))
    try {
      await run(this.em, scope)
    } catch (error) {
      logger.warn('Contacts import retention purge failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_purge_failed', { importId: this.attempt.importId })
    }
  }

  private parseItems(raw: unknown): ContactImportItem[] | null {
    const decoded = readContactImportRequestItems({ requestItems: raw })
    const parsed = contactImportItemsSchema.safeParse(decoded)
    if (parsed.success) return parsed.data
    const error = new Error('[internal] Stored contacts import items failed validation')
    logger.error('Contacts import items could not be read', { importId: this.attempt.importId })
    reportError(error, 'channel_ms365.contacts_import_items_invalid', { importId: this.attempt.importId })
    return null
  }

  private assertCrmAvailable(): ContactsImportMatchService {
    const hasCommand = this.deps.hasCommand ?? defaultHasCommand
    const matchService = this.deps.matchService ?? null
    const available = matchService !== null
      && this.deps.commandBus
      && hasCommand(CONTACTS_IMPORT_PERSON_CREATE_COMMAND)
      && hasCommand(CONTACTS_IMPORT_COMPANY_CREATE_COMMAND)
    if (!available || !matchService) throw new ContactsImportJobError('crm_unavailable')
    return matchService
  }

  private async assertImporterAllowed(items: ContactImportItem[]): Promise<void> {
    const identity = this.requireIdentity()
    const rbac = this.deps.rbacService ?? null
    if (!rbac) throw new ContactsImportJobError('permission_revoked')
    const importer = await (this.deps.findImporter ?? defaultFindImporter)(this.em.fork(), identity)
    if (!importer || importer.deletedAt || (importer.tenantId !== null && importer.tenantId !== identity.tenantId)) {
      throw new ContactsImportJobError('permission_revoked')
    }
    const required: string[] = [...CONTACTS_IMPORT_REQUIRED_FEATURES]
    if (items.some((item) => item.company.action === 'create')) required.push(CONTACTS_IMPORT_COMPANY_FEATURE)
    const allowed = await rbac.userHasAllFeaturesWithEntityManager(this.em.fork(), identity.userId, required, {
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
    })
    if (!allowed) throw new ContactsImportJobError('permission_revoked')
  }

  private async resolveAccess(channelId: string): Promise<ReadyAccess> {
    const resolve = this.deps.resolveAccess
      ?? createDefaultAccessResolver(this.em, this.deps.credentialsService ?? null)
    let access: ContactsImportAccess
    try {
      access = await resolve({ ...this.requireIdentity(), channelId })
    } catch (error) {
      const classified = classifyContactsGraphError(error)
      if (!classified) throw error
      throw new ContactsImportJobError(classified.code)
    }
    if (!access.ok) throw new ContactsImportJobError(access.code)
    if (access.channelId !== channelId) throw new ContactsImportJobError('channel_changed')
    return access
  }

  private async prepareItem(access: ReadyAccess): Promise<void> {
    const check = await access.prepareItem()
    if (!check.ok) throw new ContactsImportJobError(check.code)
  }

  private async processItem(
    context: ItemContext,
    access: ReadyAccess,
    session: ContactsImportMatchSession,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const { index, item } = context
    const identity = this.requireIdentity()
    const scope = this.scope()

    const contact = await this.readContact(context, access)
    if (contact === undefined) return
    if (contact === null) {
      await this.appendResult({ index, outcome: 'skipped_not_found' }, 'skipped')
      return
    }

    const preview = mapContactToPersonInput(contact, {
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
      nameOverride: item.nameOverride ?? null,
    })
    if (!preview.ok) {
      await this.appendResult(withNotes({ index, outcome: 'failed', code: preview.code }, preview.notes), 'failed')
      return
    }
    const candidate = toMatchCandidate(contact)

    const link = await this.store.findContactImportLink(this.em, {
      ...scope,
      userId: identity.userId,
      graphContactId: item.contactId,
    })
    if (link?.state === 'done' && link.personEntityId) {
      const live = await matchService.filterLivePersonIds([link.personEntityId], scope)
      if (live.includes(link.personEntityId)) {
        await this.appendResult(
          {
            index,
            outcome: 'skipped_imported',
            personEntityId: link.personEntityId,
            ...(link.companyEntityId ? { companyEntityId: link.companyEntityId } : {}),
          },
          'skipped',
        )
        return
      }
    }
    const pendingMatch = link?.state === 'pending' ? (await session.matchContacts([candidate]))[0] : undefined
    if (link?.state === 'pending') {
      const matchedPerson = pendingMatch?.existingPeople[0]
      if (matchedPerson) {
        await this.resolvePendingLink(context, link, matchedPerson.entityId, matchService)
        return
      }
      if (!item.confirmNoDuplicate || link.importId === this.attempt.importId) {
        await this.appendResult({ index, outcome: 'failed', code: 'possible_duplicate' }, 'failed')
        return
      }
    }

    const rematch = pendingMatch ?? (await session.matchContacts([candidate]))[0]
    if (!rematch) throw new Error('[internal] contact match returned no result')
    const existingPerson = rematch.existingPeople[0]
    if (existingPerson) {
      await this.appendResult({ index, outcome: 'skipped_existing', personEntityId: existingPerson.entityId }, 'skipped')
      return
    }

    const plan = await this.planCompany(context, contact, candidate, rematch, session, matchService)
    if (!plan.ok) {
      await this.appendResult(withNotes({ index, outcome: 'failed', code: plan.code }, preview.notes), 'failed')
      return
    }

    await this.ensureLease()
    const pending = await this.store.upsertPendingContactImportLink(this.em, {
      ...this.attempt,
      graphContactId: item.contactId,
    })
    if (!pending) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }

    await this.createRecords(context, contact, plan, session, matchService, [...preview.notes, ...plan.notes])
  }

  /**
   * Company checks, read-only and before any link is written, so a failure
   * here leaves no pending link. A create decision requires the reviewed
   * domain among the re-read contact's business domains; a company with that
   * domain found by now (memo or committed) is reused instead of created.
   */
  private async planCompany(
    context: ItemContext,
    contact: GraphContact,
    candidate: ContactMatchCandidate,
    rematch: ContactsImportMatchResult,
    session: ContactsImportMatchSession,
    matchService: ContactsImportMatchService,
  ): Promise<CompanyPlan> {
    const identity = this.requireIdentity()
    const decision = context.item.company
    const matchedDomain = rematch.company.type === 'none' ? null : rematch.company.domain
    if (decision.action === 'none') {
      return { ok: true, companyEntityId: null, companyOutcome: null, create: null, personCompanyDomain: matchedDomain, notes: [] }
    }
    if (decision.action === 'link') {
      const live = await matchService.filterLiveCompanyIds([decision.companyEntityId], this.scope())
      if (!live.includes(decision.companyEntityId)) return { ok: false, code: 'company_gone' }
      return {
        ok: true,
        companyEntityId: decision.companyEntityId,
        companyOutcome: 'linked',
        create: null,
        personCompanyDomain: matchedDomain,
        notes: [],
      }
    }
    const reviewed = decision.domain
    const company = matchedDomain === reviewed
      ? rematch.company
      : await this.matchReviewedDomain(candidate, reviewed, session)
    if (!company || company.type === 'none' || company.domain !== reviewed) return { ok: false, code: 'company_domain_missing' }
    const existing = company.type === 'existing' ? company.companies[0] : undefined
    if (existing) {
      return {
        ok: true,
        companyEntityId: existing.entityId,
        companyOutcome: 'reused',
        create: null,
        personCompanyDomain: reviewed,
        notes: [],
      }
    }
    const mapped = mapCompanyCreateInput({
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
      domain: reviewed,
      contact,
      name: decision.name,
      ownerUserId: identity.userId,
    })
    if (!mapped) return { ok: false, code: 'company_domain_missing' }
    return {
      ok: true,
      companyEntityId: null,
      companyOutcome: 'created',
      create: mapped.input,
      personCompanyDomain: reviewed,
      notes: [...mapped.notes],
    }
  }

  /** Match only the contact's addresses at the reviewed domain, so the free-mail and own-domain rules decide it. */
  private async matchReviewedDomain(
    candidate: ContactMatchCandidate,
    reviewed: string,
    session: ContactsImportMatchSession,
  ): Promise<ContactsImportMatchCompany | null> {
    const emails = candidate.emails.filter((email) => emailDomain(email) === reviewed)
    if (emails.length === 0) return null
    const [scoped] = await session.matchContacts([{ key: candidate.key, emails }])
    return scoped?.company ?? null
  }

  private async readContact(context: ItemContext, access: ReadyAccess): Promise<GraphContact | null | undefined> {
    try {
      return await access.withClient((client) => client.getContact(context.item.contactId, { retry: 'worker' }))
    } catch (error) {
      const classified = classifyContactsGraphError(error)
      if (!classified && isUnreadableContactError(error)) {
        logger.warn('Contacts import skipped a contact that Microsoft Graph refused to read', {
          err: error,
          importId: this.attempt.importId,
          index: context.index,
        })
        reportError(error, 'channel_ms365.contacts_import_item_failed', {
          importId: this.attempt.importId,
          index: context.index,
          itemCode: 'skipped_unreadable',
        })
        await this.appendResult({ index: context.index, outcome: 'skipped_unreadable' }, 'skipped')
        return undefined
      }
      if (!classified) throw error
      if (classified.code !== 'provider_unavailable') throw new ContactsImportJobError(classified.code)
      logger.warn('Contacts import could not read a contact from Microsoft Graph', {
        err: error,
        importId: this.attempt.importId,
        index: context.index,
      })
      reportError(error, 'channel_ms365.contacts_import_item_failed', {
        importId: this.attempt.importId,
        index: context.index,
        itemCode: 'provider_unavailable',
      })
      this.itemProviderUnavailable = true
      await this.appendResult({ index: context.index, outcome: 'failed', code: 'provider_unavailable' }, 'failed')
      return undefined
    }
  }

  /**
   * A pending link (crash evidence) whose contact matched a person: `recovered`
   * only when this import's crash created that person (source, creation after
   * the pending state, no other user's `done` link on it, not created by this
   * attempt); otherwise `skipped_existing` and the pending link is deleted.
   */
  private async resolvePendingLink(
    context: ItemContext,
    link: Ms365ContactImportLink,
    personEntityId: string,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const scope = this.scope()
    const identity = this.requireIdentity()
    const [description] = await matchService.describePeople([personEntityId], scope)
    const createdAt = description ? Date.parse(description.createdAt) : Number.NaN
    const createdAfterPending = !this.createdPersonIds.has(personEntityId)
      && description?.source === MS365_CONTACTS_SOURCE
      && Number.isFinite(createdAt)
      && createdAt > new Date(link.updatedAt).getTime()
    const recovered = createdAfterPending
      && !(await this.store.hasOtherUserDoneContactImportLink(this.em, {
        ...scope,
        userId: identity.userId,
        personEntityId,
      }))
    await this.ensureLease()
    if (!recovered) {
      const result = await this.store.resolvePendingContactImportLinkAsExisting(this.em, {
        ...this.attempt,
        graphContactId: context.item.contactId,
        pendingImportId: link.importId,
        entry: { index: context.index, outcome: 'skipped_existing', personEntityId },
        counter: 'skipped',
      })
      this.recordWrite(result, 'skipped')
      return
    }
    const pending = await this.store.upsertPendingContactImportLink(this.em, {
      ...this.attempt,
      graphContactId: context.item.contactId,
    })
    if (!pending) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    await this.finalize(
      context,
      { index: context.index, outcome: 'created', code: 'recovered', personEntityId },
      'created',
      personEntityId,
      null,
      matchService,
    )
  }

  private async createRecords(
    context: ItemContext,
    contact: GraphContact,
    plan: Extract<CompanyPlan, { ok: true }>,
    session: ContactsImportMatchSession,
    matchService: ContactsImportMatchService,
    notes: string[],
  ): Promise<void> {
    const { index, item } = context
    const identity = this.requireIdentity()
    let companyEntityId: string | null = plan.companyEntityId
    const companyOutcome: ContactsImportCompanyOutcome | null = plan.companyOutcome
    let personEntityId: string | null = null
    const companyFields = () => ({
      ...(companyEntityId ? { companyEntityId } : {}),
      ...(companyEntityId && companyOutcome ? { companyOutcome } : {}),
    })

    try {
      if (plan.create) {
        await this.ensureLease()
        companyEntityId = await this.executeCreate(CONTACTS_IMPORT_COMPANY_CREATE_COMMAND, plan.create)
        session.rememberCompany(plan.create.domain, companyEntityId)
      }

      const person = mapContactToPersonInput(contact, {
        tenantId: identity.tenantId,
        organizationId: identity.organizationId,
        companyDomain: plan.personCompanyDomain,
        companyEntityId,
        ownerUserId: identity.userId,
        nameOverride: item.nameOverride ?? null,
      })
      if (!person.ok) {
        await this.reject(context, { code: person.code, ...companyFields() }, notes)
        return
      }
      await this.ensureLease()
      personEntityId = await this.executeCreate(CONTACTS_IMPORT_PERSON_CREATE_COMMAND, person.input)
      this.createdPersonIds.add(personEntityId)
      if (person.input.primaryEmail) session.rememberPerson(person.input.primaryEmail, personEntityId)
    } catch (error) {
      if (error instanceof ContactsImportLeaseLost) throw error
      const rejection = classifyCommandRejection(error)
      if (rejection) {
        reportError(error, 'channel_ms365.contacts_import_item_failed', {
          importId: this.attempt.importId,
          index,
          itemCode: rejection,
        })
        await this.reject(context, { code: rejection, ...companyFields() }, notes)
        return
      }
      await this.recordFinalizeFailed(context, error, { personEntityId, ...companyFields() }, notes)
      return
    }

    const entry = withNotes({ index, outcome: 'created', personEntityId, ...companyFields() }, notes)
    await this.finalize(context, entry, 'created', personEntityId, companyEntityId, matchService)
  }

  private async executeCreate(commandId: string, input: object): Promise<string> {
    const identity = this.requireIdentity()
    const commandBus = this.deps.commandBus
    if (!commandBus) throw new ContactsImportJobError('crm_unavailable')
    const trusted = buildTrustedCommandContext({
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
      actorType: 'system',
      reason: CONTACTS_IMPORT_COMMAND_REASON,
    })
    const ctx: CommandRuntimeContext = {
      ...trusted.ctx,
      container: this.deps.commandContainer,
      syncOrigin: CONTACTS_IMPORT_SYNC_ORIGIN,
      auditCorrelation: { importId: this.attempt.importId },
    }
    const { result } = await commandBus.execute(commandId, { input, ctx, metadata: trusted.auditMetadata })
    const parsed = commandResultSchema.safeParse(result)
    if (!parsed.success) throw new Error(`[internal] ${commandId} returned no entity id`)
    return parsed.data.entityId
  }

  private async finalize(
    context: ItemContext,
    entry: Ms365ContactImportResultEntry,
    counter: ContactImportResultCounter,
    personEntityId: string,
    companyEntityId: string | null,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const scope = this.scope()
    let result: Awaited<ReturnType<ContactsImportStorePort['finalizeContactImportItem']>>
    try {
      result = await this.store.finalizeContactImportItem(
        this.em,
        { ...this.attempt, graphContactId: context.item.contactId, personEntityId, companyEntityId, entry, counter },
        async (tx) => (await matchService.filterLivePersonIds([personEntityId], scope, { em: tx })).includes(personEntityId),
      )
    } catch (error) {
      await this.recordFinalizeFailed(
        context,
        error,
        {
          personEntityId,
          ...(entry.companyEntityId ? { companyEntityId: entry.companyEntityId } : {}),
          ...(isCompanyOutcome(entry.companyOutcome) ? { companyOutcome: entry.companyOutcome } : {}),
        },
        entry.notes ?? [],
      )
      return
    }
    if (!result.held) {
      logger.warn('Contacts import lost its lease before finalizing an item', {
        importId: this.attempt.importId,
        index: context.index,
        personEntityId,
        companyEntityId,
      })
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    this.recordWrite(result, counter)
  }

  private async reject(
    context: ItemContext,
    outcome: { code: string; companyEntityId?: string; companyOutcome?: ContactsImportCompanyOutcome },
    notes: string[],
  ): Promise<void> {
    const entry = withNotes({ index: context.index, outcome: 'failed', ...outcome }, notes)
    const result = await this.store.recordRejectedContactImportItem(this.em, {
      ...this.attempt,
      graphContactId: context.item.contactId,
      entry,
      counter: 'failed',
    })
    this.recordWrite(result, 'failed')
  }

  private async recordFinalizeFailed(
    context: ItemContext,
    error: unknown,
    ids: {
      personEntityId: string | null
      companyEntityId?: string
      companyOutcome?: ContactsImportCompanyOutcome
    },
    notes: string[],
  ): Promise<void> {
    logger.error('Contacts import item outcome is unknown; its link stays pending', {
      err: error,
      importId: this.attempt.importId,
      index: context.index,
      personEntityId: ids.personEntityId,
      companyEntityId: ids.companyEntityId ?? null,
    })
    reportError(error, 'channel_ms365.contacts_import_item_failed', {
      importId: this.attempt.importId,
      index: context.index,
      itemCode: 'finalize_failed',
    })
    const entry = withNotes(
      {
        index: context.index,
        outcome: 'failed',
        code: 'finalize_failed',
        ...(ids.personEntityId ? { personEntityId: ids.personEntityId } : {}),
        ...(ids.companyEntityId ? { companyEntityId: ids.companyEntityId } : {}),
        ...(ids.companyOutcome ? { companyOutcome: ids.companyOutcome } : {}),
      },
      notes,
    )
    await this.appendResult(entry, 'failed')
  }

  private recordWrite(
    result: { held: false } | { held: true; appended: boolean },
    counter: ContactImportResultCounter,
  ): void {
    if (!result.held) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    if (!result.appended) return
    this.counts[counter] += 1
    this.itemWritten = true
  }

  private async appendResult(entry: Ms365ContactImportResultEntry, counter: ContactImportResultCounter): Promise<void> {
    const appended = await this.store.appendContactImportResult(this.em, { ...this.attempt, entry, counter })
    if (appended) {
      this.counts[counter] += 1
      this.itemWritten = true
      return
    }
    await this.ensureLease()
  }

  private async finish(status: 'completed' | 'cancelled'): Promise<ContactsImportRunResult> {
    const finished = await this.store.finishContactImportAttempt(this.em, { ...this.attempt, status })
    if (!finished) return this.leaseLost()
    if (status === 'cancelled') {
      await this.progressCall('cancel', (progress, jobId, ctx) => progress.markCancelled(jobId, ctx))
      return { status: 'cancelled' }
    }
    await this.progressCall('complete', (progress, jobId, ctx) =>
      progress.completeJob(jobId, { resultSummary: { ...this.counts } }, ctx))
    return { status: 'completed' }
  }

  /**
   * Job-level failure. Cancellation wins: with a cancel request on the row or
   * the job, the row ends `cancelled` and the job is marked cancelled. When
   * the terminal row write itself fails, the error is rethrown to the queue.
   */
  private async fail(errorCode: ContactsImportJobErrorCode): Promise<ContactsImportRunResult> {
    const jobCancelRequested = this.cancelRequested || (await this.jobCancelRequested())
    let written: 'failed' | 'cancelled' | null
    try {
      written = await this.store.failContactImportAttempt(this.em, { ...this.attempt, errorCode, jobCancelRequested })
    } catch (error) {
      logger.error('Contacts import could not record its failure', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_terminal_write_failed', { importId: this.attempt.importId })
      throw new ContactsImportTerminalWriteError(error)
    }
    if (!written) return this.leaseLost()
    if (written === 'cancelled') {
      await this.progressCall('cancel', (progress, jobId, ctx) => progress.markCancelled(jobId, ctx))
      return { status: 'cancelled' }
    }
    const errorMessage = await (this.deps.translateError ?? translateContactsImportError)(errorCode)
    await this.progressCall('fail', (progress, jobId, ctx) =>
      progress.failJob(jobId, { errorMessage, resultSummary: { ...this.counts } }, ctx))
    return { status: 'failed', errorCode }
  }

  private leaseLost(): ContactsImportRunResult {
    logger.warn('Contacts import attempt lost its lease and stops without further writes', {
      importId: this.attempt.importId,
    })
    return { status: 'lease_lost' }
  }
}

function isCompanyOutcome(value: unknown): value is ContactsImportCompanyOutcome {
  return value === 'linked' || value === 'created' || value === 'reused'
}

function withNotes(entry: Ms365ContactImportResultEntry, notes: readonly string[]): Ms365ContactImportResultEntry {
  const unique = Array.from(new Set(notes))
  return unique.length > 0 ? { ...entry, notes: unique } : entry
}
