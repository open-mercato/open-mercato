import type { EntityManager } from '@mikro-orm/postgresql'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isResourceLockEnabled, normalizeIsoToken, parseOptimisticLockEnv } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { snapshotMoney, type Money, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import {
  CustomerPurchaseApproval,
  type CustomerGroupApprovalPolicy,
  type CustomerPurchaseApprovalActorType,
  type CustomerPurchaseApprovalSlotDecision,
  type CustomerPurchaseApprovalStatus,
  type CustomerPurchaseApprovalSubjectType,
  type CustomerPurchaseApprovalWithdrawnReason,
} from '../data/entities'
import { emitCustomerGroupsEvent } from '../events'
import { normalizeResolvedTerms, type CustomerGroupsService } from './customerGroupsService'
import { resolveCompanyCustomerId, resolveCustomerUserCompanyId } from '../lib/creditIdentity'
import {
  resolveApprovalPortalRecipientIds,
  type ApprovalAudienceCache,
  type PortalApprovalRbac,
} from '../lib/approvalPortalAudience'

// Purchase approvals (spec §5.6, §6, §6.6). Their own DI keys, never a method on
// `CustomerGroupsService` (G26). The amount is a `Money` stored exactly at the precision the
// caller's `Money` carries: it is a consent ceiling, not a ledger amount (RL-13).
//
// Every transition is one compare-and-set statement on `status = 'pending'` with the
// database clock (`now()`), run through `em.execute` so it joins the caller's transaction.
// Postgres re-evaluates the WHERE and the SET of a concurrent update against the committed
// row, so a decision computes the final status from the other slot in the same statement,
// and only the call whose own RETURNING shows a terminal status emits. Decide and withdraw
// require `expires_at > now()`; the expiry job requires `expires_at <= now()`. Every read
// reports a pending row past `expires_at` as `expired` (derived expiry).
//
// Events are published only after the writing statement commits: a call on an `em` that is
// not in a transaction emits right after its statement; a call that joined the caller's
// transaction queues its events for `drainPendingEvents()`, and the caller emits them after
// its own commit with `emitPendingApprovalEvents`. The portal audience is resolved at emit
// time, outside the caller's transaction.

export type CommerceScope = { tenantId: string; organizationId: string }

export type ApprovalActor =
  | { actorType: 'customer_user'; actorId: string; customerEntityId: string }
  | { actorType: 'staff_user'; actorId: string }

export type ApprovalSystemWithdrawReason = Exclude<CustomerPurchaseApprovalWithdrawnReason, 'requester'>

export type ApprovalWithdrawActor = ApprovalActor | { actorType: 'system'; reason: ApprovalSystemWithdrawReason }

export type ApprovalDecider = { actorType: CustomerPurchaseApprovalActorType; actorId: string }

export type ApprovalSlotView = {
  decision: CustomerPurchaseApprovalSlotDecision
  decidedBy: ApprovalDecider | null
  decidedAt: string | null
  note: string | null
}

export type ApprovalView = {
  id: string
  customerId: string
  subjectType: CustomerPurchaseApprovalSubjectType
  subjectId: string
  amountGross: Money
  approvalPolicy: CustomerGroupApprovalPolicy
  status: CustomerPurchaseApprovalStatus
  requestedBy: ApprovalDecider
  buyer: ApprovalSlotView
  merchant: ApprovalSlotView
  withdrawnReason: CustomerPurchaseApprovalWithdrawnReason | null
  decidedAt: string | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

export type RequestApprovalInput = {
  scope: CommerceScope
  buyer: { customerIds: string[] }
  requestedBy: ApprovalActor
  subjectType: CustomerPurchaseApprovalSubjectType
  subjectId: string
  amountGross: Money
  expiresAt?: Date
}

export type RequestApprovalResult = { approval: ApprovalView; created: boolean }

export type CheckRequestEligibilityInput = {
  scope: CommerceScope
  buyer: { customerIds: string[] }
  requestedBy: { actorType: 'customer_user'; actorId: string }
}

export type RequestEligibility = { eligible: true } | { eligible: false; reason: 'company_required' }

export type GetApprovalInput = { scope: CommerceScope; approvalId: string }

export type GetActiveApprovalForSubjectInput = {
  scope: CommerceScope
  subjectType: CustomerPurchaseApprovalSubjectType
  subjectId: string
}

export type WithdrawApprovalInput = { scope: CommerceScope; approvalId: string; actor: ApprovalWithdrawActor }

export type DecideApprovalInput = {
  scope: CommerceScope
  approvalId: string
  decision: 'approved' | 'rejected'
  actor: ApprovalActor
  note?: string
  expectedUpdatedAt?: string | null
}

export interface CustomerPurchaseApprovalService {
  requestApproval(input: RequestApprovalInput): Promise<RequestApprovalResult>
  getApproval(input: GetApprovalInput): Promise<ApprovalView | null>
  /** Read-only: the buyer checks of `requestApproval` that end in `invalid_buyer`, without a write or an event. */
  checkRequestEligibility?(input: CheckRequestEligibilityInput): Promise<RequestEligibility>
  getActiveApprovalForSubject(input: GetActiveApprovalForSubjectInput): Promise<ApprovalView | null>
  withdrawApproval(input: WithdrawApprovalInput): Promise<ApprovalView>
  decideApproval(input: DecideApprovalInput): Promise<ApprovalView>
}

export type ApprovalEventId =
  | 'customer_groups.approval.requested'
  | 'customer_groups.approval.approved'
  | 'customer_groups.approval.rejected'
  | 'customer_groups.approval.expired'
  | 'customer_groups.approval.withdrawn'

export type ApprovalEventDecidedBy = {
  actorType: CustomerPurchaseApprovalActorType | 'system'
  actorId: string | null
}

export type ApprovalEventPayload = {
  tenantId: string
  organizationId: string
  recipientUserIds: string[]
  approvalId: string
  customerId: string
  subjectType: CustomerPurchaseApprovalSubjectType
  subjectId: string
  amountGross: MoneySnapshot
  approvalPolicy: CustomerGroupApprovalPolicy
  status: CustomerPurchaseApprovalStatus
  buyerDecision: CustomerPurchaseApprovalSlotDecision
  merchantDecision: CustomerPurchaseApprovalSlotDecision
  requestedBy: ApprovalDecider
  decidedBy?: ApprovalEventDecidedBy
  withdrawnReason?: CustomerPurchaseApprovalWithdrawnReason
}

export type ApprovalEventEmitOptions = { persistent: true; tenantId: string; organizationId: string }

export type PendingApprovalEvent = {
  eventId: ApprovalEventId
  payload: Omit<ApprovalEventPayload, 'recipientUserIds'>
  options: ApprovalEventEmitOptions
}

export type ApprovalEventAudience = {
  em: EntityManager
  rbac: PortalApprovalRbac | null
  cache?: ApprovalAudienceCache | null
}

export interface TransactionalCustomerPurchaseApprovalService extends CustomerPurchaseApprovalService {
  drainPendingEvents(): PendingApprovalEvent[]
}

export type CustomerPurchaseApprovalServiceFactory = (em: EntityManager) => TransactionalCustomerPurchaseApprovalService

export type CustomerPurchaseApprovalServiceDeps = {
  customerGroupsService: CustomerGroupsService
  moduleConfigService?: ModuleConfigService | null
  customerRbacService?: PortalApprovalRbac | null
}

export type CustomerPurchaseApprovalServiceErrorCode =
  | 'invalid_buyer'
  | 'invalid_expires_at'
  | 'approval_not_found'
  | 'approval_not_pending'
  | 'approval_self_decision_forbidden'
  | 'approval_withdraw_forbidden'

export type ApprovalSlotDecisionDetails = {
  decision: CustomerPurchaseApprovalSlotDecision
  decidedBy: ApprovalDecider | null
  decidedAt: string | null
}

export type ApprovalNotPendingDetails = {
  status: CustomerPurchaseApprovalStatus
  buyerDecision: CustomerPurchaseApprovalSlotDecision
  merchantDecision: CustomerPurchaseApprovalSlotDecision
  buyer: ApprovalSlotDecisionDetails
  merchant: ApprovalSlotDecisionDetails
}

const CUSTOMER_PURCHASE_APPROVAL_SERVICE_ERROR_NAME = 'CustomerPurchaseApprovalServiceError'

const CUSTOMER_PURCHASE_APPROVAL_SERVICE_ERROR_CODES: ReadonlySet<string> =
  new Set<CustomerPurchaseApprovalServiceErrorCode>([
    'invalid_buyer',
    'invalid_expires_at',
    'approval_not_found',
    'approval_not_pending',
    'approval_self_decision_forbidden',
    'approval_withdraw_forbidden',
  ])

export class CustomerPurchaseApprovalServiceError extends Error {
  readonly code: CustomerPurchaseApprovalServiceErrorCode
  readonly details?: ApprovalNotPendingDetails

  constructor(code: CustomerPurchaseApprovalServiceErrorCode, message: string, details?: ApprovalNotPendingDetails) {
    super(message)
    this.name = CUSTOMER_PURCHASE_APPROVAL_SERVICE_ERROR_NAME
    this.code = code
    if (details) this.details = details
  }
}

// Recognised by shape, never with `instanceof`, which fails across bundles in a
// production build (#8820).
export function isCustomerPurchaseApprovalServiceError(err: unknown): err is CustomerPurchaseApprovalServiceError {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { name?: unknown; code?: unknown }
  return (
    candidate.name === CUSTOMER_PURCHASE_APPROVAL_SERVICE_ERROR_NAME &&
    typeof candidate.code === 'string' &&
    CUSTOMER_PURCHASE_APPROVAL_SERVICE_ERROR_CODES.has(candidate.code)
  )
}

const REQUEST_APPROVAL_ATTEMPTS = 3

export const APPROVAL_EXPIRY_CONFIG_MODULE_ID = 'customer_groups'
export const APPROVAL_EXPIRY_CONFIG_NAME = 'approval_expiry_days'
export const DEFAULT_APPROVAL_EXPIRY_DAYS = 14

export const CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID = 'customer_groups:customer_purchase_approval'
export const CUSTOMER_PURCHASE_APPROVALS_TABLE = 'customer_purchase_approvals'

type Slot = 'buyer' | 'merchant'

const SLOT_COLUMNS: Record<Slot, { decision: string; actorType: string; actorId: string; decidedAt: string; note: string; other: string }> = {
  buyer: {
    decision: 'buyer_decision',
    actorType: 'buyer_decided_by_actor_type',
    actorId: 'buyer_decided_by_actor_id',
    decidedAt: 'buyer_decided_at',
    note: 'buyer_decision_note',
    other: 'merchant_decision',
  },
  merchant: {
    decision: 'merchant_decision',
    actorType: 'merchant_decided_by_actor_type',
    actorId: 'merchant_decided_by_actor_id',
    decidedAt: 'merchant_decided_at',
    note: 'merchant_decision_note',
    other: 'buyer_decision',
  },
}

const TERMINAL_DECISION_STATUSES: ReadonlySet<string> = new Set(['approved', 'rejected'])

export function initialSlotDecisions(policy: CustomerGroupApprovalPolicy): {
  buyerDecision: CustomerPurchaseApprovalSlotDecision
  merchantDecision: CustomerPurchaseApprovalSlotDecision
} {
  if (policy === 'buyer') return { buyerDecision: 'pending', merchantDecision: 'not_required' }
  if (policy === 'merchant') return { buyerDecision: 'not_required', merchantDecision: 'pending' }
  return { buyerDecision: 'pending', merchantDecision: 'pending' }
}

export function resolveApprovalStatus(row: CustomerPurchaseApproval, databaseNow: Date): CustomerPurchaseApprovalStatus {
  if (row.status === 'pending' && row.expiresAt.getTime() <= databaseNow.getTime()) return 'expired'
  return row.status
}

function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function decider(actorType: CustomerPurchaseApprovalActorType | null | undefined, actorId: string | null | undefined): ApprovalDecider | null {
  return actorType && actorId ? { actorType, actorId } : null
}

function slotDetails(row: CustomerPurchaseApproval, slot: Slot): ApprovalSlotDecisionDetails {
  if (slot === 'buyer') {
    return {
      decision: row.buyerDecision,
      decidedBy: decider(row.buyerDecidedByActorType, row.buyerDecidedByActorId),
      decidedAt: isoOrNull(row.buyerDecidedAt),
    }
  }
  return {
    decision: row.merchantDecision,
    decidedBy: decider(row.merchantDecidedByActorType, row.merchantDecidedByActorId),
    decidedAt: isoOrNull(row.merchantDecidedAt),
  }
}

export function toApprovalView(row: CustomerPurchaseApproval, databaseNow: Date): ApprovalView {
  return {
    id: row.id,
    customerId: row.customerId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    amountGross: moneyFromColumns(row.amountGross),
    approvalPolicy: row.approvalPolicy,
    status: resolveApprovalStatus(row, databaseNow),
    requestedBy: { actorType: row.requestedByActorType, actorId: row.requestedByActorId },
    buyer: { ...slotDetails(row, 'buyer'), note: row.buyerDecisionNote ?? null },
    merchant: { ...slotDetails(row, 'merchant'), note: row.merchantDecisionNote ?? null },
    withdrawnReason: row.withdrawnReason ?? null,
    decidedAt: isoOrNull(row.decidedAt),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function buildApprovalEvent(
  eventId: ApprovalEventId,
  row: CustomerPurchaseApproval,
  decidedBy?: ApprovalEventDecidedBy,
): PendingApprovalEvent {
  return {
    eventId,
    payload: {
      tenantId: row.tenantId,
      organizationId: row.organizationId,
      approvalId: row.id,
      customerId: row.customerId,
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      amountGross: snapshotMoney(moneyFromColumns(row.amountGross)),
      approvalPolicy: row.approvalPolicy,
      status: row.status,
      buyerDecision: row.buyerDecision,
      merchantDecision: row.merchantDecision,
      requestedBy: { actorType: row.requestedByActorType, actorId: row.requestedByActorId },
      ...(decidedBy ? { decidedBy } : {}),
      ...(row.withdrawnReason ? { withdrawnReason: row.withdrawnReason } : {}),
    },
    options: { persistent: true, tenantId: row.tenantId, organizationId: row.organizationId },
  }
}

export async function emitPendingApprovalEvents(
  events: readonly PendingApprovalEvent[],
  audience: ApprovalEventAudience,
): Promise<void> {
  for (const event of events) {
    const recipientUserIds = await resolveApprovalPortalRecipientIds({
      em: audience.em,
      rbac: audience.rbac,
      cache: audience.cache ?? null,
      approval: {
        tenantId: event.payload.tenantId,
        organizationId: event.payload.organizationId,
        customerId: event.payload.customerId,
        requestedByActorType: event.payload.requestedBy.actorType,
        requestedByActorId: event.payload.requestedBy.actorId,
      },
    })
    await emitCustomerGroupsEvent(event.eventId, { ...event.payload, recipientUserIds }, event.options)
  }
}

export async function readDatabaseNow(em: EntityManager): Promise<Date> {
  const rows = await em.execute<Array<{ now: Date | string }>>('select now() as now')
  const value = rows[0]?.now
  const parsed = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(parsed.getTime())) throw new Error('[internal] database clock read returned no timestamp')
  return parsed
}

export async function resolveApprovalExpiryDays(
  moduleConfigService: ModuleConfigService | null | undefined,
  scope: CommerceScope,
): Promise<number> {
  if (!moduleConfigService) return DEFAULT_APPROVAL_EXPIRY_DAYS
  const raw = await moduleConfigService.getValue<unknown>(APPROVAL_EXPIRY_CONFIG_MODULE_ID, APPROVAL_EXPIRY_CONFIG_NAME, {
    defaultValue: DEFAULT_APPROVAL_EXPIRY_DAYS,
    scope: { tenantId: scope.tenantId },
  })
  const days = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  return typeof days === 'number' && Number.isFinite(days) && days > 0 ? days : DEFAULT_APPROVAL_EXPIRY_DAYS
}

function invalidBuyer(reason: string): CustomerPurchaseApprovalServiceError {
  return new CustomerPurchaseApprovalServiceError('invalid_buyer', `[internal] requestApproval: ${reason}`)
}

function notFound(): CustomerPurchaseApprovalServiceError {
  return new CustomerPurchaseApprovalServiceError('approval_not_found', '[internal] purchase approval not found in scope')
}

function selfDecisionForbidden(): CustomerPurchaseApprovalServiceError {
  return new CustomerPurchaseApprovalServiceError(
    'approval_self_decision_forbidden',
    '[internal] the requester cannot decide their own approval request',
  )
}

function withdrawForbidden(): CustomerPurchaseApprovalServiceError {
  return new CustomerPurchaseApprovalServiceError(
    'approval_withdraw_forbidden',
    '[internal] only the requester may withdraw a pending approval request',
  )
}

export function notPendingDetails(row: CustomerPurchaseApproval, databaseNow: Date): ApprovalNotPendingDetails {
  return {
    status: resolveApprovalStatus(row, databaseNow),
    buyerDecision: row.buyerDecision,
    merchantDecision: row.merchantDecision,
    buyer: slotDetails(row, 'buyer'),
    merchant: slotDetails(row, 'merchant'),
  }
}

function notPending(row: CustomerPurchaseApproval, databaseNow: Date): CustomerPurchaseApprovalServiceError {
  return new CustomerPurchaseApprovalServiceError(
    'approval_not_pending',
    '[internal] the approval request, or the caller\'s slot, is no longer pending',
    notPendingDetails(row, databaseNow),
  )
}

export class DefaultCustomerPurchaseApprovalService implements TransactionalCustomerPurchaseApprovalService {
  private pendingEvents: PendingApprovalEvent[] = []

  constructor(
    protected readonly em: EntityManager,
    protected readonly deps: CustomerPurchaseApprovalServiceDeps,
  ) {}

  drainPendingEvents(): PendingApprovalEvent[] {
    const drained = this.pendingEvents
    this.pendingEvents = []
    return drained
  }

  async checkRequestEligibility(input: CheckRequestEligibilityInput): Promise<RequestEligibility> {
    const buyer = await this.resolveRequestBuyer(input)
    return buyer.eligible ? { eligible: true } : { eligible: false, reason: 'company_required' }
  }

  private async resolveRequestBuyer(
    input: Pick<RequestApprovalInput, 'scope' | 'buyer'> & { requestedBy: { actorType: string; actorId: string } },
  ): Promise<{ eligible: true; customerId: string; customerIds: string[] } | { eligible: false; detail: string }> {
    const { scope } = input
    const customerIds = Array.isArray(input.buyer?.customerIds) ? input.buyer.customerIds : []
    if (!customerIds.length) return { eligible: false, detail: 'buyer.customerIds must not be empty' }
    const customerId = await resolveCompanyCustomerId(this.em, customerIds, scope)
    if (!customerId) return { eligible: false, detail: 'buyer.customerIds name no live company of the scope' }
    if (input.requestedBy.actorType === 'customer_user') {
      const requesterCompanyId = await resolveCustomerUserCompanyId(this.em, input.requestedBy.actorId, scope)
      if (requesterCompanyId !== customerId) {
        return { eligible: false, detail: 'the requesting customer user does not belong to the buyer company' }
      }
    }
    return { eligible: true, customerId, customerIds }
  }

  async requestApproval(input: RequestApprovalInput): Promise<RequestApprovalResult> {
    const { scope } = input
    const buyer = await this.resolveRequestBuyer(input)
    if (!buyer.eligible) throw invalidBuyer(buyer.detail)
    const { customerId, customerIds } = buyer
    if (input.expiresAt && !(input.expiresAt.getTime() > (await readDatabaseNow(this.em)).getTime())) {
      throw new CustomerPurchaseApprovalServiceError('invalid_expires_at', '[internal] requestApproval: expiresAt must lie in the future')
    }

    const joined = this.em.isInTransaction()
    const events: PendingApprovalEvent[] = []
    let insertValues: unknown[] | null = null

    for (let attempt = 0; attempt < REQUEST_APPROVAL_ATTEMPTS; attempt += 1) {
      const staleIds = await this.expireStalePendingForSubject(input)
      for (const staleId of staleIds) {
        const stale = await this.loadRow(scope, staleId)
        if (stale) events.push(buildApprovalEvent('customer_groups.approval.expired', stale, { actorType: 'system', actorId: null }))
      }

      const existing = await this.findPendingForSubject(scope, input.subjectType, input.subjectId)
      if (existing) {
        await this.publish(events, joined)
        return { approval: toApprovalView(existing, await readDatabaseNow(this.em)), created: false }
      }

      insertValues ??= await this.buildInsertValues(input, customerId, customerIds)
      const inserted = await this.em.execute<Array<{ id: string }>>(
        `insert into ${CUSTOMER_PURCHASE_APPROVALS_TABLE} (
            organization_id, tenant_id, customer_id, requested_by_actor_type, requested_by_actor_id,
            subject_type, subject_id, amount_gross_amount, amount_gross_currency_code, amount_gross_currency_decimal_places,
            approval_policy, status, buyer_decision, merchant_decision, expires_at, created_at, updated_at
          ) values (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?,
            coalesce(?::timestamptz, now() + (?::double precision * interval '1 day')), now(), now()
          )
          on conflict (tenant_id, subject_type, subject_id) where status = 'pending' do nothing
          returning id`,
        insertValues,
      )

      const createdId = inserted[0]?.id
      const row = createdId
        ? await this.loadRow(scope, createdId)
        : await this.findPendingForSubject(scope, input.subjectType, input.subjectId)
      if (!row) continue
      if (createdId) events.push(buildApprovalEvent('customer_groups.approval.requested', row))

      await this.publish(events, joined)
      return { approval: toApprovalView(row, await readDatabaseNow(this.em)), created: Boolean(createdId) }
    }

    await this.publish(events, joined)
    throw new Error('[internal] requestApproval: the pending approval of the subject is not visible in this scope')
  }

  async getApproval(input: GetApprovalInput): Promise<ApprovalView | null> {
    const row = await this.loadRow(input.scope, input.approvalId)
    return row ? toApprovalView(row, await readDatabaseNow(this.em)) : null
  }

  async getActiveApprovalForSubject(input: GetActiveApprovalForSubjectInput): Promise<ApprovalView | null> {
    const row = await this.findPendingForSubject(input.scope, input.subjectType, input.subjectId)
    if (!row) return null
    const view = toApprovalView(row, await readDatabaseNow(this.em))
    return view.status === 'pending' ? view : null
  }

  async withdrawApproval(input: WithdrawApprovalInput): Promise<ApprovalView> {
    const { scope, approvalId, actor } = input
    const current = await this.loadRow(scope, approvalId)
    if (!current) throw notFound()

    let withdrawnReason: CustomerPurchaseApprovalWithdrawnReason
    let decidedBy: ApprovalEventDecidedBy
    if (actor.actorType === 'system') {
      withdrawnReason = actor.reason
      decidedBy = { actorType: 'system', actorId: null }
    } else {
      if (actor.actorType === 'customer_user') await this.assertCustomerUserOfCompany(actor.actorId, current, scope)
      if (current.requestedByActorType !== actor.actorType || current.requestedByActorId !== actor.actorId) {
        throw withdrawForbidden()
      }
      withdrawnReason = 'requester'
      decidedBy = { actorType: actor.actorType, actorId: actor.actorId }
    }

    const joined = this.em.isInTransaction()
    const updated = await this.em.execute<Array<{ id: string }>>(
      `update ${CUSTOMER_PURCHASE_APPROVALS_TABLE}
          set status = 'withdrawn', withdrawn_reason = ?, decided_at = now(), updated_at = now()
        where id = ? and tenant_id = ? and organization_id = ? and status = 'pending' and expires_at > now()
        returning id`,
      [withdrawnReason, approvalId, scope.tenantId, scope.organizationId],
    )
    return this.finishTransition(scope, approvalId, updated.length > 0, joined, (row) =>
      buildApprovalEvent('customer_groups.approval.withdrawn', row, decidedBy),
    )
  }

  async decideApproval(input: DecideApprovalInput): Promise<ApprovalView> {
    const { scope, approvalId, decision, actor } = input
    const current = await this.loadRow(scope, approvalId)
    if (!current) throw notFound()
    if (actor.actorType === 'customer_user') await this.assertCustomerUserOfCompany(actor.actorId, current, scope)
    if (current.requestedByActorType === actor.actorType && current.requestedByActorId === actor.actorId) {
      throw selfDecisionForbidden()
    }

    const expectedUpdatedAt = isResourceLockEnabled(parseOptimisticLockEnv(process.env.OM_OPTIMISTIC_LOCK), CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID)
      ? normalizeIsoToken(input.expectedUpdatedAt ?? '')
      : null
    assertOptimisticLock({
      resourceKind: CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID,
      resourceId: approvalId,
      expected: expectedUpdatedAt,
      current: current.updatedAt,
    })

    const slot: Slot = actor.actorType === 'customer_user' ? 'buyer' : 'merchant'
    const columns = SLOT_COLUMNS[slot]
    const note = await this.encryptNote(scope, columns.note, input.note ?? null)
    const decisionValue = decision === 'rejected' ? 'rejected' : 'approved'

    const joined = this.em.isInTransaction()
    const updated = await this.em.execute<Array<{ id: string; status: string }>>(
      `update ${CUSTOMER_PURCHASE_APPROVALS_TABLE}
          set ${columns.decision} = ?,
              ${columns.actorType} = ?,
              ${columns.actorId} = ?,
              ${columns.decidedAt} = now(),
              ${columns.note} = ?,
              status = case
                when ? = 'rejected' or ${columns.other} = 'rejected' then 'rejected'
                when ${columns.other} in ('approved', 'not_required') then 'approved'
                else 'pending'
              end,
              decided_at = case
                when ? = 'rejected' or ${columns.other} in ('rejected', 'approved', 'not_required') then now()
                else null
              end,
              updated_at = now()
        where id = ? and tenant_id = ? and organization_id = ?
          and status = 'pending' and ${columns.decision} = 'pending' and expires_at > now()
          and (?::timestamptz is null or date_trunc('milliseconds', updated_at) = ?::timestamptz)
        returning id, status`,
      [
        decisionValue,
        actor.actorType,
        actor.actorId,
        note,
        decisionValue,
        decisionValue,
        approvalId,
        scope.tenantId,
        scope.organizationId,
        expectedUpdatedAt,
        expectedUpdatedAt,
      ],
    )
    if (!updated.length && expectedUpdatedAt) {
      const latest = await this.loadRow(scope, approvalId)
      assertOptimisticLock({
        resourceKind: CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID,
        resourceId: approvalId,
        expected: expectedUpdatedAt,
        current: latest?.updatedAt,
      })
    }
    const won = updated.length > 0
    const terminal = won && TERMINAL_DECISION_STATUSES.has(updated[0].status)
    return this.finishTransition(scope, approvalId, won, joined, (row) =>
      terminal
        ? buildApprovalEvent(
            row.status === 'approved' ? 'customer_groups.approval.approved' : 'customer_groups.approval.rejected',
            row,
            { actorType: actor.actorType, actorId: actor.actorId },
          )
        : null,
    )
  }

  protected async finishTransition(
    scope: CommerceScope,
    approvalId: string,
    won: boolean,
    joined: boolean,
    buildEvent: (row: CustomerPurchaseApproval) => PendingApprovalEvent | null,
  ): Promise<ApprovalView> {
    const row = await this.loadRow(scope, approvalId)
    if (!row) throw notFound()
    const databaseNow = await readDatabaseNow(this.em)
    if (!won) throw notPending(row, databaseNow)
    const event = buildEvent(row)
    if (event) await this.publish([event], joined)
    return toApprovalView(row, databaseNow)
  }

  protected async publish(events: PendingApprovalEvent[], joined: boolean): Promise<void> {
    if (!events.length) return
    if (joined) {
      this.pendingEvents.push(...events)
      return
    }
    await emitPendingApprovalEvents(events, { em: this.em, rbac: this.deps.customerRbacService ?? null })
  }

  protected async assertCustomerUserOfCompany(
    customerUserId: string,
    approval: CustomerPurchaseApproval,
    scope: CommerceScope,
  ): Promise<void> {
    const companyId = await resolveCustomerUserCompanyId(this.em, customerUserId, scope)
    if (!companyId || companyId !== approval.customerId) throw notFound()
  }

  protected async encryptNote(scope: CommerceScope, column: string, note: string | null): Promise<string | null> {
    if (note === null) return null
    const encryption = resolveTenantEncryptionService(this.em)
    if (!encryption) return note
    const sealed = await encryption.encryptEntityPayload(
      CUSTOMER_PURCHASE_APPROVAL_ENTITY_ID,
      { [column]: note },
      scope.tenantId,
      scope.organizationId,
      { em: this.em },
    )
    const value = sealed[column]
    return typeof value === 'string' ? value : note
  }

  protected async buildInsertValues(
    input: RequestApprovalInput,
    customerId: string,
    customerIds: readonly string[],
  ): Promise<unknown[]> {
    const { scope } = input
    const terms = await this.deps.customerGroupsService.resolveTerms({
      customerId: null,
      customerIds: [...customerIds],
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const approvalPolicy = normalizeResolvedTerms(terms).approvalPolicy
    const { buyerDecision, merchantDecision } = initialSlotDecisions(approvalPolicy)
    const expiryDays = await resolveApprovalExpiryDays(this.deps.moduleConfigService, scope)
    const amount = snapshotMoney(input.amountGross)
    return [
      scope.organizationId,
      scope.tenantId,
      customerId,
      input.requestedBy.actorType,
      input.requestedBy.actorId,
      input.subjectType,
      input.subjectId,
      amount.amount,
      amount.currencyCode,
      amount.currencyDecimalPlaces,
      approvalPolicy,
      buyerDecision,
      merchantDecision,
      input.expiresAt ? input.expiresAt.toISOString() : null,
      expiryDays,
    ]
  }

  protected async expireStalePendingForSubject(input: RequestApprovalInput): Promise<string[]> {
    const rows = await this.em.execute<Array<{ id: string }>>(
      `update ${CUSTOMER_PURCHASE_APPROVALS_TABLE}
          set status = 'expired', decided_at = now(), updated_at = now()
        where tenant_id = ? and organization_id = ? and subject_type = ? and subject_id = ?
          and status = 'pending' and expires_at <= now()
        returning id`,
      [input.scope.tenantId, input.scope.organizationId, input.subjectType, input.subjectId],
    )
    return rows.map((row) => row.id)
  }

  protected loadRow(scope: CommerceScope, approvalId: string): Promise<CustomerPurchaseApproval | null> {
    return findOneWithDecryption(
      this.em,
      CustomerPurchaseApproval,
      { id: approvalId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { refresh: true },
      scope,
    )
  }

  protected findPendingForSubject(
    scope: CommerceScope,
    subjectType: CustomerPurchaseApprovalSubjectType,
    subjectId: string,
  ): Promise<CustomerPurchaseApproval | null> {
    return findOneWithDecryption(
      this.em,
      CustomerPurchaseApproval,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, subjectType, subjectId, status: 'pending' },
      { refresh: true },
      scope,
    )
  }
}

export function createCustomerPurchaseApprovalService(
  em: EntityManager,
  deps: CustomerPurchaseApprovalServiceDeps,
): TransactionalCustomerPurchaseApprovalService {
  return new DefaultCustomerPurchaseApprovalService(em, deps)
}
