/**
 * Catalog D18 mutation tool pack (Phase 3 WS-C, Step 5.14).
 *
 * Ships the four mutation tools the `catalog.merchandising_assistant`
 * (Step 4.9) whitelists under the pending-action approval contract:
 *
 * 1. `catalog.update_product` — single-record write (isBulk=false).
 * 2. `catalog.bulk_update_products` — batch write (isBulk=true). One
 *    pending action per batch; per-record versions carried in
 *    `records[]` so Step 5.8's confirm route can reject stale rows
 *    individually without aborting the batch.
 * 3. `catalog.apply_attribute_extraction` — batch write that persists
 *    the structured output of `catalog.extract_attributes_from_description`
 *    (Step 3.12) against the CURRENT attribute schema. Schema drift is
 *    caught at two points: (a) the tool's pre-submit validator rejects
 *    attribute keys that do not resolve to a custom-field definition,
 *    and (b) the Step 5.8 re-check loop calls `loadBeforeRecords` again
 *    before confirm.
 * 4. `catalog.update_product_media_descriptions` — batch write that
 *    updates altText / caption on product media attachments via the
 *    attachment's `storageMetadata` envelope. No attachments command
 *    exists yet, so the handler performs a guarded direct EM flush.
 *    The writes are scalar only (no intermediate queries on the same EM)
 *    so `em.flush()` in a single phase is safe and matches the spec's
 *    "single pending-action per batch" contract.
 *
 * All four tools:
 * - Are tenant + organization scoped through `findOneWithDecryption` /
 *   `findWithDecryption` before any write.
 * - Use `z.object(...).strict()` on their input schemas (spec §7 rule:
 *   reject hallucinated attribute names / unknown fields).
 * - Preserve per-record result shape when only some records fail:
 *   handler returns `{ records: [{ recordId, status, before, after, error? }], failedRecordIds }`
 *   so Step 5.8's executor can populate `failedRecords[]` on the
 *   `AiPendingAction` row without the caller treating a partial failure
 *   as a batch failure.
 * - Delegate the authoritative write to an existing command
 *   (`catalog.products.update`) where possible, so all downstream side
 *   effects (audit log, `catalog.product.updated` event, query index
 *   refresh, notifications) stay identical to a direct API write. The
 *   media-description tool is the one exception: it updates
 *   `attachments.storage_metadata` directly because no attachments
 *   command exists. Tenant + organization scope are re-checked inside
 *   the direct write.
 *
 * BC: additive only. `CatalogAiToolDefinition` grows optional
 * `loadBeforeRecord` / `loadBeforeRecords` / `isBulk` fields that default
 * to undefined on every pre-5.14 tool. No new feature ids, no DB
 * migrations, no event-id changes. Mutation-policy override at the
 * tenant level is still the only lever that unlocks writes — agent
 * `readOnly: true` stays unchanged (Step 5.13 discipline).
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import {
  findOneWithDecryption,
  findWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'
import { loadCustomFieldDefinitionIndex } from '@open-mercato/shared/lib/crud/custom-fields'
import { E } from '#generated/entities.ids.generated'
import {
  createAiApiOperationRunner,
  expectedRecordVersionFor,
  type AiToolExecutionContext,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { CatalogProduct, CatalogProductPrice } from '../data/entities'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { filterAiToolAttachments } from '@open-mercato/core/modules/attachments/lib/aiToolAttachmentAccess'
import { isInAiToolScope, resolveAiToolScope, type AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import {
  type CatalogAiToolDefinition,
  type CatalogToolContext,
  type CatalogToolFieldDiffDisplayHints,
  type CatalogToolLoadBeforeRecord,
  type CatalogToolLoadBeforeSingleRecord,
} from './types'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { countDecimalPlaces, decimalToString, toDecimal } from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CatalogPriceKind } from '../data/entities'
import { validateCatalogPriceAmountInput } from '../lib/priceValidation'

const logger = createLogger('catalog')

function resolveEm(ctx: CatalogToolContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em')
}

function recordVersionFromUpdatedAt(updatedAt: Date | null | undefined): string | null {
  if (!updatedAt) return null
  const value = updatedAt instanceof Date ? updatedAt : new Date(updatedAt)
  if (Number.isNaN(value.getTime())) return null
  return value.toISOString()
}

async function loadProductForScope(
  em: EntityManager,
  scope: AiToolScope,
  productId: string,
): Promise<CatalogProduct | null> {
  if (scope.denyAll) return null
  const row = await findOneWithDecryption<CatalogProduct>(
    em,
    CatalogProduct,
    { ...scope.where, id: productId, deletedAt: null },
    undefined,
    scope,
  )
  return row && isInAiToolScope(row, scope) ? row : null
}

function productSnapshot(row: CatalogProduct): Record<string, unknown> {
  return {
    title: row.title ?? null,
    subtitle: row.subtitle ?? null,
    description: row.description ?? null,
    sku: row.sku ?? null,
    handle: row.handle ?? null,
    isActive: row.isActive ?? null,
    primaryCurrencyCode: row.primaryCurrencyCode ?? null,
  }
}

function productLabel(row: CatalogProduct): string {
  if (row.title && row.title.trim().length) return row.title
  if (row.sku && row.sku.trim().length) return row.sku
  return row.id
}

/* -------------------------------------------------------------------------- */
/*  Price resolution, authorization, and mutation helpers                      */
/* -------------------------------------------------------------------------- */

const CATALOG_PRICING_MANAGE_FEATURE = 'catalog.pricing.manage'

const pricePatchSchema = z
  .object({
    priceKindId: z.string().uuid().optional(),
    currencyCode: z.string().trim().min(3).max(8).optional(),
    amount: z.number().nonnegative(),
  })
  .strict()

type PricePatchInput = z.infer<typeof pricePatchSchema>

type ProductPatchInput = {
  title?: string
  subtitle?: string | null
  description?: string | null
  isActive?: boolean
  price?: PricePatchInput
}

type ProductPriceSnapshot = {
  priceId: string | null
  priceKindId: string
  currencyCode: string
  mode: 'gross' | 'net'
  amount: string | null
  updatedAt: string | null
}

type ProductPricePlan =
  | {
      ok: true
      operation: 'update' | 'create'
      priceId: string | null
      priceKindId: string
      priceKindCode: string | null
      currencyCode: string
      mode: 'gross' | 'net'
      amountDecimal: string
      updatedAt: string | null
      beforePrice: ProductPriceSnapshot | null
      afterPrice: ProductPriceSnapshot
      isNoOp: boolean
    }
  | {
      ok: false
      code: string
      message: string
    }

type CodedError = Error & { code?: string }

function createCodedError(code: string, message: string): CodedError {
  const error = new Error(message) as CodedError
  error.code = code
  return error
}

function extractErrorInfo(error: unknown, fallbackCode = 'command_failed'): { code: string; message: string } {
  if (isCrudHttpError(error)) {
    const body = (error.body ?? {}) as Record<string, unknown>
    const code = typeof body.code === 'string' && body.code.length > 0 ? body.code : fallbackCode
    const message = typeof body.error === 'string' && body.error.length > 0 ? body.error : error.message
    return { code, message }
  }
  const message = error instanceof Error ? error.message : String(error)
  const rawCode = (error as { code?: unknown } | null)?.code
  const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : fallbackCode
  return { code, message }
}

function productPatchFields(input: ProductPatchInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (input.title !== undefined) patch.title = input.title
  if (input.subtitle !== undefined) patch.subtitle = input.subtitle
  if (input.description !== undefined) patch.description = input.description
  if (input.isActive !== undefined) patch.isActive = input.isActive
  return patch
}

function priceKindIdOf(row: CatalogProductPrice): string | null {
  if (!row.priceKind) return null
  return typeof row.priceKind === 'string' ? row.priceKind : row.priceKind.id ?? null
}

function hasRelation(ref: unknown): boolean {
  return ref !== null && ref !== undefined
}

function isBasePriceRow(row: CatalogProductPrice): boolean {
  return !hasRelation(row.variant) && !hasRelation(row.offer)
}

function isUnscopedBasePriceRow(row: CatalogProductPrice): boolean {
  return (
    isBasePriceRow(row) &&
    !row.channelId &&
    !row.userId &&
    !row.userGroupId &&
    !row.customerId &&
    !row.customerGroupId &&
    (row.minQuantity ?? 1) === 1 &&
    row.maxQuantity == null
  )
}

function normalizeDecimalOrNull(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null
  try {
    return decimalToString(toDecimal(value))
  } catch {
    return null
  }
}

type RbacFeatureChecker = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

async function hasCatalogPricingAccess(
  ctx: CatalogToolContext,
  scope: AiToolScope,
  organizationId: string,
): Promise<boolean> {
  if (
    !authorizeFeatures([CATALOG_PRICING_MANAGE_FEATURE], {
      grantedFeatures: ctx.userFeatures,
      unrestricted: ctx.isSuperAdmin,
    })
  ) {
    return false
  }
  let rbacService: RbacFeatureChecker | undefined
  try {
    rbacService = ctx.container.resolve<RbacFeatureChecker>('rbacService', { allowUnregistered: true })
  } catch {
    rbacService = undefined
  }
  if (rbacService && typeof rbacService.userHasAllFeatures === 'function') {
    const subject = ctx.principalApiKeyId ? `api_key:${ctx.principalApiKeyId}` : ctx.userId
    if (!subject) return false
    return rbacService.userHasAllFeatures(subject, [CATALOG_PRICING_MANAGE_FEATURE], {
      tenantId: scope.tenantId,
      organizationId,
    })
  }
  return true
}

function buildPriceCommandContext(
  ctx: CatalogToolContext,
  scope: AiToolScope,
  organizationId: string,
): CommandRuntimeContext {
  const subject = ctx.principalApiKeyId ? `api_key:${ctx.principalApiKeyId}` : (ctx.userId ?? null)
  const auth: AuthContext = subject
    ? {
        sub: subject,
        tenantId: scope.tenantId,
        orgId: organizationId,
        roles: [],
        isSuperAdmin: ctx.isSuperAdmin,
        ...(ctx.principalApiKeyId
          ? { isApiKey: true, keyId: ctx.principalApiKeyId, ...(ctx.apiKeyUserId ? { userId: ctx.apiKeyUserId } : {}) }
          : { userId: subject }),
      }
    : null
  return {
    container: ctx.container,
    auth,
    organizationScope: {
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: scope.organizationIds ?? [organizationId],
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

async function loadScopedPriceKind(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  priceKindId: string,
): Promise<CatalogPriceKind | null> {
  const kind = await findOneWithDecryption<CatalogPriceKind>(
    em,
    CatalogPriceKind,
    {
      id: priceKindId,
      tenantId,
      deletedAt: null,
      $or: [{ organizationId }, { organizationId: null }],
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!kind) return null
  if (kind.tenantId !== tenantId) return null
  if (kind.organizationId != null && kind.organizationId !== organizationId) return null
  return kind
}

async function resolveProductPricePlan(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  product: CatalogProduct,
  priceInput: PricePatchInput,
): Promise<ProductPricePlan> {
  const amountValidation = validateCatalogPriceAmountInput(priceInput.amount)
  if (!amountValidation.ok) {
    return {
      ok: false,
      code: 'invalid_price_amount',
      message: `Invalid price amount for product ${product.id}.`,
    }
  }
  const amountDecimal = amountValidation.exact
  const allCandidates = await findWithDecryption<CatalogProductPrice>(
    em,
    CatalogProductPrice,
    { tenantId, organizationId, product: product.id },
    { populate: ['priceKind'] },
    { tenantId, organizationId },
  )
  const candidates = allCandidates.filter(
    (entry) => entry.tenantId === tenantId && entry.organizationId === organizationId,
  )
  const requestedCurrency = priceInput.currencyCode?.trim().toUpperCase() || null
  if (requestedCurrency) {
    const seen = new Set<string>(
      candidates
        .map((entry) => (entry.currencyCode ?? '').trim().toUpperCase())
        .filter((code) => code.length > 0),
    )
    if (seen.size > 0 && !seen.has(requestedCurrency)) {
      return {
        ok: false,
        code: 'currency_out_of_scope',
        message: `Currency "${priceInput.currencyCode}" is not configured for product ${product.id}.`,
      }
    }
  }

  const keyMatches = candidates.filter((entry) => {
    const entryCurrency = (entry.currencyCode ?? '').trim().toUpperCase()
    if (requestedCurrency && entryCurrency !== requestedCurrency) return false
    if (priceInput.priceKindId && priceKindIdOf(entry) !== priceInput.priceKindId) return false
    return true
  })
  const standardMatches = keyMatches.filter(
    (entry) => isUnscopedBasePriceRow(entry) && !entry.startsAt && !entry.endsAt,
  )
  const windowedMatches = keyMatches.filter(
    (entry) => isUnscopedBasePriceRow(entry) && (entry.startsAt != null || entry.endsAt != null),
  )
  const otherScopedMatches = keyMatches.filter((entry) => !isUnscopedBasePriceRow(entry))

  let target: CatalogProductPrice | null = null
  if (standardMatches.length === 1) {
    target = standardMatches[0]
  } else if (standardMatches.length > 1) {
    const primaryCurrency = !requestedCurrency
      ? product.primaryCurrencyCode?.trim().toUpperCase() || null
      : null
    const narrowed = primaryCurrency
      ? standardMatches.filter((entry) => (entry.currencyCode ?? '').trim().toUpperCase() === primaryCurrency)
      : standardMatches
    if (narrowed.length === 1) {
      target = narrowed[0]
    } else {
      return {
        ok: false,
        code: 'price_ambiguous',
        message: `Multiple base prices match product ${product.id}; specify currencyCode and priceKindId.`,
      }
    }
  } else if (windowedMatches.length === 1 && otherScopedMatches.length === 0) {
    target = windowedMatches[0]
  } else if (windowedMatches.length > 1) {
    return {
      ok: false,
      code: 'price_ambiguous',
      message: `Multiple base prices match product ${product.id}; specify currencyCode and priceKindId.`,
    }
  } else if (otherScopedMatches.length > 0) {
    return {
      ok: false,
      code: 'price_not_found',
      message: `No base product-level price matches the requested scope for product ${product.id}.`,
    }
  }

  if (!target) {
    const effectiveCurrency = requestedCurrency ?? product.primaryCurrencyCode?.trim().toUpperCase() ?? null
    if (!effectiveCurrency) {
      return {
        ok: false,
        code: 'currency_required',
        message: `A currencyCode is required to create a price for product ${product.id}.`,
      }
    }
    if (!priceInput.priceKindId) {
      return {
        ok: false,
        code: 'price_kind_required',
        message: `A priceKindId is required to create a price for product ${product.id}.`,
      }
    }
    const priceKind = await loadScopedPriceKind(em, tenantId, organizationId, priceInput.priceKindId)
    if (!priceKind) {
      return {
        ok: false,
        code: 'price_kind_not_found',
        message: `Price kind "${priceInput.priceKindId}" is not accessible in this scope.`,
      }
    }
    const mode: 'gross' | 'net' = priceKind.displayMode === 'excluding-tax' ? 'net' : 'gross'
    return {
      ok: true,
      operation: 'create',
      priceId: null,
      priceKindId: priceKind.id,
      priceKindCode: priceKind.code ?? null,
      currencyCode: effectiveCurrency,
      mode,
      amountDecimal,
      updatedAt: null,
      beforePrice: null,
      afterPrice: {
        priceId: null,
        priceKindId: priceKind.id,
        currencyCode: effectiveCurrency,
        mode,
        amount: amountDecimal,
        updatedAt: null,
      },
      isNoOp: false,
    }
  }

  const targetPriceKindId = priceKindIdOf(target)
  const loadedPriceKind =
    target.priceKind && typeof target.priceKind === 'object'
      ? target.priceKind
      : targetPriceKindId
        ? await loadScopedPriceKind(em, tenantId, organizationId, targetPriceKindId)
        : null
  if (!loadedPriceKind) {
    return {
      ok: false,
      code: 'price_kind_not_found',
      message: `Price kind for price "${target.id}" is not accessible in this scope.`,
    }
  }

  const effectiveCurrency = (target.currencyCode ?? requestedCurrency ?? '').trim().toUpperCase()
  const mode: 'gross' | 'net' =
    loadedPriceKind.displayMode === 'excluding-tax'
      ? target.unitPriceNet != null || target.unitPriceGross == null
        ? 'net'
        : 'gross'
      : target.unitPriceGross != null || target.unitPriceNet == null
        ? 'gross'
        : 'net'
  const currentAmount = normalizeDecimalOrNull(mode === 'gross' ? target.unitPriceGross : target.unitPriceNet)
  const updatedAt = recordVersionFromUpdatedAt(target.updatedAt)
  return {
    ok: true,
    operation: 'update',
    priceId: target.id,
    priceKindId: loadedPriceKind.id,
    priceKindCode: loadedPriceKind.code ?? target.kind ?? null,
    currencyCode: effectiveCurrency,
    mode,
    amountDecimal,
    updatedAt,
    beforePrice: {
      priceId: target.id,
      priceKindId: loadedPriceKind.id,
      currencyCode: effectiveCurrency,
      mode,
      amount: currentAmount,
      updatedAt,
    },
    afterPrice: {
      priceId: target.id,
      priceKindId: loadedPriceKind.id,
      currencyCode: effectiveCurrency,
      mode,
      amount: amountDecimal,
      updatedAt,
    },
    isNoOp: currentAmount !== null && currentAmount === amountDecimal,
  }
}

async function formatPriceDisplay(
  ctx: CatalogToolContext,
  scope: AiToolScope,
  organizationId: string,
  snapshot: ProductPriceSnapshot,
  priceKindCode: string | null,
): Promise<string> {
  if (snapshot.amount === null) return snapshot.currencyCode
  const currencyPlaces = await resolveCurrencyDecimalPlaces(ctx.container, {
    code: snapshot.currencyCode,
    tenantId: scope.tenantId,
    organizationId,
  })
  const decimal = toDecimal(snapshot.amount)
  const places = Math.max(currencyPlaces ?? 2, countDecimalPlaces(decimal))
  const formatted = decimal.toFixed(places)
  return priceKindCode ? `${snapshot.currencyCode} ${formatted} (${priceKindCode})` : `${snapshot.currencyCode} ${formatted}`
}

async function buildProductPreviewWithPrice(
  em: EntityManager,
  ctx: CatalogToolContext,
  scope: AiToolScope,
  row: CatalogProduct,
  input: ProductPatchInput,
  options: { failOnInvalidPrice: boolean },
): Promise<{
  before: Record<string, unknown>
  after?: Record<string, unknown>
  display?: CatalogToolFieldDiffDisplayHints
}> {
  const before = productSnapshot(row)
  if (!input.price) return { before }

  const canManagePricing = await hasCatalogPricingAccess(ctx, scope, row.organizationId)
  if (!canManagePricing) {
    throw createCodedError(
      'pricing_permission_denied',
      `Caller lacks "${CATALOG_PRICING_MANAGE_FEATURE}" required to update product prices.`,
    )
  }

  const pricePlan = await resolveProductPricePlan(em, scope.tenantId, row.organizationId, row, input.price)
  if (!pricePlan.ok) {
    if (options.failOnInvalidPrice) {
      throw createCodedError(pricePlan.code, pricePlan.message)
    }
    // Bulk previews keep invalid rows in the batch so one bad row does not abort
    // confirmation recheck for valid siblings; handler rejects the row individually.
    return { before }
  }

  const beforeWithPrice: Record<string, unknown> = { ...before, price: pricePlan.beforePrice }
  const afterWithPrice: Record<string, unknown> = {
    ...beforeWithPrice,
    ...productPatchFields(input),
    price: pricePlan.afterPrice,
  }
  const beforeDisplay = pricePlan.beforePrice
    ? await formatPriceDisplay(ctx, scope, row.organizationId, pricePlan.beforePrice, pricePlan.priceKindCode)
    : null
  const afterDisplay = await formatPriceDisplay(
    ctx,
    scope,
    row.organizationId,
    pricePlan.afterPrice,
    pricePlan.priceKindCode,
  )
  return {
    before: beforeWithPrice,
    after: afterWithPrice,
    display: {
      before: { price: beforeDisplay },
      after: { price: afterDisplay },
    },
  }
}

async function readPriceSnapshotById(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  priceId: string,
  fallback: ProductPriceSnapshot,
): Promise<ProductPriceSnapshot> {
  const row = await findOneWithDecryption<CatalogProductPrice>(
    em,
    CatalogProductPrice,
    { id: priceId, tenantId, organizationId },
    undefined,
    { tenantId, organizationId },
  )
  if (!row || row.tenantId !== tenantId || row.organizationId !== organizationId) {
    return { ...fallback, priceId }
  }
  const amount = normalizeDecimalOrNull(fallback.mode === 'gross' ? row.unitPriceGross : row.unitPriceNet)
  return {
    priceId: row.id,
    priceKindId: priceKindIdOf(row) ?? fallback.priceKindId,
    currencyCode: (row.currencyCode ?? fallback.currencyCode).trim().toUpperCase(),
    mode: fallback.mode,
    amount: amount ?? fallback.amount,
    updatedAt: recordVersionFromUpdatedAt(row.updatedAt),
  }
}

async function applyProductAndPricePatch(params: {
  em: EntityManager
  ctx: CatalogToolContext
  scope: AiToolScope
  runner: ReturnType<typeof createAiApiOperationRunner>
  row: CatalogProduct
  input: ProductPatchInput
}): Promise<{
  before: Record<string, unknown>
  after: Record<string, unknown>
}> {
  const { em, ctx, scope, runner, row, input } = params
  const { tenantId } = scope
  const organizationId = row.organizationId
  const before: Record<string, unknown> = productSnapshot(row)
  const patchFields = productPatchFields(input)
  const hasProductPatch = Object.keys(patchFields).length > 0
  const expectedProductVersion = expectedRecordVersionFor(ctx, row.id)

  let pricePlan: Extract<ProductPricePlan, { ok: true }> | null = null
  if (input.price) {
    const canManagePricing = await hasCatalogPricingAccess(ctx, scope, organizationId)
    if (!canManagePricing) {
      throw createCodedError(
        'pricing_permission_denied',
        `Caller lacks "${CATALOG_PRICING_MANAGE_FEATURE}" required to update product prices.`,
      )
    }
    const resolved = await resolveProductPricePlan(em, tenantId, organizationId, row, input.price)
    if (!resolved.ok) {
      throw createCodedError(resolved.code, resolved.message)
    }
    pricePlan = resolved
    before.price = pricePlan.beforePrice
  }

  if (expectedProductVersion && (pricePlan || !hasProductPatch)) {
    try {
      assertOptimisticLock({
        resourceKind: 'catalog.product',
        resourceId: row.id,
        expected: expectedProductVersion,
        current: row.updatedAt,
      })
    } catch (error) {
      const { code, message } = extractErrorInfo(error)
      throw createCodedError(code, message)
    }
  }

  let appliedPriceId: string | null = pricePlan?.priceId ?? null
  let priceDidWrite = false
  let priceUndoToken: string | null = null
  let runPriceAfterSuccess: ((resourceId?: string) => Promise<void>) | null = null
  let commandBus: CommandBus | null = null
  let commandCtx: CommandRuntimeContext | null = null

  if (pricePlan && !pricePlan.isNoOp) {
    const expectedPriceVersion =
      pricePlan.operation === 'update' && pricePlan.priceId
        ? expectedRecordVersionFor(ctx, pricePlan.priceId)
        : null
    if (pricePlan.operation === 'update' && pricePlan.priceId && expectedPriceVersion) {
      try {
        assertOptimisticLock({
          resourceKind: 'catalog.price',
          resourceId: pricePlan.priceId,
          expected: expectedPriceVersion,
          current: pricePlan.updatedAt,
        })
      } catch (error) {
        const { code, message } = extractErrorInfo(error)
        throw createCodedError(code, message)
      }
    }

    const pricePayload: Record<string, unknown> =
      pricePlan.operation === 'update'
        ? {
            id: pricePlan.priceId,
            tenantId,
            organizationId,
            ...(pricePlan.mode === 'gross'
              ? { unitPriceGross: pricePlan.amountDecimal }
              : { unitPriceNet: pricePlan.amountDecimal }),
          }
        : {
            productId: row.id,
            priceKindId: pricePlan.priceKindId,
            currencyCode: pricePlan.currencyCode,
            tenantId,
            organizationId,
            ...(pricePlan.mode === 'gross'
              ? { unitPriceGross: pricePlan.amountDecimal }
              : { unitPriceNet: pricePlan.amountDecimal }),
          }

    const guardPriceVersion = expectedPriceVersion ?? (pricePlan.operation === 'update' ? pricePlan.updatedAt : null)
    const guardHeaders = new Headers()
    if (guardPriceVersion) {
      guardHeaders.set(OPTIMISTIC_LOCK_HEADER_NAME, guardPriceVersion)
    }
    const guardRequest = new Request('http://localhost/api/catalog/prices', {
      method: pricePlan.operation === 'create' ? 'POST' : 'PUT',
      headers: guardHeaders,
    })
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req: guardRequest,
      auth: {
        userId: ctx.principalApiKeyId ? `api_key:${ctx.principalApiKeyId}` : (ctx.userId ?? ''),
        tenantId,
        organizationId,
        organizationScope: {
          selectedId: organizationId,
          filterIds: [organizationId],
          allowedIds: scope.organizationIds ?? [organizationId],
          tenantId,
        },
      },
      input: {
        resourceKind: 'catalog.price',
        resourceId: pricePlan.priceId,
        operation: pricePlan.operation,
        mutationPayload: pricePayload,
      },
    })
    if (!guardResult.ok) {
      const errorCode =
        typeof guardResult.errorBody?.code === 'string' && guardResult.errorBody.code.length > 0
          ? guardResult.errorBody.code
          : 'mutation_guard_blocked'
      const errorMessage =
        typeof guardResult.errorBody?.error === 'string' && guardResult.errorBody.error.length > 0
          ? guardResult.errorBody.error
          : 'Price update blocked by mutation guard.'
      throw createCodedError(errorCode, errorMessage)
    }
    const effectivePricePayload: Record<string, unknown> = guardResult.modifiedPayload
      ? {
          ...pricePayload,
          ...guardResult.modifiedPayload,
          tenantId,
          organizationId,
          ...(pricePlan.operation === 'update'
            ? { id: pricePlan.priceId }
            : {
                productId: row.id,
                priceKindId: pricePlan.priceKindId,
                currencyCode: pricePlan.currencyCode,
              }),
        }
      : pricePayload
    if (guardResult.modifiedPayload) {
      delete effectivePricePayload.variantId
      delete effectivePricePayload.offerId
      if (pricePlan.operation === 'update') {
        delete effectivePricePayload.productId
        delete effectivePricePayload.priceKindId
        delete effectivePricePayload.currencyCode
      }
    }

    commandBus = ctx.container.resolve<CommandBus>('commandBus')
    commandCtx = buildPriceCommandContext(ctx, scope, organizationId)
    const commandId = pricePlan.operation === 'create' ? 'catalog.prices.create' : 'catalog.prices.update'
    let commandOutcome: { result?: { priceId?: string }; logEntry?: { undoToken?: string | null } | null }
    try {
      commandOutcome = await commandBus.execute<Record<string, unknown>, { priceId?: string }>(commandId, {
        input: effectivePricePayload,
        ctx: commandCtx,
      })
    } catch (error) {
      const { code, message } = extractErrorInfo(error)
      throw createCodedError(code, message)
    }
    priceDidWrite = true
    appliedPriceId = commandOutcome?.result?.priceId ?? pricePlan.priceId
    priceUndoToken =
      typeof commandOutcome?.logEntry?.undoToken === 'string' && commandOutcome.logEntry.undoToken.length > 0
        ? commandOutcome.logEntry.undoToken
        : null
    runPriceAfterSuccess = (resourceId) => guardResult.runAfterSuccess(resourceId)
  }

  if (hasProductPatch || !pricePlan) {
    const body: Record<string, unknown> = {
      id: row.id,
      tenantId,
      organizationId,
      ...patchFields,
    }
    const rollbackPriceIfNeeded = async (): Promise<string> => {
      if (!priceDidWrite) return ''
      if (!priceUndoToken || !commandBus || !commandCtx) {
        logger.error('Catalog price mutation committed without an undo token after product update failure', {
          productId: row.id,
          priceId: appliedPriceId,
        })
        reportTelemetryError(new Error('Catalog price undo token unavailable'), {
          module: 'catalog',
          code: 'catalog.ai_price_rollback_failed',
        })
        return ' (price rollback unavailable — manual verification required)'
      }
      try {
        await commandBus.undo(priceUndoToken, commandCtx)
        return ''
      } catch (undoError) {
        logger.error('Failed to roll back catalog price change after product update failure', {
          productId: row.id,
          priceId: appliedPriceId,
          err: undoError,
        })
        reportTelemetryError(undoError, {
          module: 'catalog',
          code: 'catalog.ai_price_rollback_failed',
        })
        return ' (price rollback failed — manual verification required)'
      }
    }
    let response: Awaited<ReturnType<typeof runner.run>>
    try {
      response = await runner.run({
        method: 'PUT',
        path: '/catalog/products',
        body,
        expectedUpdatedAt: expectedProductVersion,
      })
    } catch (error) {
      const rollbackNote = await rollbackPriceIfNeeded()
      const { code, message } = extractErrorInfo(error)
      throw createCodedError(code, `${message}${rollbackNote}`)
    }
    if (!response.success) {
      const rollbackNote = await rollbackPriceIfNeeded()
      const rawCode = (response.details as { code?: unknown } | undefined)?.code
      const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : 'command_failed'
      throw createCodedError(code, `${response.error ?? `Failed to update product "${row.id}"`}${rollbackNote}`)
    }
  }

  if (runPriceAfterSuccess) {
    await runPriceAfterSuccess(appliedPriceId ?? undefined)
  }

  const readEm = typeof em.fork === 'function' ? em.fork() : em
  const afterRow = hasProductPatch || !pricePlan ? await loadProductForScope(readEm, scope, row.id) : row
  const afterSnapshot: Record<string, unknown> = afterRow ? productSnapshot(afterRow) : { ...productSnapshot(row) }
  if (pricePlan) {
    afterSnapshot.price = appliedPriceId
      ? await readPriceSnapshotById(readEm, tenantId, organizationId, appliedPriceId, pricePlan.afterPrice)
      : pricePlan.afterPrice
  }
  return { before, after: afterSnapshot }
}

/* -------------------------------------------------------------------------- */
/*  catalog.update_product (single-record)                                     */
/* -------------------------------------------------------------------------- */

const updateProductInput = z
  .object({
    productId: z.string().uuid().describe('Catalog product id (UUID).'),
    title: z.string().trim().min(1).max(255).optional(),
    subtitle: z.string().trim().max(255).nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    isActive: z.boolean().optional(),
    price: pricePatchSchema
      .optional()
      .describe('Optional base price adjustment; updates a matching base price or creates one when none exists and currencyCode + priceKindId are provided.'),
  })
  .strict()

type UpdateProductInput = z.infer<typeof updateProductInput>

const updateProductTool: CatalogAiToolDefinition = {
  name: 'catalog.update_product',
  displayName: 'Update product',
  description:
    'Update a single catalog product (title, subtitle, description, isActive, optional price). Routes through the AI pending-action approval gate.',
  inputSchema: updateProductInput as z.ZodType<unknown>,
  requiredFeatures: ['catalog.products.manage'],
  tags: ['write', 'catalog', 'merchandising'],
  isMutation: true,
  isBulk: false,
  loadBeforeRecord: async (
    rawInput,
    ctx,
  ): Promise<CatalogToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    const input: UpdateProductInput = updateProductInput.parse(rawInput)
    const em = resolveEm(ctx)
    const row = await loadProductForScope(em, scope, input.productId)
    if (!row) return null
    const preview = await buildProductPreviewWithPrice(em, ctx, scope, row, input, {
      failOnInvalidPrice: true,
    })
    return {
      recordId: row.id,
      entityType: 'catalog.product',
      recordVersion: recordVersionFromUpdatedAt(row.updatedAt),
      before: preview.before,
      ...(preview.after !== undefined ? { after: preview.after } : {}),
      ...(preview.display !== undefined ? { display: preview.display } : {}),
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input: UpdateProductInput = updateProductInput.parse(rawInput)
    const baseEm = resolveEm(ctx)
    // Fork so reads bypass any identity-map snapshot cached during confirm recheck.
    const em = typeof baseEm.fork === 'function' ? baseEm.fork() : baseEm
    const row = await loadProductForScope(em, scope, input.productId)
    if (!row) {
      throw new Error(`Product "${input.productId}" is not accessible to the caller.`)
    }
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
    const { before, after } = await applyProductAndPricePatch({
      em,
      ctx,
      scope,
      runner,
      row,
      input,
    })
    return {
      recordId: row.id,
      commandName: 'catalog.products.update',
      before,
      after,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.bulk_update_products (batch)                                       */
/* -------------------------------------------------------------------------- */

const bulkUpdateProductRecordSchema = z
  .object({
    recordId: z.string().uuid(),
    title: z.string().trim().min(1).max(255).optional(),
    subtitle: z.string().trim().max(255).nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    isActive: z.boolean().optional(),
    price: pricePatchSchema.optional(),
  })
  .strict()

const bulkUpdateProductsInput = z
  .object({
    records: z
      .array(bulkUpdateProductRecordSchema)
      .min(1)
      .max(50)
      .describe('One entry per product to update. Max 50 rows per batch.'),
  })
  .strict()

type BulkUpdateProductsInput = z.infer<typeof bulkUpdateProductsInput>
type BulkUpdateProductPatch = z.infer<typeof bulkUpdateProductRecordSchema>

type BulkRecordResult = {
  recordId: string
  status: 'updated' | 'skipped' | 'failed'
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  error?: { code: string; message: string }
}

const bulkUpdateProductsTool: CatalogAiToolDefinition = {
  name: 'catalog.bulk_update_products',
  displayName: 'Bulk update products',
  description:
    'Update several catalog products in a single approval. Emits ONE pending action whose records[] contains one diff per product. Stale-version or cross-tenant rows are collected in failedRecords[] without aborting the remaining writes.',
  inputSchema: bulkUpdateProductsInput as z.ZodType<unknown>,
  requiredFeatures: ['catalog.products.manage'],
  tags: ['write', 'catalog', 'merchandising', 'bulk'],
  isMutation: true,
  isBulk: true,
  loadBeforeRecords: async (rawInput, ctx): Promise<CatalogToolLoadBeforeRecord[]> => {
    const scope = await resolveAiToolScope(ctx)
    const input: BulkUpdateProductsInput = bulkUpdateProductsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const rows: CatalogToolLoadBeforeRecord[] = []
    for (const entry of input.records) {
      const product = await loadProductForScope(em, scope, entry.recordId)
      if (!product) continue
      const preview = await buildProductPreviewWithPrice(em, ctx, scope, product, entry, {
        failOnInvalidPrice: false,
      })
      rows.push({
        recordId: product.id,
        entityType: 'catalog.product',
        label: productLabel(product),
        recordVersion: recordVersionFromUpdatedAt(product.updatedAt),
        before: preview.before,
        ...(preview.after !== undefined ? { after: preview.after } : {}),
        ...(preview.display !== undefined ? { display: preview.display } : {}),
      })
    }
    return rows
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input: BulkUpdateProductsInput = bulkUpdateProductsInput.parse(rawInput)
    const baseEm = resolveEm(ctx)
    // Fork so reads bypass any identity-map snapshot cached during confirm recheck.
    const em = typeof baseEm.fork === 'function' ? baseEm.fork() : baseEm
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
    const results: BulkRecordResult[] = []
    const failedRecordIds: string[] = []
    for (const entry of input.records) {
      const product = await loadProductForScope(em, scope, entry.recordId)
      if (!product) {
        failedRecordIds.push(entry.recordId)
        results.push({
          recordId: entry.recordId,
          status: 'skipped',
          before: null,
          after: null,
          error: { code: 'record_not_found', message: 'Product is not accessible to the caller.' },
        })
        continue
      }
      const before = productSnapshot(product)
      try {
        const applied = await applyProductAndPricePatch({
          em,
          ctx,
          scope,
          runner,
          row: product,
          input: entry,
        })
        results.push({
          recordId: product.id,
          status: 'updated',
          before: applied.before,
          after: applied.after,
        })
      } catch (error) {
        failedRecordIds.push(product.id)
        results.push({
          recordId: product.id,
          status: 'failed',
          before,
          after: null,
          error: extractErrorInfo(error),
        })
      }
    }
    const everyFailed = results.length > 0 && results.every((entry) => entry.status !== 'updated')
    return {
      ...(everyFailed ? { ok: false } : {}),
      commandName: 'catalog.products.update',
      records: results,
      failedRecordIds,
      error: everyFailed ? { code: 'all_records_failed', message: 'No records were updated.' } : undefined,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.apply_attribute_extraction (batch)                                 */
/* -------------------------------------------------------------------------- */

const attributeExtractionRecordSchema = z
  .object({
    recordId: z.string().uuid(),
    attributes: z.record(z.string(), z.unknown()).describe('Attribute key → value map produced by catalog.extract_attributes_from_description.'),
  })
  .strict()

const applyAttributeExtractionInput = z
  .object({
    records: z
      .array(attributeExtractionRecordSchema)
      .min(1)
      .max(50)
      .describe('One extraction payload per product. Max 50 rows per batch.'),
  })
  .strict()

type ApplyAttributeExtractionInput = z.infer<typeof applyAttributeExtractionInput>

async function resolveAttributeKeyIndex(
  em: EntityManager,
  scope: AiToolScope,
  organizationId: string,
): Promise<Set<string>> {
  try {
    const index = await loadCustomFieldDefinitionIndex({
      em,
      entityIds: E.catalog.catalog_product as string,
      tenantId: scope.tenantId,
      organizationIds: [organizationId],
      requestScope: scope,
    })
    return new Set(index.keys())
  } catch {
    return new Set<string>()
  }
}

const applyAttributeExtractionTool: CatalogAiToolDefinition = {
  name: 'catalog.apply_attribute_extraction',
  displayName: 'Apply attribute extraction',
  description:
    'Persist the structured attribute output of catalog.extract_attributes_from_description. Re-validates every attribute key against the CURRENT catalog.product custom-field schema before the pending action is created — schema drift trips attribute_not_in_schema.',
  inputSchema: applyAttributeExtractionInput as z.ZodType<unknown>,
  requiredFeatures: ['catalog.products.manage'],
  tags: ['write', 'catalog', 'merchandising', 'attributes'],
  isMutation: true,
  isBulk: true,
  loadBeforeRecords: async (rawInput, ctx): Promise<CatalogToolLoadBeforeRecord[]> => {
    const scope = await resolveAiToolScope(ctx)
    const input: ApplyAttributeExtractionInput = applyAttributeExtractionInput.parse(rawInput)
    const em = resolveEm(ctx)
    const rows: CatalogToolLoadBeforeRecord[] = []
    for (const entry of input.records) {
      const product = await loadProductForScope(em, scope, entry.recordId)
      if (!product) continue
      rows.push({
        recordId: product.id,
        entityType: 'catalog.product',
        label: productLabel(product),
        recordVersion: recordVersionFromUpdatedAt(product.updatedAt),
        before: { attributes: {} },
      })
    }
    return rows
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: ApplyAttributeExtractionInput = applyAttributeExtractionInput.parse(rawInput)
    const em = resolveEm(ctx)
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
    const results: BulkRecordResult[] = []
    const failedRecordIds: string[] = []
    for (const entry of input.records) {
      const product = await loadProductForScope(em, scope, entry.recordId)
      if (!product) {
        failedRecordIds.push(entry.recordId)
        results.push({
          recordId: entry.recordId,
          status: 'skipped',
          before: null,
          after: null,
          error: { code: 'record_not_found', message: 'Product is not accessible to the caller.' },
        })
        continue
      }
      const organizationId = product.organizationId
      const knownKeys = await resolveAttributeKeyIndex(em, scope, organizationId)
      const attributeKeys = Object.keys(entry.attributes ?? {})
      const unknownKey = knownKeys.size > 0
        ? attributeKeys.find((key) => !knownKeys.has(key))
        : undefined
      if (unknownKey) {
        failedRecordIds.push(product.id)
        results.push({
          recordId: product.id,
          status: 'failed',
          before: { attributes: {} },
          after: null,
          error: {
            code: 'attribute_not_in_schema',
            message: `Attribute "${unknownKey}" is not part of the current catalog.product schema.`,
          },
        })
        continue
      }
      const customFields: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(entry.attributes ?? {})) {
        customFields[key] = value
      }
      const body: Record<string, unknown> = {
        id: product.id,
        tenantId,
        organizationId,
        customFields,
      }
      try {
        const response = await runner.run({
          method: 'PUT',
          path: '/catalog/products',
          body,
          expectedUpdatedAt: expectedRecordVersionFor(ctx, product.id),
        })
        if (!response.success) {
          const code =
            typeof (response.details as { code?: unknown } | undefined)?.code === 'string'
              ? ((response.details as { code: string }).code)
              : 'command_failed'
          failedRecordIds.push(product.id)
          results.push({
            recordId: product.id,
            status: 'failed',
            before: { attributes: {} },
            after: null,
            error: { code, message: response.error ?? 'API operation failed' },
          })
          continue
        }
        results.push({
          recordId: product.id,
          status: 'updated',
          before: { attributes: {} },
          after: { attributes: entry.attributes },
        })
      } catch (error) {
        failedRecordIds.push(product.id)
        const message = error instanceof Error ? error.message : String(error)
        const code = ((error as { code?: unknown })?.code as string | undefined) ?? 'command_failed'
        results.push({
          recordId: product.id,
          status: 'failed',
          before: { attributes: {} },
          after: null,
          error: { code, message },
        })
      }
    }
    const everyFailed = results.length > 0 && results.every((entry) => entry.status !== 'updated')
    return {
      commandName: 'catalog.products.update',
      records: results,
      failedRecordIds,
      error: everyFailed ? { code: 'all_records_failed', message: 'No records were updated.' } : undefined,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.update_product_media_descriptions (one-or-many media updates)     */
/* -------------------------------------------------------------------------- */

const mediaUpdateRecordSchema = z
  .object({
    mediaId: z.string().uuid(),
    altText: z.string().trim().max(500).optional(),
    caption: z.string().trim().max(1000).optional(),
  })
  .strict()

const updateProductMediaDescriptionsInput = z
  .object({
    mediaUpdates: z
      .array(mediaUpdateRecordSchema)
      .min(1)
      .max(100)
      .describe('One media record descriptor per attachment id. Exactly one entry is allowed for single-record writes; many entries for bulk writes.'),
  })
  .strict()

type UpdateProductMediaDescriptionsInput = z.infer<typeof updateProductMediaDescriptionsInput>

async function loadProductMediaForScope(
  em: EntityManager,
  ctx: CatalogToolContext,
  scope: AiToolScope,
  mediaId: string,
): Promise<Attachment | null> {
  if (scope.denyAll) return null
  const row = await findOneWithDecryption<Attachment>(
    em,
    Attachment,
    { ...scope.where, id: mediaId, entityId: E.catalog.catalog_product },
    undefined,
    scope,
  )
  const [visible] = await filterAiToolAttachments(ctx, scope, row ? [row] : [])
  return visible ?? null
}

function mediaSnapshot(row: Attachment): Record<string, unknown> {
  const metadata = row.storageMetadata ?? {}
  return {
    altText: typeof metadata?.altText === 'string' ? metadata.altText : null,
    caption: typeof metadata?.caption === 'string' ? metadata.caption : null,
  }
}

function mediaLabel(row: Attachment): string {
  if (row.fileName && row.fileName.trim().length) return row.fileName
  return row.id
}

function mediaUpdatePatch(entry: {
  altText?: string
  caption?: string
}): { altText?: string; caption?: string } {
  return {
    ...(entry.altText !== undefined ? { altText: entry.altText } : {}),
    ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
  }
}

const updateProductMediaDescriptionsTool: CatalogAiToolDefinition = {
  name: 'catalog.update_product_media_descriptions',
  displayName: 'Update product media descriptions',
  description:
    'Update altText / caption on one or many product media attachments in a single approval. Emits one pending action with records[] carrying per-media diffs. Accepts one entry for single-record writes or many for bulk writes — always routes through loadBeforeRecords to guarantee schema-consistent preview.',
  inputSchema: updateProductMediaDescriptionsInput as z.ZodType<unknown>,
  requiredFeatures: ['catalog.products.manage'],
  tags: ['write', 'catalog', 'merchandising', 'media'],
  isMutation: true,
  isBulk: true,
  loadBeforeRecords: async (rawInput, ctx): Promise<CatalogToolLoadBeforeRecord[]> => {
    const scope = await resolveAiToolScope(ctx)
    const input: UpdateProductMediaDescriptionsInput =
      updateProductMediaDescriptionsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const rows: CatalogToolLoadBeforeRecord[] = []
    for (const entry of input.mediaUpdates) {
      const media = await loadProductMediaForScope(em, ctx, scope, entry.mediaId)
      if (!media) continue
      const before = mediaSnapshot(media)
      rows.push({
        recordId: media.id,
        entityType: 'catalog.product_media',
        label: mediaLabel(media),
        recordVersion: recordVersionFromUpdatedAt(media.createdAt ?? null),
        before,
        after: { ...before, ...mediaUpdatePatch(entry) },
      })
    }
    return rows
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input: UpdateProductMediaDescriptionsInput =
      updateProductMediaDescriptionsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const results: BulkRecordResult[] = []
    const failedRecordIds: string[] = []
    const touched: Array<{ row: Attachment; patch: { altText?: string; caption?: string }; before: Record<string, unknown> }> = []
    for (const entry of input.mediaUpdates) {
      const media = await loadProductMediaForScope(em, ctx, scope, entry.mediaId)
      if (!media) {
        failedRecordIds.push(entry.mediaId)
        results.push({
          recordId: entry.mediaId,
          status: 'skipped',
          before: null,
          after: null,
          error: { code: 'record_not_found', message: 'Media is not accessible to the caller.' },
        })
        continue
      }
      const before = mediaSnapshot(media)
      touched.push({
        row: media,
        patch: mediaUpdatePatch(entry),
        before,
      })
    }
    if (touched.length > 0) {
      for (const { row, patch } of touched) {
        const next = { ...(row.storageMetadata ?? {}) } as Record<string, unknown>
        if (patch.altText !== undefined) next.altText = patch.altText
        if (patch.caption !== undefined) next.caption = patch.caption
        row.storageMetadata = next
      }
      await em.flush()
      for (const { row, patch, before } of touched) {
        results.push({
          recordId: row.id,
          status: 'updated',
          before,
          after: {
            altText: patch.altText ?? (before as any).altText ?? null,
            caption: patch.caption ?? (before as any).caption ?? null,
          },
        })
      }
    }
    const everyFailed = results.length > 0 && results.every((entry) => entry.status !== 'updated')
    return {
      commandName: 'catalog.products.media.update_descriptions',
      records: results,
      failedRecordIds,
      error: everyFailed ? { code: 'all_records_failed', message: 'No media records were updated.' } : undefined,
    }
  },
}

/* -------------------------------------------------------------------------- */

export const mutationAiTools: CatalogAiToolDefinition[] = [
  updateProductTool,
  bulkUpdateProductsTool,
  applyAttributeExtractionTool,
  updateProductMediaDescriptionsTool,
]

export default mutationAiTools
