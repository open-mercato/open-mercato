/**
 * The Microsoft 365 contacts import attempt (spec § Import flow): row lease,
 * keepalive, worker-side gates, the per-item link / re-match / pending link /
 * company / person / finalize sequence, and the terminal writes. The queue
 * worker resolves the DI services and delegates here, so every collaborator
 * can be replaced in unit tests.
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
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Ms365ContactImportResultEntry } from '../data/entities'
import { contactImportItemsSchema, type ContactImportItem } from '../data/validators'
import {
  acquireContactImportLease,
  appendContactImportResult,
  appendContactImportResultForPerson,
  finalizeContactImportItem,
  findContactImport,
  findContactImportLink,
  finishContactImportAttempt,
  isContactImportLeaseHeld,
  readContactImportLeaseState,
  readContactImportRequestItems,
  recordRejectedContactImportItem,
  touchContactImportLease,
  upsertPendingContactImportLink,
  type ContactImportAttempt,
  type ContactImportResultCounter,
  type ContactImportScope,
  type ContactImportTerminalStatus,
} from './contact-import-store'
import {
  CONTACT_IMPORT_IN_WORKER_PURGE_MAX_BATCHES,
  runContactImportRetention,
} from './contact-import-reconciliation'
import {
  MS365_CONTACTS_SOURCE,
  mailboxDomains,
  mapCompanyCreateInput,
  mapContactToPersonInput,
  toMatchCandidate,
  type ContactMatchCandidate,
} from './contact-mapping'
import {
  classifyContactsGraphError,
  resolveContactsAccess,
  type ContactsAccessDeps,
  type ContactsAccessGateCode,
  type ContactsAccessScope,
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
  | 'unknown'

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
  | 'failed_validation'
  | 'failed'

export type ContactsImportCompanyOutcome = 'linked' | 'created' | 'company_reused'

export type ContactsImportRunResult =
  | { status: 'skipped'; reason: 'invalid_payload' | 'not_found' | 'terminal' | 'lease_held' | 'recheck_enqueued' | 'recheck_failed' }
  | { status: 'completed' | 'cancelled' | 'lease_lost' }
  | { status: 'failed'; errorCode: ContactsImportJobErrorCode }

export type ContactsImportStorePort = {
  acquireContactImportLease: typeof acquireContactImportLease
  readContactImportLeaseState: typeof readContactImportLeaseState
  findContactImport: typeof findContactImport
  touchContactImportLease: typeof touchContactImportLease
  isContactImportLeaseHeld: typeof isContactImportLeaseHeld
  finishContactImportAttempt: typeof finishContactImportAttempt
  appendContactImportResult: typeof appendContactImportResult
  appendContactImportResultForPerson: typeof appendContactImportResultForPerson
  findContactImportLink: typeof findContactImportLink
  upsertPendingContactImportLink: typeof upsertPendingContactImportLink
  finalizeContactImportItem: typeof finalizeContactImportItem
  recordRejectedContactImportItem: typeof recordRejectedContactImportItem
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

export type ContactsImportAccess =
  | {
      ok: true
      channelId: string
      mailboxEmails: string[]
      withClient<T>(operation: (client: GraphContactsClient) => Promise<T>): Promise<T>
    }
  | { ok: false; code: ContactsAccessGateCode }

export type ContactsImportImporter = { tenantId: string | null; deletedAt: Date | null }

export type ContactsImportRunnerDeps = {
  em: EntityManager
  commandContainer: AwilixContainer
  progressService?: ContactsImportProgressPort | null
  commandBus?: ContactsImportCommandBus | null
  rbacService?: ContactsImportRbacPort | null
  matchService?: ContactsImportMatchService | null
  credentialsService?: ContactsAccessDeps['credentialsService']
  store?: Partial<ContactsImportStorePort>
  resolveAccess?: (scope: ContactsAccessScope) => Promise<ContactsImportAccess>
  findImporter?: (em: EntityManager, scope: ContactsAccessScope) => Promise<ContactsImportImporter | null>
  runRetention?: (em: EntityManager, scope: ContactImportScope) => Promise<unknown>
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
  appendContactImportResult,
  appendContactImportResultForPerson,
  findContactImportLink,
  upsertPendingContactImportLink,
  finalizeContactImportItem,
  recordRejectedContactImportItem,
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

function reportError(error: unknown, code: string, attributes: Record<string, string | number | boolean>): void {
  getTelemetryRuntime()?.reportError(error, { module: 'channel_ms365', code, attributes })
}

function isZodError(error: unknown): boolean {
  return error instanceof z.ZodError || (error instanceof Error && error.name === 'ZodError')
}

function classifyCommandRejection(error: unknown): 'command_validation_failed' | 'command_forbidden' | 'company_gone' | null {
  if (isZodError(error)) return 'command_validation_failed'
  if (!isCrudHttpError(error)) return null
  if (error.status === 403) return 'command_forbidden'
  if (error.status === 404) return 'company_gone'
  if (error.status >= 400 && error.status < 500) return 'command_validation_failed'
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
): (scope: ContactsAccessScope) => Promise<ContactsImportAccess> {
  return async (scope) => {
    const access = await resolveContactsAccess(scope, { em, credentialsService })
    if (!access.ok) return { ok: false, code: access.code }
    return {
      ok: true,
      channelId: access.channel.id,
      mailboxEmails: access.mailboxEmails,
      withClient: (operation) => access.withClient(operation),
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

async function handleLeaseNotAcquired(
  payload: ContactsImportJobPayload,
  store: ContactsImportStorePort,
  deps: ContactsImportRunnerDeps,
): Promise<ContactsImportRunResult> {
  const ref = { importId: payload.importId, tenantId: payload.scope.tenantId, organizationId: payload.scope.organizationId }
  const state = await store.readContactImportLeaseState(deps.em, ref)
  if (!state) return { status: 'skipped', reason: 'not_found' }
  if (state.status !== 'running') {
    return { status: 'skipped', reason: state.status === 'queued' ? 'lease_held' : 'terminal' }
  }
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

class ContactsImportAttemptRun {
  private readonly em: EntityManager
  private readonly progress: ContactsImportProgressPort | null
  private lost = false
  private readonly createdPersonIds = new Set<string>()
  private cancelRequested = false
  private keepaliveInFlight = false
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
      if (await this.isCancelled()) return this.finish('cancelled')

      const items = this.parseItems(row.requestItems)
      if (!items) return this.fail('unknown')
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
        if (await this.isCancelled()) return this.finish('cancelled')
        await this.processItem({ index, item: items[index] }, access, session, matchService)
        if (this.lost) break
        await this.progressCall('increment', (progress, jobId, ctx) => progress.incrementProgress(jobId, 1, ctx))
      }
      if (this.lost) return this.leaseLost()
      return this.finish('completed')
    } catch (error) {
      if (error instanceof ContactsImportLeaseLost) return this.leaseLost()
      if (error instanceof ContactsImportJobError) {
        logger.info('Contacts import stopped by a worker-side gate', { importId: this.attempt.importId, code: error.code })
        reportError(error, 'channel_ms365.contacts_import_gate_failed', {
          importId: this.attempt.importId,
          gateCode: error.code,
        })
        return this.fail(error.code)
      }
      logger.error('Contacts import failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_failed', { importId: this.attempt.importId })
      return this.fail('unknown')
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
    if (!this.progress || !this.jobId) return
    try {
      await call(this.progress, this.jobId, this.progressContext())
    } catch (error) {
      logger.warn('Contacts import progress update failed', { err: error, importId: this.attempt.importId, operation })
      reportError(error, 'channel_ms365.contacts_import_progress_failed', { importId: this.attempt.importId, operation })
    }
  }

  private async keepalive(): Promise<void> {
    if (this.keepaliveInFlight || this.lost) return
    this.keepaliveInFlight = true
    try {
      await this.touchLease(this.em.fork())
      const heartbeat = this.progress?.touchJobHeartbeat
      if (heartbeat && this.jobId) await heartbeat.call(this.progress, this.jobId, this.progressContext())
    } catch (error) {
      logger.warn('Contacts import keepalive failed', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_keepalive_failed', { importId: this.attempt.importId })
    } finally {
      this.keepaliveInFlight = false
    }
  }

  private async touchLease(em: EntityManager): Promise<void> {
    const touched = await this.store.touchContactImportLease(em, this.attempt)
    if (!touched.held) {
      this.lost = true
      return
    }
    if (touched.cancelRequestedAt) this.cancelRequested = true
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

  private async resolveAccess(channelId: string): Promise<Extract<ContactsImportAccess, { ok: true }>> {
    const resolve = this.deps.resolveAccess
      ?? createDefaultAccessResolver(this.em, this.deps.credentialsService ?? null)
    let access: ContactsImportAccess
    try {
      access = await resolve(this.requireIdentity())
    } catch (error) {
      const classified = classifyContactsGraphError(error)
      if (!classified) throw error
      throw new ContactsImportJobError(classified.code)
    }
    if (!access.ok) throw new ContactsImportJobError(access.code)
    if (access.channelId !== channelId) throw new ContactsImportJobError('channel_changed')
    return access
  }

  private async processItem(
    context: ItemContext,
    access: Extract<ContactsImportAccess, { ok: true }>,
    session: ContactsImportMatchSession,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const { index, item } = context
    const identity = this.requireIdentity()
    const scope = this.scope()

    const contact = await this.readContact(context, access)
    if (contact === undefined) return
    if (contact === null) {
      await this.appendResult({ index, contactId: item.contactId, outcome: 'skipped_not_found' }, 'skipped')
      return
    }

    const preview = mapContactToPersonInput(contact, {
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
      nameOverride: item.nameOverride ?? null,
    })
    if (!preview.ok) {
      await this.appendResult(
        withNotes({ index, contactId: item.contactId, outcome: 'failed_validation', code: preview.code }, preview.notes),
        'failed',
      )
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
        await this.appendPersonResult(
          {
            index,
            contactId: item.contactId,
            outcome: 'skipped_imported',
            personEntityId: link.personEntityId,
            ...(link.companyEntityId ? { companyEntityId: link.companyEntityId } : {}),
          },
          'skipped',
          link.personEntityId,
          matchService,
        )
        return
      }
    }
    if (link?.state === 'pending') {
      const [pendingMatch] = await session.matchContacts([candidate])
      const matchedPerson = pendingMatch?.existingPeople[0]
      if (matchedPerson) {
        await this.completePendingLink(context, matchedPerson.entityId, link.updatedAt, matchService)
        return
      }
      if (!item.confirmNoDuplicate || link.importId === this.attempt.importId) {
        await this.appendResult(
          { index, contactId: item.contactId, outcome: 'failed', code: 'possible_duplicate' },
          'failed',
        )
        return
      }
    }

    const [rematch] = await session.matchContacts([candidate])
    if (!rematch) throw new Error('[internal] contact match returned no result')
    const existingPerson = rematch.existingPeople[0]
    if (existingPerson) {
      await this.appendPersonResult(
        { index, contactId: item.contactId, outcome: 'skipped_existing', personEntityId: existingPerson.entityId },
        'skipped',
        existingPerson.entityId,
        matchService,
      )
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

    await this.createRecords(context, contact, rematch, session, matchService, preview.notes)
  }

  private async readContact(
    context: ItemContext,
    access: Extract<ContactsImportAccess, { ok: true }>,
  ): Promise<GraphContact | null | undefined> {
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
        await this.appendResult(
          { index: context.index, contactId: context.item.contactId, outcome: 'skipped_unreadable' },
          'skipped',
        )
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
      await this.appendResult(
        { index: context.index, contactId: context.item.contactId, outcome: 'failed', code: 'provider_unavailable' },
        'failed',
      )
      return undefined
    }
  }

  private async completePendingLink(
    context: ItemContext,
    personEntityId: string,
    pendingWrittenAt: Date,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const scope = this.scope()
    const [description] = await matchService.describePeople([personEntityId], scope)
    const createdAt = description ? Date.parse(description.createdAt) : Number.NaN
    const recovered = !this.createdPersonIds.has(personEntityId)
      && description?.source === MS365_CONTACTS_SOURCE
      && Number.isFinite(createdAt)
      && createdAt > new Date(pendingWrittenAt).getTime()
    await this.ensureLease()
    const pending = await this.store.upsertPendingContactImportLink(this.em, {
      ...this.attempt,
      graphContactId: context.item.contactId,
    })
    if (!pending) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    const entry: Ms365ContactImportResultEntry = recovered
      ? { index: context.index, contactId: context.item.contactId, outcome: 'created', code: 'recovered', personEntityId }
      : { index: context.index, contactId: context.item.contactId, outcome: 'skipped_existing', personEntityId }
    await this.finalize(context, entry, recovered ? 'created' : 'skipped', personEntityId, null, matchService)
  }

  private async createRecords(
    context: ItemContext,
    contact: GraphContact,
    rematch: ContactsImportMatchResult,
    session: ContactsImportMatchSession,
    matchService: ContactsImportMatchService,
    mappingNotes: string[],
  ): Promise<void> {
    const { index, item } = context
    const identity = this.requireIdentity()
    const scope = this.scope()
    const notes = [...mappingNotes]
    const businessDomain = rematch.company.type === 'none' ? null : rematch.company.domain
    let companyEntityId: string | null = null
    let companyOutcome: ContactsImportCompanyOutcome | null = null
    let personEntityId: string | null = null
    const companyFields = () => ({
      ...(companyEntityId ? { companyEntityId } : {}),
      ...(companyOutcome ? { companyOutcome } : {}),
    })

    try {
      const decision = item.company
      if (decision.action === 'link') {
        const live = await matchService.filterLiveCompanyIds([decision.companyEntityId], scope)
        if (!live.includes(decision.companyEntityId)) {
          await this.reject(context, { outcome: 'failed_validation', code: 'company_gone' }, notes)
          return
        }
        companyEntityId = decision.companyEntityId
        companyOutcome = 'linked'
      } else if (decision.action === 'create') {
        const existingCompany = rematch.company.type === 'existing' ? rematch.company.companies[0] : undefined
        if (existingCompany) {
          companyEntityId = existingCompany.entityId
          companyOutcome = 'company_reused'
        } else {
          const mapped = businessDomain
            ? mapCompanyCreateInput({
                tenantId: identity.tenantId,
                organizationId: identity.organizationId,
                domain: businessDomain,
                contact,
                name: decision.name,
                ownerUserId: identity.userId,
              })
            : null
          if (!mapped) {
            await this.reject(context, { outcome: 'failed_validation', code: 'company_domain_missing' }, notes)
            return
          }
          notes.push(...mapped.notes)
          await this.ensureLease()
          companyEntityId = await this.executeCreate(CONTACTS_IMPORT_COMPANY_CREATE_COMMAND, mapped.input)
          companyOutcome = 'created'
          session.rememberCompany(mapped.input.domain, companyEntityId)
        }
      }

      const person = mapContactToPersonInput(contact, {
        tenantId: identity.tenantId,
        organizationId: identity.organizationId,
        companyDomain: businessDomain,
        companyEntityId,
        ownerUserId: identity.userId,
        nameOverride: item.nameOverride ?? null,
      })
      if (!person.ok) {
        await this.reject(context, { outcome: 'failed_validation', code: person.code, ...companyFields() }, notes)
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
        await this.reject(context, { outcome: 'failed', code: rejection, ...companyFields() }, notes)
        return
      }
      await this.recordFinalizeFailed(context, error, { personEntityId, companyEntityId, companyOutcome }, notes, matchService)
      return
    }

    const entry = withNotes(
      { index, contactId: item.contactId, outcome: 'created', personEntityId, ...companyFields() },
      notes,
    )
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
          companyEntityId,
          companyOutcome: isCompanyOutcome(entry.companyOutcome) ? entry.companyOutcome : null,
        },
        entry.notes ?? [],
        matchService,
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
    if (result.appended) this.counts[counter] += 1
  }

  private async reject(
    context: ItemContext,
    outcome: {
      outcome: ContactsImportItemOutcome
      code: ContactsImportItemCode
      companyEntityId?: string
      companyOutcome?: ContactsImportCompanyOutcome
    },
    notes: string[],
  ): Promise<void> {
    const entry = withNotes({ index: context.index, contactId: context.item.contactId, ...outcome }, notes)
    const result = await this.store.recordRejectedContactImportItem(this.em, {
      ...this.attempt,
      graphContactId: context.item.contactId,
      entry,
      counter: 'failed',
    })
    if (!result.held) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    if (result.appended) this.counts.failed += 1
  }

  private async recordFinalizeFailed(
    context: ItemContext,
    error: unknown,
    ids: {
      personEntityId: string | null
      companyEntityId: string | null
      companyOutcome: ContactsImportCompanyOutcome | null
    },
    notes: string[],
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    logger.error('Contacts import item outcome is unknown; its link stays pending', {
      err: error,
      importId: this.attempt.importId,
      index: context.index,
      personEntityId: ids.personEntityId,
      companyEntityId: ids.companyEntityId,
    })
    reportError(error, 'channel_ms365.contacts_import_item_failed', {
      importId: this.attempt.importId,
      index: context.index,
      itemCode: 'finalize_failed',
    })
    const entry = withNotes(
      {
        index: context.index,
        contactId: context.item.contactId,
        outcome: 'failed',
        code: 'finalize_failed',
        ...(ids.personEntityId ? { personEntityId: ids.personEntityId } : {}),
        ...(ids.companyEntityId ? { companyEntityId: ids.companyEntityId } : {}),
        ...(ids.companyOutcome ? { companyOutcome: ids.companyOutcome } : {}),
      },
      notes,
    )
    if (ids.personEntityId) {
      await this.appendPersonResult(entry, 'failed', ids.personEntityId, matchService)
      return
    }
    await this.appendResult(entry, 'failed')
  }

  private async appendPersonResult(
    entry: Ms365ContactImportResultEntry,
    counter: ContactImportResultCounter,
    personEntityId: string,
    matchService: ContactsImportMatchService,
  ): Promise<void> {
    const scope = this.scope()
    const result = await this.store.appendContactImportResultForPerson(
      this.em,
      { ...this.attempt, entry, counter },
      async (tx) => (await matchService.filterLivePersonIds([personEntityId], scope, { em: tx })).includes(personEntityId),
    )
    if (!result.held) {
      this.lost = true
      throw new ContactsImportLeaseLost()
    }
    if (result.appended) this.counts[counter] += 1
  }

  private async appendResult(entry: Ms365ContactImportResultEntry, counter: ContactImportResultCounter): Promise<void> {
    const appended = await this.store.appendContactImportResult(this.em, { ...this.attempt, entry, counter })
    if (appended) {
      this.counts[counter] += 1
      return
    }
    await this.ensureLease()
  }

  private async finish(status: Extract<ContactImportTerminalStatus, 'completed' | 'cancelled'>): Promise<ContactsImportRunResult> {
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

  private async fail(errorCode: ContactsImportJobErrorCode): Promise<ContactsImportRunResult> {
    let finished = false
    try {
      finished = await this.store.finishContactImportAttempt(this.em, { ...this.attempt, status: 'failed', errorCode })
    } catch (error) {
      logger.error('Contacts import could not record its failure', { err: error, importId: this.attempt.importId })
      reportError(error, 'channel_ms365.contacts_import_failed', { importId: this.attempt.importId })
      return { status: 'failed', errorCode }
    }
    if (!finished) return this.leaseLost()
    if (this.identity) {
      const errorMessage = await (this.deps.translateError ?? translateContactsImportError)(errorCode)
      await this.progressCall('fail', (progress, jobId, ctx) =>
        progress.failJob(jobId, { errorMessage, resultSummary: { ...this.counts } }, ctx))
    }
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
  return value === 'linked' || value === 'created' || value === 'company_reused'
}

function withNotes(entry: Ms365ContactImportResultEntry, notes: readonly string[]): Ms365ContactImportResultEntry {
  const unique = Array.from(new Set(notes))
  return unique.length > 0 ? { ...entry, notes: unique } : entry
}
