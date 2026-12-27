import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode, type EntityClass } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import type { EventBus } from '@open-mercato/events/types'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { InboxActionExecutionContext } from '@open-mercato/shared/modules/inbox-actions'
import type { CrossModuleEntities } from './executionEngine'
export { formatZodErrors } from './validation'

// ---------------------------------------------------------------------------
// Context type used by helper functions (concrete types for ORM/DI access)
// ---------------------------------------------------------------------------

export interface ExecutionHelperContext {
  em: EntityManager
  userId: string
  tenantId: string
  organizationId: string
  eventBus?: EventBus | null
  container: AwilixContainer
  auth?: AuthContext
  entities?: CrossModuleEntities
}

type OperationLogEntryLike = {
  id?: string | null
  undoToken?: string | null
  commandId?: string | null
  actionLabel?: string | null
  resourceKind?: string | null
  resourceId?: string | null
  createdAt?: Date | string | null
}

const LAST_OPERATION_LOG_ENTRY = Symbol('inboxOps:lastOperationLogEntry')

type OperationLogCarrier = {
  [LAST_OPERATION_LOG_ENTRY]?: OperationLogEntryLike | null
}

/**
 * Cast InboxActionExecutionContext (from shared) to the concrete helper context.
 * The inbox-actions.ts handlers receive InboxActionExecutionContext but helpers
 * need concrete EntityManager / AwilixContainer types.
 */
export function asHelperContext(ctx: InboxActionExecutionContext): ExecutionHelperContext {
  return ctx as unknown as ExecutionHelperContext
}

export function clearLatestCommandLogEntry(ctx: object) {
  ;(ctx as OperationLogCarrier)[LAST_OPERATION_LOG_ENTRY] = null
}

export function readLatestCommandLogEntry(ctx: object): OperationLogEntryLike | null {
  return (ctx as OperationLogCarrier)[LAST_OPERATION_LOG_ENTRY] ?? null
}

interface FeatureCheckingRbacService {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string; organizationId: string },
  ) => Promise<boolean>
}

// Super-admin status is the immutable `isSuperAdmin` flag derived from the ACL
// `is_super_admin` column at session resolution. Never fall back to comparing the
// auth context's `roles` against a literal like 'superadmin' — role names are
// tenant-mutable and trivially spoofable, so a role-name fallback would let a tenant
// admin mint a `superadmin`-named role to bypass every inbox-ops feature gate
// (#2699). Mirrors the scheduler module's hardened gate.
function hasSuperAdminAccess(auth: ExecutionHelperContext['auth']): boolean {
  if (!auth || typeof auth !== 'object') return false
  return (auth as Record<string, unknown>).isSuperAdmin === true
}

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class ExecutionError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

export async function executeCommand<TInput, TResult>(
  ctx: ExecutionHelperContext,
  commandId: string,
  input: TInput,
): Promise<TResult> {
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  if (!commandBus || typeof commandBus.execute !== 'function') {
    throw new ExecutionError('Command bus is not available', 503)
  }

  const auth =
    ctx.auth ??
    ({
      sub: ctx.userId,
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      orgId: ctx.organizationId,
      isSuperAdmin: false,
    } satisfies Exclude<AuthContext, null>)

  const commandContext: CommandRuntimeContext = {
    container: ctx.container,
    auth,
    organizationScope: null,
    selectedOrganizationId: ctx.organizationId,
    organizationIds: [ctx.organizationId],
  }

  const { result, logEntry } = await commandBus.execute<TInput, TResult>(commandId, {
    input,
    ctx: commandContext,
  })

  if (logEntry?.undoToken && logEntry.id && logEntry.commandId) {
    ;(ctx as ExecutionHelperContext & OperationLogCarrier)[LAST_OPERATION_LOG_ENTRY] = logEntry
  }

  return result
}

export async function userHasFeature(
  ctx: ExecutionHelperContext,
  feature: string,
): Promise<boolean> {
  if (!feature || feature.trim().length === 0) return false
  if (hasSuperAdminAccess(ctx.auth)) return true

  try {
    const rbacService = ctx.container.resolve('rbacService') as FeatureCheckingRbacService
    if (!rbacService || typeof rbacService.userHasAllFeatures !== 'function') {
      return false
    }
    return rbacService.userHasAllFeatures(
      ctx.userId,
      [feature],
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    )
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Entity resolution
// ---------------------------------------------------------------------------

export function resolveEntityClass<K extends keyof CrossModuleEntities>(
  ctx: ExecutionHelperContext,
  key: K,
): CrossModuleEntities[K] | null {
  const fromEntities = ctx.entities?.[key]
  if (fromEntities) return fromEntities
  try { return ctx.container.resolve(key) } catch { return null }
}

// ---------------------------------------------------------------------------
// Source metadata
// ---------------------------------------------------------------------------

export function buildSourceMetadata(actionId: string, proposalId: string): Record<string, unknown> {
  return {
    source: 'inbox_ops',
    inboxOpsActionId: actionId,
    inboxOpsProposalId: proposalId,
  }
}

// ---------------------------------------------------------------------------
// Order resolution
// ---------------------------------------------------------------------------

export async function resolveOrderByReference(
  ctx: ExecutionHelperContext,
  orderId?: string,
  orderNumber?: string,
): Promise<{ id: string; orderNumber: string; currencyCode: string; comments?: string | null }> {
  const SalesOrderClass = resolveEntityClass(ctx, 'SalesOrder')
  if (!SalesOrderClass) {
    throw new ExecutionError('Sales module entities not available', 503)
  }

  const where: Record<string, unknown> = {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    deletedAt: null,
  }
  if (orderId) {
    where.id = orderId
    if (orderNumber?.trim()) where.orderNumber = orderNumber.trim()
  } else if (orderNumber && orderNumber.trim().length > 0) {
    where.orderNumber = orderNumber.trim()
  } else {
    throw new ExecutionError('Order reference is required', 400)
  }

  const order = await findOneWithDecryption(
    ctx.em,
    SalesOrderClass,
    where,
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )
  if (!order) {
    throw new ExecutionError('Referenced order not found', 404)
  }
  return order
}

// ---------------------------------------------------------------------------
// Channel resolution
// ---------------------------------------------------------------------------

export async function resolveFirstChannelId(ctx: ExecutionHelperContext): Promise<string | null> {
  const SalesChannelClass = resolveEntityClass(ctx, 'SalesChannel')
  if (!SalesChannelClass) return null

  try {
    const channel = await findOneWithDecryption(
      ctx.em,
      SalesChannelClass,
      {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        deletedAt: null,
      },
      { orderBy: { name: 'ASC' } },
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    )
    return channel?.id ?? null
  } catch {
    return null
  }
}

export async function resolveEffectiveDocumentKind(
  ctx: ExecutionHelperContext,
  channelId: string,
): Promise<'order' | 'quote'> {
  const SalesChannelClass = resolveEntityClass(ctx, 'SalesChannel')
  if (!SalesChannelClass) return 'order'

  const channel = await findOneWithDecryption(
    ctx.em,
    SalesChannelClass,
    {
      id: channelId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )
  if (!channel) return 'order'

  const metadata = channel.metadata as Record<string, unknown> | null
  if (metadata?.quotesRequired === true) {
    return 'quote'
  }
  return 'order'
}

// ---------------------------------------------------------------------------
// Shipment status resolution
// ---------------------------------------------------------------------------

const SALES_SHIPMENT_STATUS_DICTIONARY_KEY = 'sales.shipment_status'

export async function resolveShipmentStatusEntryId(
  ctx: ExecutionHelperContext,
  statusLabel: string,
): Promise<string | null> {
  const DictionaryClass = resolveEntityClass(ctx, 'Dictionary')
  const DictionaryEntryClass = resolveEntityClass(ctx, 'DictionaryEntry')
  if (!DictionaryClass || !DictionaryEntryClass) return null

  const encryptionScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }

  const dictionary = await findOneWithDecryption(
    ctx.em,
    DictionaryClass,
    {
      key: SALES_SHIPMENT_STATUS_DICTIONARY_KEY,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    encryptionScope,
  )
  if (!dictionary) return null

  const entries = await findWithDecryption(
    ctx.em,
    DictionaryEntryClass,
    {
      dictionary: dictionary.id,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    },
    undefined,
    encryptionScope,
  )
  if (!entries.length) return null

  const normalizedTarget = normalizeDictionaryToken(statusLabel)
  const loweredTarget = statusLabel.trim().toLowerCase()

  const match = entries.find((entry) => {
    const label = entry.label.trim().toLowerCase()
    const value = entry.value.trim().toLowerCase()
    return (
      entry.normalizedValue === normalizedTarget ||
      label === loweredTarget ||
      value === loweredTarget
    )
  })

  return match?.id ?? null
}

// ---------------------------------------------------------------------------
// Customer / contact resolution
// ---------------------------------------------------------------------------

export async function resolveCustomerEntityIdByEmail(
  ctx: ExecutionHelperContext,
  email: string,
): Promise<string | null> {
  const normalized = email.trim().toLowerCase()
  if (!normalized) return null

  const CustomerEntityClass = resolveEntityClass(ctx, 'CustomerEntity')
  if (!CustomerEntityClass) return null

  const { matchContacts } = await import('./contactMatcher')
  const [result] = await matchContacts(
    ctx.em, [{ name: '', email: normalized, role: 'buyer' }],
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    { customerEntityClass: CustomerEntityClass },
  )
  if (result?.ambiguous) throw new ExecutionError('Multiple contacts use this email. Confirm the contact first.', 422)
  return result?.match?.contactId ?? null
}

export async function resolveContactIdByNameAndType(
  ctx: ExecutionHelperContext,
  contactName: string,
  contactType: string,
): Promise<string | null> {
  const CustomerEntityClass = resolveEntityClass(ctx, 'CustomerEntity')
  if (!CustomerEntityClass) return null

  const normalized = contactName.trim()
  if (!normalized) return null

  const entity = await findOneWithDecryption(
    ctx.em,
    CustomerEntityClass,
    {
      displayName: normalized,
      kind: contactType,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )

  return entity?.id ?? null
}

// ---------------------------------------------------------------------------
// Order line items
// ---------------------------------------------------------------------------

export interface OrderLineItem {
  id: string
  name?: string | null
}

export async function loadOrderLineItems(
  ctx: ExecutionHelperContext,
  orderId: string,
): Promise<OrderLineItem[]> {
  const Line = resolveEntityClass(ctx, 'SalesOrderLine')
  if (!Line) throw new ExecutionError('Sales order lines are unavailable', 503)
  const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
  return findWithDecryption(ctx.em, Line, { ...scope, order: orderId }, undefined, scope)
}

export function matchLineItemByName(
  orderLines: OrderLineItem[],
  lineItemName: string,
): string | null {
  const target = lineItemName.trim().toLowerCase()
  if (!target) return null

  const matches = orderLines.filter((line) => line.name?.trim().toLowerCase() === target)
  return matches.length === 1 ? matches[0].id : null
}

// ---------------------------------------------------------------------------
// Data normalization utilities
// ---------------------------------------------------------------------------

export function normalizeAddressSnapshot(
  address: Record<string, unknown>,
): Record<string, unknown> {
  return {
    addressLine1: address.line1 ?? address.addressLine1 ?? '',
    addressLine2: address.line2 ?? address.addressLine2 ?? null,
    companyName: address.company ?? address.companyName ?? null,
    name: address.contactName ?? address.name ?? null,
    city: address.city ?? null,
    region: address.state ?? address.region ?? null,
    postalCode: address.postalCode ?? null,
    country: address.country ?? null,
  }
}

export function parseDateToken(value?: string | null): Date | undefined {
  if (!value) return undefined
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return undefined
  return parsed
}

export function parseNumberToken(value: string, fieldName: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    throw new ExecutionError(`Invalid numeric value for ${fieldName}`, 400)
  }
  return parsed
}

export function normalizeDictionaryToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

// ---------------------------------------------------------------------------
// Proposal dependencies
// ---------------------------------------------------------------------------

// The action's approved result is authoritative even when the company is
// outside the recent CRM sample or shares a display name with another record.
export async function resolveProposalCompanyId(
  ctx: ExecutionHelperContext, proposalId: string, companyName: string,
): Promise<string | null> {
  const { InboxProposalAction } = await import('../data/entities')
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  const contacts = await findWithDecryption(ctx.em, InboxProposalAction, {
    ...scope, proposalId, actionType: 'create_contact', deletedAt: null,
  }, { refresh: true }, scope)
  const name = companyName.trim().toLowerCase()
  const companies = contacts.filter(({ payload }) =>
    typeof payload.type === 'string' && payload.type.toLowerCase() === 'company'
    && typeof payload.name === 'string' && payload.name.trim().toLowerCase() === name
    && (payload.email || payload.phone),
  )
  if (!companies.length) return null
  const [company] = companies
  if (companies.length !== 1 || company.status !== 'executed'
    || company.createdEntityType !== 'customer_company' || !company.createdEntityId) {
    throw new ExecutionError('Confirm the company action before creating this person.', 409)
  }
  return company.createdEntityId
}

export async function resolveProductDiscrepanciesInProposal(
  em: EntityManager,
  proposalId: string,
  productTitle: string,
  productId: string,
  scope: { tenantId: string; organizationId: string },
  container: AwilixContainer,
  sku?: string,
): Promise<void> {
  const { InboxDiscrepancy, InboxProposalAction } = await import('../data/entities')
  const { normalized, findCatalogCandidates } = await import('./productMatching')
  const discrepancies = await findWithDecryption(
    em, InboxDiscrepancy,
    { ...scope, proposalId, type: 'product_not_found', resolved: false, deletedAt: null },
    undefined, scope,
  )
  const affected = discrepancies.filter((item) => item.actionId && (item.expectedValue
    ? normalized(item.expectedValue) === normalized(sku)
    : normalized(item.foundValue) === normalized(productTitle)))
  if (!affected.length) return

  const orders = await findWithDecryption(
    em, InboxProposalAction, {
      ...scope, proposalId, deletedAt: null, id: { $in: affected.map((item) => item.actionId!) },
      actionType: { $in: ['create_order', 'create_quote'] }, status: { $in: ['pending', 'failed'] },
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
  )
  // The reviewed Catalog form may have corrected the SKU or title. Match
  // dependencies by the original proposal, then copy the scoped saved product.
  const candidates = await findCatalogCandidates(em, scope, [{ productId, sku }], container)
  const product = candidates.find((candidate) => candidate.id === productId && !candidate.variantId)
  if (!product) throw new ExecutionError('The saved product is not yet available for linking.', 503)
  const variant = candidates.find((candidate) => candidate.id === productId && candidate.variantId
    && normalized(sku) && normalized(candidate.sku) === normalized(sku))
  const { revalidateDependencies } = await import('./revalidateOrder')
  const updated: typeof orders = []
  for (const order of orders) {
    if (!Array.isArray(order.payload.lineItems)) continue
    const issues = affected.filter((item) => item.actionId === order.id)
    let changed = false
    const lineItems = order.payload.lineItems.map((item: Record<string, unknown>) => {
      if (item.productId || item.kind === 'service') return item
      const matching = issues.filter((issue) => normalized(issue.foundValue) === normalized(item.productName)
        && (!item.sku || normalized(item.sku) === normalized(issue.expectedValue)))
      if (!matching.length) return item
      for (const issue of matching) issue.resolved = true
      changed = true
      return { ...item, productId, productName: product.name, sku: variant?.sku ?? product.sku, variantId: variant?.variantId }
    })
    if (!changed) continue
    order.payload = { ...order.payload, lineItems }
    updated.push(order)
  }
  await revalidateDependencies(em, updated, scope, container)
}
