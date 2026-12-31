import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, conflict, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { decimalToString, parseDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import type { AssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerGroupTerms, type CustomerGroupApprovalPolicy } from '../data/entities'
import { customerGroupTermsCreateSchema, customerGroupTermsUpdateSchema, type CustomerGroupTermsCreateInput, type CustomerGroupTermsUpdateInput } from '../data/validators'
import { announceCustomerGroupTermsUpdated } from '../lib/groupEvents'
import {
  assertAllOrganizationsAccess,
  assertGroupMembershipsInScope,
  isDefaultGroupOrAncestor,
  resolvePermittedOrganizationIdsForFeature,
} from '../lib/customerScope'
import { lockCustomerGroup } from '../lib/groupLock'
import { isPriceKindInTenant } from '../lib/priceKindScope'
import { afterCustomerGroupCommit, assertCustomerGroupReplayFeature, assertReplayVersion, indexCustomerGroupChange, writeManager } from './writeSupport'

const logger = createLogger('customer_groups')

export const TERMS_RESOURCE_KIND = 'customer_groups:customer_group_terms'
export const TERMS_UPSERT_COMMAND_ID = 'customer_groups.terms.upsert'
const writeSchema = z.object({ groupId: z.string().uuid(), observedTermsId: z.string().uuid().nullable(), payload: z.record(z.string(), z.unknown()) })
export type TermsWriteInput = z.infer<typeof writeSchema>

function toNumericString(value: number | string | null | undefined): string | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : null
}

const TERMS_MONEY_FIELDS = ['defaultCreditLimit', 'approvalRequiredAbove', 'minOrderValue'] as const

function exactTermsAmount(input: object, field: (typeof TERMS_MONEY_FIELDS)[number]): number | string | null | undefined {
  const values = input as Record<string, number | string | null | undefined>
  return values[`${field}Exact`] ?? values[field]
}

type CustomerGroupTermsEntityData = {
  organizationId: string | null
  tenantId: string
  groupId: string
  priceKindId: string | null
  paymentTermsDays: number | null
  allowPurchaseOnAccount: boolean | null
  defaultCreditLimit: string | null
  creditCurrencyCode: string | null
  approvalRequiredAbove: string | null
  minOrderValue: string | null
  termsCurrencyCode: string | null
  approvalPolicy: CustomerGroupApprovalPolicy | null
  allowQuoteRequests: boolean | null
  requiresPoNumber: boolean | null
  assortmentScope: AssortmentScope | null
  metadata: Record<string, unknown> | null
}

function toEntityData(input: CustomerGroupTermsCreateInput): CustomerGroupTermsEntityData {
  return {
    organizationId: input.organizationId ?? null,
    tenantId: input.tenantId,
    groupId: input.groupId,
    priceKindId: input.priceKindId ?? null,
    paymentTermsDays: input.paymentTermsDays ?? null,
    allowPurchaseOnAccount: input.allowPurchaseOnAccount ?? null,
    defaultCreditLimit: toNumericString(exactTermsAmount(input, 'defaultCreditLimit')),
    creditCurrencyCode: input.creditCurrencyCode ?? null,
    approvalRequiredAbove: toNumericString(exactTermsAmount(input, 'approvalRequiredAbove')),
    minOrderValue: toNumericString(exactTermsAmount(input, 'minOrderValue')),
    termsCurrencyCode: input.termsCurrencyCode ?? null,
    approvalPolicy: input.approvalPolicy ?? null,
    allowQuoteRequests: input.allowQuoteRequests ?? null,
    requiresPoNumber: input.requiresPoNumber ?? null,
    assortmentScope: input.assortmentScope ?? null,
    metadata: input.metadata ?? null,
  }
}

function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function applyTermsUpdate(entity: CustomerGroupTerms, input: CustomerGroupTermsUpdateInput): void {
  if (hasOwn(input, 'priceKindId')) entity.priceKindId = input.priceKindId ?? null
  if (hasOwn(input, 'paymentTermsDays')) entity.paymentTermsDays = input.paymentTermsDays ?? null
  if (hasOwn(input, 'allowPurchaseOnAccount')) entity.allowPurchaseOnAccount = input.allowPurchaseOnAccount ?? null
  if (hasOwn(input, 'defaultCreditLimit')) entity.defaultCreditLimit = toNumericString(exactTermsAmount(input, 'defaultCreditLimit'))
  if (hasOwn(input, 'creditCurrencyCode')) entity.creditCurrencyCode = input.creditCurrencyCode ?? null
  if (hasOwn(input, 'approvalRequiredAbove')) entity.approvalRequiredAbove = toNumericString(exactTermsAmount(input, 'approvalRequiredAbove'))
  if (hasOwn(input, 'minOrderValue')) entity.minOrderValue = toNumericString(exactTermsAmount(input, 'minOrderValue'))
  if (hasOwn(input, 'termsCurrencyCode')) entity.termsCurrencyCode = input.termsCurrencyCode ?? null
  if (hasOwn(input, 'approvalPolicy')) entity.approvalPolicy = input.approvalPolicy ?? null
  if (hasOwn(input, 'allowQuoteRequests')) entity.allowQuoteRequests = input.allowQuoteRequests ?? null
  if (hasOwn(input, 'requiresPoNumber')) entity.requiresPoNumber = input.requiresPoNumber ?? null
  if (hasOwn(input, 'assortmentScope')) entity.assortmentScope = input.assortmentScope ?? null
  if (hasOwn(input, 'metadata')) entity.metadata = input.metadata ?? null
}

function snapshotTerms(terms: CustomerGroupTerms) {
  const fields: CustomerGroupTermsEntityData = {
    organizationId: terms.organizationId ?? null,
    tenantId: terms.tenantId,
    groupId: terms.groupId,
    priceKindId: terms.priceKindId ?? null,
    paymentTermsDays: terms.paymentTermsDays ?? null,
    allowPurchaseOnAccount: terms.allowPurchaseOnAccount ?? null,
    defaultCreditLimit: terms.defaultCreditLimit ?? null,
    creditCurrencyCode: terms.creditCurrencyCode ?? null,
    approvalRequiredAbove: terms.approvalRequiredAbove ?? null,
    minOrderValue: terms.minOrderValue ?? null,
    termsCurrencyCode: terms.termsCurrencyCode ?? null,
    approvalPolicy: terms.approvalPolicy ?? null,
    allowQuoteRequests: terms.allowQuoteRequests ?? null,
    requiresPoNumber: terms.requiresPoNumber ?? null,
    assortmentScope: terms.assortmentScope ?? null,
    metadata: terms.metadata ?? null,
  }
  return { id: terms.id, version: terms.updatedAt.toISOString(), fields }
}

type TermsSnapshot = ReturnType<typeof snapshotTerms>
type TermsUndo = { before: TermsSnapshot | null; after: TermsSnapshot }
export type TermsWriteResult = { terms: CustomerGroupTerms; undo: TermsUndo }

async function lockTermsGroup(em: EntityManager, tenantId: string, groupId: string) {
  const group = await lockCustomerGroup(em, tenantId, groupId)
  if (group && !group.deleted_at) return
  const { translate } = await resolveTranslations()
  throw notFound(translate('customer_groups.errors.group_not_found', 'Customer group not found'))
}

async function publishTerms(ctx: CommandRuntimeContext, terms: CustomerGroupTerms, action: 'created' | 'updated' | 'deleted') {
  await afterCustomerGroupCommit(ctx, async () => {
    await indexCustomerGroupChange(ctx, terms, action, TERMS_RESOURCE_KIND)
    try {
      await announceCustomerGroupTermsUpdated(ctx.container, terms)
    } catch (error) {
      logger.error('customer_groups.terms announce failed', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'customer_groups', code: 'customer_groups.terms_announce_failed' })
    }
  })
}

export const upsertCustomerGroupTerms: CommandHandler<TermsWriteInput, TermsWriteResult> = {
  id: TERMS_UPSERT_COMMAND_ID,
  replayAuthorization: { features: ['customer_groups.terms.manage'] },
  atomicWrite: true,
  atomicReplay: true,
  authorizeReplay: ({ ctx, logEntry }) => assertCustomerGroupReplayFeature(ctx, 'customer_groups.terms.manage', {
    tenantId: logEntry.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: logEntry.organizationId ?? null,
    tenantWide: !logEntry.organizationId,
  }),
  async execute(raw, ctx) {
    const input = writeSchema.parse(raw)
    const tenantId = ctx.auth?.tenantId
    const { translate } = await resolveTranslations()
    if (!tenantId) throw new CrudHttpError(400, { error: translate('customer_groups.errors.tenant_required', 'Tenant context is required') })
    const em = writeManager(ctx)
    await ctx.beforeTransactionalWrite?.(em, input)
    await lockTermsGroup(em, tenantId, input.groupId)
    const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.terms.manage')
    if (organizationIds !== null) {
      await assertGroupMembershipsInScope(em, tenantId, input.groupId, organizationIds, translate, 'terms')
      if (await isDefaultGroupOrAncestor(em, tenantId, input.groupId)) {
        assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
      }
    }
    const existing = await em.findOne(CustomerGroupTerms, { groupId: input.groupId, tenantId, deletedAt: null })
    if ((existing?.id ?? null) !== input.observedTermsId) throw conflict(translate(
      'customer_groups.errors.terms_conflict',
      'These commercial terms were changed at the same time by someone else. Reload and try again.',
    ))
    const before = existing ? snapshotTerms(existing) : null
    const scoped = { ...input.payload, groupId: input.groupId, tenantId, organizationId: ctx.selectedOrganizationId }
    const assertPriceKindAllowed = async (id: string | null | undefined) => {
      if (!id || id === existing?.priceKindId || await isPriceKindInTenant(em, id, tenantId)) return
      throw badRequest(translate('customer_groups.errors.priceKindNotFound', 'The selected price kind does not exist.'))
    }
    let terms: CustomerGroupTerms
    if (existing) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, { resourceKind: TERMS_RESOURCE_KIND, resourceId: existing.id, current: existing.updatedAt, request: ctx.request })
      const parsed = withExactAmounts(customerGroupTermsUpdateSchema.parse({ ...scoped, id: existing.id }), input.payload, TERMS_MONEY_FIELDS)
      await assertPriceKindAllowed(parsed.priceKindId)
      applyTermsUpdate(existing, parsed)
      terms = existing
    } else {
      const parsed = withExactAmounts(customerGroupTermsCreateSchema.parse(scoped), input.payload, TERMS_MONEY_FIELDS)
      await assertPriceKindAllowed(parsed.priceKindId)
      terms = em.create(CustomerGroupTerms, toEntityData(parsed))
      em.persist(terms)
    }
    await em.flush()
    await publishTerms(ctx, terms, existing ? 'updated' : 'created')
    return { terms, undo: { before, after: snapshotTerms(terms) } }
  },
  async buildLog({ result, ctx }) {
    const { translate } = await resolveTranslations()
    return {
      resourceKind: TERMS_RESOURCE_KIND,
      resourceId: result.terms.id,
      tenantId: result.terms.tenantId,
      organizationId: ctx.selectedOrganizationId,
      actionLabel: translate('customer_groups.audit.terms.upsert', 'Save customer group terms'),
      payload: { undo: result.undo },
      redoInput: {
        groupId: result.terms.groupId,
        observedTermsId: result.undo.before?.id ?? null,
        payload: result.undo.after.fields,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const undo = extractUndoPayload<TermsUndo>(logEntry)
    if (!undo?.after) throw new Error('[internal] Missing customer group terms undo snapshot')
    const { id, version, fields: { tenantId, groupId } } = undo.after
    ensureTenantScope(ctx, tenantId)
    const em = writeManager(ctx)
    await lockTermsGroup(em, tenantId, groupId)
    const { translate } = await resolveTranslations()
    const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.terms.manage')
    if (organizationIds !== null) {
      await assertGroupMembershipsInScope(em, tenantId, groupId, organizationIds, translate, 'terms')
      if (await isDefaultGroupOrAncestor(em, tenantId, groupId)) {
        assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
      }
    }
    const terms = await em.findOne(CustomerGroupTerms, { id, groupId, tenantId, deletedAt: null })
    if (!terms) {
      throw conflict(translate('customer_groups.errors.terms_conflict', 'These commercial terms were changed at the same time by someone else. Reload and try again.'))
    }
    assertReplayVersion(terms.updatedAt, version)
    if (undo.before) {
      const { tenantId: previousTenant, groupId: previousGroup, organizationId, ...fields } = undo.before.fields
      if (previousTenant !== tenantId || previousGroup !== groupId || organizationId !== (terms.organizationId ?? null)) {
        throw new Error('[internal] Unexpected customer group terms undo scope')
      }
      em.assign(terms, fields)
    } else {
      terms.deletedAt = new Date()
    }
    await em.flush()
    await publishTerms(ctx, terms, undo.before ? 'updated' : 'deleted')
  },
}

registerCommand(upsertCustomerGroupTerms)
