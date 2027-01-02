import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { decimalToNumber, roundDecimal, subtractDecimals } from '@open-mercato/shared/lib/decimal'
import { inventoryImportQuantitySchema, inventoryQuantitySchema } from '../data/validators'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
  type TransactionLifetime,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryLot,
  InventoryMovement,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '../data/entities'
import type {
  InventoryAdjustInput,
  InventoryImportApplyInput,
  InventoryImportApplyRowInput,
  InventoryImportMode,
  InventoryImportValidateInput,
} from '../data/validators'
import { ensureOrganizationScope, ensureTenantScope, findBalanceBucket, requireWarehouse } from '../commands/shared'
import { isValidSerialStockChange, resolveInventoryTrackingError } from './inventoryTrackingValidation'
import type { InventoryImportRawRow } from './inventoryImportCsv'
import { inventoryImportIdentity, type InventoryImportCommandContext } from './inventoryImportIdentity'

type ImportScope = {
  tenantId: string
  organizationId: string
}

type ResolvedImportRow = {
  rowNumber: number
  warehouseId: string
  warehouseCode: string
  locationId: string
  locationCode: string
  catalogVariantId: string
  sku: string
  quantity: number
  lotId?: string
  lotNumber?: string
  serialNumber?: string
  currentOnHand: number
  delta: number
}

export type InventoryImportRowResult = {
  rowNumber: number
  status: 'valid' | 'error' | 'warning' | 'skip'
  errors: string[]
  warnings: string[]
  input: InventoryImportRawRow
  resolved?: ResolvedImportRow
}

export type InventoryImportValidationResult = {
  ok: boolean
  importBatchId: string
  summary: {
    totalRows: number
    validRows: number
    errorRows: number
    warningRows: number
    skipRows: number
  }
  rows: InventoryImportRowResult[]
}

export type InventoryImportApplyResult = {
  ok: boolean
  importBatchId: string
  summary: {
    applied: number
    skipped: number
    failed: number
  }
  rows: Array<{
    rowNumber: number
    status: 'applied' | 'skipped' | 'failed'
    movementId?: string
    error?: string
  }>
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function buildBucketKey(input: {
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId?: string | null
  serialNumber?: string | null
}): string {
  return [
    input.warehouseId.toLowerCase(),
    input.locationId.toLowerCase(),
    input.catalogVariantId.toLowerCase(),
    input.lotId?.toLowerCase() ?? '',
    input.serialNumber ?? '',
  ].join('::')
}

async function resolveWarehouse(
  em: EntityManager,
  scope: ImportScope,
  row: InventoryImportRawRow,
): Promise<{ id: string; code: string; isActive: boolean } | null> {
  if (row.warehouseId) {
    const warehouse = await findOneWithDecryption(
      em,
      Warehouse,
      {
        id: row.warehouseId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!warehouse) return null
    return { id: warehouse.id, code: warehouse.code, isActive: warehouse.isActive !== false }
  }
  const code = row.warehouseCode?.trim()
  if (!code) return null
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      code,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!warehouse) return null
  return { id: warehouse.id, code: warehouse.code, isActive: warehouse.isActive !== false }
}

async function resolveLocation(
  em: EntityManager,
  scope: ImportScope,
  warehouseId: string,
  row: InventoryImportRawRow,
): Promise<{ id: string; code: string; isActive: boolean } | null> {
  if (row.locationId) {
    const location = await findOneWithDecryption(
      em,
      WarehouseLocation,
      {
        id: row.locationId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!location) return null
    const locationWarehouseId =
      typeof location.warehouse === 'string' ? location.warehouse : location.warehouse.id
    if (locationWarehouseId !== warehouseId) return null
    return { id: location.id, code: location.code, isActive: location.isActive !== false }
  }
  const code = row.locationCode?.trim()
  if (!code) return null
  const location = await findOneWithDecryption(
    em,
    WarehouseLocation,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      warehouse: warehouseId,
      code,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!location) return null
  return { id: location.id, code: location.code, isActive: location.isActive !== false }
}

type ResolvedCatalogVariant = { id: string; sku: string; productId?: string }

type VariantResolveResult =
  | { status: 'found'; variant: ResolvedCatalogVariant }
  | { status: 'failed'; code: 'catalog_variant_not_found' | 'sku_not_found' | 'sku_ambiguous' }

async function resolveVariantBySku(
  queryEngine: QueryEngine,
  scope: ImportScope,
  sku: string,
): Promise<VariantResolveResult> {
  const normalizedSku = sku.trim()
  if (!normalizedSku) return { status: 'failed', code: 'sku_not_found' }
  const result = await queryEngine.query<{ id?: string | null; sku?: string | null; product_id?: string | null }>(
    E.catalog.catalog_product_variant,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      filters: { sku: { $eq: normalizedSku } },
      fields: ['id', 'sku', 'product_id'],
      page: { page: 1, pageSize: 2 },
    },
  )
  const items = result.items ?? []
  if (items.length === 0) return { status: 'failed', code: 'sku_not_found' }
  if (items.length > 1) return { status: 'failed', code: 'sku_ambiguous' }
  const id = items[0]?.id
  if (typeof id !== 'string' || !id) return { status: 'failed', code: 'sku_not_found' }
  const productId = typeof items[0]?.product_id === 'string' && items[0].product_id.trim() ? items[0].product_id.trim() : undefined
  return {
    status: 'found',
    variant: { id, sku: items[0]?.sku?.trim() || normalizedSku, ...(productId ? { productId } : {}) },
  }
}

async function resolveVariant(
  queryEngine: QueryEngine,
  scope: ImportScope,
  row: InventoryImportRawRow,
): Promise<VariantResolveResult> {
  if (row.catalogVariantId?.trim()) {
    const result = await queryEngine.query<{ id?: string | null; sku?: string | null; product_id?: string | null }>(
      E.catalog.catalog_product_variant,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        filters: { id: { $eq: row.catalogVariantId.trim() } },
        fields: ['id', 'sku', 'product_id'],
        page: { page: 1, pageSize: 1 },
      },
    )
    const item = result.items?.[0]
    if (!item?.id) return { status: 'failed', code: 'catalog_variant_not_found' }
    const productId = typeof item.product_id === 'string' && item.product_id.trim() ? item.product_id.trim() : undefined
    return {
      status: 'found',
      variant: { id: item.id, sku: item.sku?.trim() || row.sku?.trim() || item.id, ...(productId ? { productId } : {}) },
    }
  }
  const sku = row.sku?.trim()
  if (!sku) return { status: 'failed', code: 'sku_not_found' }
  return resolveVariantBySku(queryEngine, scope, sku)
}

async function resolveLot(
  em: EntityManager,
  scope: ImportScope,
  catalogVariantId: string,
  row: InventoryImportRawRow,
): Promise<{ id: string; lotNumber: string } | null> {
  if (row.lotId) {
    const lot = await findOneWithDecryption(
      em,
      InventoryLot,
      {
        id: row.lotId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!lot || lot.catalogVariantId !== catalogVariantId) return null
    return { id: lot.id, lotNumber: lot.lotNumber }
  }
  const lotNumber = row.lotNumber?.trim()
  if (!lotNumber) return null
  const lot = await findOneWithDecryption(
    em,
    InventoryLot,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      catalogVariantId,
      lotNumber,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!lot) return null
  return { id: lot.id, lotNumber: lot.lotNumber }
}

async function loadCurrentOnHand(em: EntityManager, scope: ImportScope, row: InventoryImportApplyRowInput) {
  const balance = await findBalanceBucket(em, scope, row)
  if (balance === 'duplicate_balance') throw new CrudHttpError(409, { error: balance, rowNumber: row.rowNumber })
  return toNumber(balance?.quantityOnHand)
}

async function loadTrackingProfile(
  em: EntityManager,
  scope: ImportScope,
  variant: ResolvedCatalogVariant,
  variantCache: Map<string, ProductInventoryProfile | null>,
  productCache: Map<string, ProductInventoryProfile | null>,
) {
  if (variantCache.has(variant.id)) return variantCache.get(variant.id) ?? null
  let profile = await findOneWithDecryption(
    em,
    ProductInventoryProfile,
    { catalogVariantId: variant.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!profile && variant.productId) {
    if (productCache.has(variant.productId)) {
      profile = productCache.get(variant.productId) ?? null
    } else {
      profile = await findOneWithDecryption(
        em,
        ProductInventoryProfile,
        {
          catalogProductId: variant.productId,
          catalogVariantId: null,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
      productCache.set(variant.productId, profile)
    }
  }
  variantCache.set(variant.id, profile)
  return profile
}

async function verifyApplyRowDeltas(
  em: EntityManager,
  scope: ImportScope,
  mode: InventoryImportMode,
  rows: InventoryImportApplyRowInput[],
): Promise<InventoryImportApplyRowInput[]> {
  if (mode === 'additive') {
    // Additive mode: the delta posted to the ledger always equals the row's
    // quantity (the amount received), regardless of the current on-hand balance.
    return rows.map((row) => {
      if (row.quantity !== row.delta) {
        throw new CrudHttpError(400, {
          error: 'import_delta_tampering',
          rowNumber: row.rowNumber,
          expectedDelta: row.quantity,
          providedDelta: row.delta,
        })
      }
      return row
    })
  }
  // Reconcile mode (opt-in, requires the "reconcile to exact balance" checkbox):
  // quantity is the target on-hand balance, so the delta must be recalculated
  // against the current balance to guard against staleness between validate/apply.
  const recalculated: InventoryImportApplyRowInput[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!inventoryQuantitySchema.safeParse(row.quantity).success) {
      throw new CrudHttpError(400, { error: 'quantity_invalid', rowNumber: row.rowNumber })
    }
    const key = buildBucketKey(row)
    if (seen.has(key)) {
      throw new CrudHttpError(400, { error: 'duplicate_row', rowNumber: row.rowNumber })
    }
    seen.add(key)
    const currentOnHand = await loadCurrentOnHand(em, scope, row)
    const serverDelta = decimalToNumber(subtractDecimals(row.quantity, currentOnHand))
    if (serverDelta !== row.delta) {
      throw new CrudHttpError(400, {
        error: 'import_delta_tampering',
        rowNumber: row.rowNumber,
        expectedDelta: serverDelta,
        providedDelta: row.delta,
      })
    }
    recalculated.push({ ...row, delta: serverDelta })
  }
  return recalculated
}

async function validateImportSerials(
  em: EntityManager,
  scope: ImportScope,
  rows: InventoryImportRowResult[],
): Promise<void> {
  const candidates = new Map<string, { row_number: number; catalog_variant_id: string; serial_number: string }>()
  for (const row of rows) {
    const stock = row.resolved
    if (!stock?.serialNumber) continue
    if (!isValidSerialStockChange(stock.delta, stock.currentOnHand)) {
      row.status = 'error'
      row.errors.push('invalid_serial_quantity')
      continue
    }
    if (stock.delta <= 0) continue
    const key = `${stock.catalogVariantId.toLowerCase()}:${stock.serialNumber}`
    if (candidates.has(key)) {
      row.status = 'error'
      row.errors.push('duplicate_serial')
      continue
    }
    candidates.set(key, {
      row_number: row.rowNumber,
      catalog_variant_id: stock.catalogVariantId,
      serial_number: stock.serialNumber,
    })
  }
  if (!candidates.size) return
  const active = await em.execute<Array<{ row_number: number }>>(
    `select distinct candidate.row_number
     from jsonb_to_recordset(?::jsonb) as candidate(row_number int, catalog_variant_id uuid, serial_number text)
     join wms_inventory_balances balance using (catalog_variant_id, serial_number)
     where balance.organization_id = ? and balance.tenant_id = ?
       and balance.deleted_at is null and balance.quantity_on_hand > 0`,
    [JSON.stringify([...candidates.values()]), scope.organizationId, scope.tenantId],
  )
  for (const { row_number } of active) {
    const row = rows[row_number - 1]
    row.status = 'error'
    row.errors.push('duplicate_serial')
  }
}

export async function validateInventoryImport(
  ctx: CommandRuntimeContext,
  input: InventoryImportValidateInput,
): Promise<InventoryImportValidationResult> {
  ensureTenantScope(ctx, input.tenantId)
  ensureOrganizationScope(ctx, input.organizationId)
  const mode: InventoryImportMode = input.mode ?? 'additive'
  const scope: ImportScope = {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  }
  const em = ctx.container.resolve('em') as EntityManager
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const importBatchId = input.importBatchId ?? randomUUID()
  const seenBuckets = new Map<string, number>()
  const trackingProfileCache = new Map<string, ProductInventoryProfile | null>()
  const productTrackingProfileCache = new Map<string, ProductInventoryProfile | null>()
  const rows: InventoryImportRowResult[] = []

  for (let index = 0; index < input.rows.length; index += 1) {
    const raw = input.rows[index]
    const rowNumber = index + 1
    const errors: string[] = []
    const warnings: string[] = []

    const canRound = mode === 'additive' && !raw.serialNumber?.trim()
    const parsed = (canRound ? inventoryImportQuantitySchema : inventoryQuantitySchema).safeParse(raw.quantity)
    if (!parsed.success) errors.push(raw.quantity?.trim() ? 'quantity_invalid' : 'quantity_required')
    const quantity = parsed.success ? decimalToNumber(roundDecimal(parsed.data, 4)) : 0

    const hasWarehouse = Boolean(raw.warehouseId?.trim() || raw.warehouseCode?.trim())
    const hasLocation = Boolean(raw.locationId?.trim() || raw.locationCode?.trim())
    const hasVariant = Boolean(raw.catalogVariantId?.trim() || raw.sku?.trim())

    if (!hasWarehouse) errors.push('warehouse_required')
    if (!hasLocation) errors.push('location_required')
    if (!hasVariant) errors.push('sku_required')

    if (errors.length > 0) {
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }

    const warehouse = await resolveWarehouse(em, scope, raw)
    if (!warehouse) {
      errors.push('warehouse_not_found')
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }

    const location = await resolveLocation(em, scope, warehouse.id, raw)
    if (!location) {
      errors.push('location_not_found')
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }

    const variantResult = await resolveVariant(queryEngine, scope, raw)
    if (variantResult.status === 'failed') {
      errors.push(variantResult.code)
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }
    const variant = variantResult.variant

    let lot: { id: string; lotNumber: string } | null = null
    if (raw.lotId?.trim() || raw.lotNumber?.trim()) {
      lot = await resolveLot(em, scope, variant.id, raw)
      if (!lot) {
        errors.push('lot_not_found')
        rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
        continue
      }
    }

    const serialNumber = raw.serialNumber?.trim() || undefined
    const existingBalance = await findBalanceBucket(em, scope, {
      warehouseId: warehouse.id,
      locationId: location.id,
      catalogVariantId: variant.id,
      lotId: lot?.id,
      serialNumber,
    })
    if (existingBalance === 'duplicate_balance') {
      errors.push(existingBalance)
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }
    const currentOnHand = toNumber(existingBalance?.quantityOnHand)
    // Additive mode (default): quantity is the amount to receive into this bucket,
    // so the delta never depends on currentOnHand. Reconcile mode (opt-in) treats
    // quantity as the target on-hand balance instead, so it can also reduce stock.
    const delta = mode === 'additive' ? quantity : decimalToNumber(subtractDecimals(quantity, currentOnHand))

    if (!warehouse.isActive && delta > 0.000001) {
      errors.push('inactive_warehouse')
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }

    if (!location.isActive && delta > 0.000001) {
      errors.push('inactive_location')
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }

    const bucketKey = buildBucketKey({
      warehouseId: warehouse.id,
      locationId: location.id,
      catalogVariantId: variant.id,
      lotId: lot?.id,
      serialNumber,
    })
    const duplicateRow = seenBuckets.get(bucketKey)
    if (duplicateRow) {
      if (input.skipDuplicates) {
        warnings.push('duplicate_row')
        warnings.push(`duplicate_of_row_${duplicateRow}`)
        rows.push({
          rowNumber,
          status: 'skip',
          errors,
          warnings,
          input: raw,
          resolved: {
            rowNumber,
            warehouseId: warehouse.id,
            warehouseCode: warehouse.code,
            locationId: location.id,
            locationCode: location.code,
            catalogVariantId: variant.id,
            sku: variant.sku,
            quantity,
            lotId: lot?.id,
            lotNumber: lot?.lotNumber,
            serialNumber,
            currentOnHand,
            delta: 0,
          },
        })
        continue
      }
      errors.push('duplicate_row')
      warnings.push(`duplicate_of_row_${duplicateRow}`)
      rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
      continue
    }
    seenBuckets.set(bucketKey, rowNumber)

    if (mode === 'reconcile') {
      if (delta < 0 && currentOnHand < Math.abs(delta) - 0.000001) {
        warnings.push('insufficient_available_for_negative_delta')
      }
      if (currentOnHand > 0 && Math.sign(delta) !== 0) {
        warnings.push('overwriting_existing_balance')
      }
    }

    const wouldIncreaseUntrackedBucket = existingBalance === null ? Math.abs(delta) >= 0.000001 : delta > 0.000001
    if (wouldIncreaseUntrackedBucket) {
      const trackingError = resolveInventoryTrackingError(
        await loadTrackingProfile(em, scope, variant, trackingProfileCache, productTrackingProfileCache),
        {
          lotId: lot?.id,
          serialNumber,
        },
      )
      if (trackingError) {
        errors.push(trackingError)
        rows.push({ rowNumber, status: 'error', errors, warnings, input: raw })
        continue
      }
    }

    if (Math.abs(delta) < 0.000001) {
      rows.push({
        rowNumber,
        status: 'skip',
        errors,
        warnings,
        input: raw,
        resolved: {
          rowNumber,
          warehouseId: warehouse.id,
          warehouseCode: warehouse.code,
          locationId: location.id,
          locationCode: location.code,
          catalogVariantId: variant.id,
          sku: variant.sku,
          quantity,
          lotId: lot?.id,
          lotNumber: lot?.lotNumber,
          serialNumber,
          currentOnHand,
          delta: 0,
        },
      })
      continue
    }

    rows.push({
      rowNumber,
      status: warnings.length > 0 ? 'warning' : 'valid',
      errors,
      warnings,
      input: raw,
      resolved: {
        rowNumber,
        warehouseId: warehouse.id,
        warehouseCode: warehouse.code,
        locationId: location.id,
        locationCode: location.code,
        catalogVariantId: variant.id,
        sku: variant.sku,
        quantity,
        lotId: lot?.id,
        lotNumber: lot?.lotNumber,
        serialNumber,
        currentOnHand,
        delta,
      },
    })
  }

  await validateImportSerials(em, scope, rows)
  const errorRows = rows.filter((row) => row.status === 'error').length
  const warningRows = rows.filter((row) => row.status === 'warning').length
  const skipRows = rows.filter((row) => row.status === 'skip').length
  const validRows = rows.filter((row) => row.status === 'valid' || row.status === 'warning').length

  return {
    ok: errorRows === 0,
    importBatchId,
    summary: {
      totalRows: rows.length,
      validRows,
      errorRows,
      warningRows,
      skipRows,
    },
    rows,
  }
}

function buildImportRowReferenceId(importBatchId: string, rowNumber: number): string {
  const seed = `wms:csv-import:${importBatchId.toLowerCase()}:${rowNumber}`
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function resolveRelationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value
  return typeof value?.id === 'string' ? value.id : null
}

const movementQuantityFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 4,
})

function fingerprintImportRow(row: InventoryImportApplyRowInput, mode: InventoryImportMode): string {
  return createHash('sha256').update(JSON.stringify([
    mode,
    row.warehouseId.toLowerCase(),
    row.locationId.toLowerCase(),
    row.catalogVariantId.toLowerCase(),
    row.lotId?.toLowerCase() ?? null,
    row.serialNumber ?? null,
    row.quantity,
    // Revalidation may change the reconcile delta while retaining the same target.
    mode === 'additive' ? row.delta : null,
  ])).digest('hex')
}

function movementMatchesRow(
  movement: InventoryMovement,
  row: InventoryImportApplyRowInput,
  mode: InventoryImportMode,
  fingerprint: string,
): boolean {
  const metadata = movement.metadata
  const importMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : null
  if (typeof importMetadata?.csvImportSubmittedRowFingerprint === 'string') {
    const stored = importMetadata.csvImportSubmittedRowFingerprint
    return stored === fingerprint || (!row.serialNumber && stored === fingerprintImportRow({ ...row, serialNumber: '' }, mode))
  }
  const matchesQuantity = mode === 'reconcile'
    ? importMetadata?.targetQuantity === row.quantity
    : importMetadata?.targetQuantity === undefined &&
      Math.abs(row.delta) >= 0.000001 &&
      toNumber(movement.quantity) === Number(movementQuantityFormat.format(row.delta))
  return (
    matchesQuantity &&
    resolveRelationId(movement.warehouse) === row.warehouseId.toLowerCase() &&
    resolveRelationId(movement.locationTo) === row.locationId.toLowerCase() &&
    movement.catalogVariantId === row.catalogVariantId.toLowerCase() &&
    resolveRelationId(movement.lot) === (row.lotId?.toLowerCase() ?? null) &&
    (movement.serialNumber?.trim() || null) === (row.serialNumber?.trim() || null)
  )
}

/**
 * Pre-fix rows (posted before buildImportRowReferenceId existed) carry no deterministic
 * referenceId, so they can only be recognized by their import batch/row metadata. The
 * movement table has no index on those JSON fields, so this is loaded once per batch
 * instead of once per row — a per-row scan does not scale to a multi-thousand-row import.
 */
async function loadLegacyImportRowMovementIds(
  em: EntityManager,
  scope: ImportScope,
  importBatchId: string,
): Promise<Map<number, string>> {
  const rows = await em.execute<Array<{ id: string; row_number: string | null }>>(
    `select id, metadata->>'importRowNumber' as row_number
     from wms_inventory_movements
     where organization_id = ?
       and tenant_id = ?
       and deleted_at is null
       and type = 'adjust'
       and reference_type = 'manual'
       and metadata->>'source' = 'csv_import'
       and lower(metadata->>'importBatchId') = ?
     order by created_at asc, id asc`,
    [scope.organizationId, scope.tenantId, importBatchId.toLowerCase()],
  )
  const byRow = new Map<number, string>()
  for (const row of rows) {
    const rowNumber = Number(row.row_number)
    if (!Number.isFinite(rowNumber) || byRow.has(rowNumber)) continue
    byRow.set(rowNumber, row.id)
  }
  return byRow
}

function buildImportRowLockKey(scope: ImportScope, importBatchId: string, rowNumber: number): string {
  return [
    'wms_csv_import_row',
    scope.tenantId.toLowerCase(),
    scope.organizationId.toLowerCase(),
    importBatchId.toLowerCase(),
    String(rowNumber),
  ].join(':')
}

/** Restore the lifetime context after commit and clear the settled ORM handle before effects run. */
async function withImportRowLock<TResult>(
  em: EntityManager,
  key: string,
  operation: (trx: EntityManager, lifetime: TransactionLifetime) => Promise<TResult>,
): Promise<TResult> {
  const completion: { settle?: (outcome: TransactionOutcome) => Promise<void> } = {}
  let result: TResult
  try {
    result = await withAdvisoryXactLock(em, key, async (trx) => {
      const lifetime = beginTransactionLifetime(trx)
      completion.settle = AsyncLocalStorage.bind((outcome: TransactionOutcome) => {
        trx.resetTransactionContext()
        return completeTransactionLifetime(trx, lifetime, outcome)
      })
      return operation(trx, lifetime)
    })
  } catch (error) {
    await completion.settle?.('rolled_back')
    throw error
  }
  await completion.settle?.('committed')
  return result
}

export async function applyInventoryImport(
  ctx: CommandRuntimeContext,
  input: InventoryImportApplyInput,
  onProgress?: (processedCount: number) => void | Promise<void>,
): Promise<InventoryImportApplyResult> {
  ensureTenantScope(ctx, input.tenantId)
  ensureOrganizationScope(ctx, input.organizationId)
  const mode: InventoryImportMode = input.mode ?? 'additive'
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  const em = ctx.container.resolve('em') as EntityManager
  const scope: ImportScope = {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  }
  const applyRows = await verifyApplyRowDeltas(em, scope, mode, input.rows)
  const resultRows: InventoryImportApplyResult['rows'] = []
  let applied = 0
  let skipped = 0
  let failed = 0

  let legacyMovementIdsByRow: Promise<Map<number, string>> | undefined

  for (const row of applyRows) {
    try {
      legacyMovementIdsByRow ??= loadLegacyImportRowMovementIds(em, scope, input.importBatchId)
      const referenceId = buildImportRowReferenceId(input.importBatchId, row.rowNumber)
      const legacyMovementId = (await legacyMovementIdsByRow).get(row.rowNumber)
      const lockKey = buildImportRowLockKey(scope, input.importBatchId, row.rowNumber)
      const fingerprint = fingerprintImportRow(row, mode)

      const movementId = await withImportRowLock(em, lockKey, async (trx, transactionLifetime) => {
        const indexedMovement = await findOneWithDecryption(
          trx,
          InventoryMovement,
          { ...scope, type: 'adjust', referenceType: 'manual', referenceId, deletedAt: null },
          undefined,
          scope,
        )
        const existingMovement =
          indexedMovement ??
          (legacyMovementId
            ? await findOneWithDecryption(
                trx,
                InventoryMovement,
                { ...scope, id: legacyMovementId, deletedAt: null },
                undefined,
                scope,
              )
            : null)

        if (existingMovement) {
          if (!movementMatchesRow(existingMovement, row, mode, fingerprint)) {
            throw new CrudHttpError(409, { error: 'import_row_replay_mismatch', rowNumber: row.rowNumber })
          }
          return existingMovement.id
        }
        if (Math.abs(row.delta) < 0.000001) {
          if (mode === 'reconcile') {
            await requireWarehouse(trx, ctx, row.warehouseId, scope)
            const current = await loadCurrentOnHand(trx, scope, row)
            if (current !== row.quantity) {
              throw new CrudHttpError(409, { error: 'import_delta_tampering', rowNumber: row.rowNumber })
            }
          }
          return null
        }

        if (mode === 'additive' && row.serialNumber && row.quantity !== 1) {
          throw new CrudHttpError(422, { error: 'invalid_serial_quantity', rowNumber: row.rowNumber })
        }
        const importMetadata = {
          importBatchId: input.importBatchId,
          importRowNumber: row.rowNumber,
          source: 'csv_import' as const,
          targetQuantity: mode === 'reconcile' ? row.quantity : undefined,
        }
        const commandContext: InventoryImportCommandContext = {
          ...ctx,
          transactionalEm: trx,
          transactionLifetime,
          [inventoryImportIdentity]: Object.freeze({
            ...scope,
            referenceId,
            metadata: Object.freeze({ ...importMetadata, csvImportSubmittedRowFingerprint: fingerprint }),
          }),
        }
        const { result } = await commandBus.execute<InventoryAdjustInput, { movementId: string }>('wms.inventory.adjust', {
          input: {
            organizationId: input.organizationId,
            tenantId: input.tenantId,
            warehouseId: row.warehouseId,
            locationId: row.locationId,
            catalogVariantId: row.catalogVariantId,
            lotId: row.lotId,
            serialNumber: row.serialNumber,
            delta: mode === 'additive' ? decimalToNumber(roundDecimal(row.delta, 4)) : row.delta,
            reason: input.reason,
            referenceType: 'manual' as const,
            referenceId,
            performedBy: input.performedBy,
            metadata: importMetadata,
          },
          ctx: commandContext,
        })
        return result.movementId
      })

      if (movementId === null) {
        skipped += 1
        resultRows.push({ rowNumber: row.rowNumber, status: 'skipped' })
        continue
      }
      applied += 1
      resultRows.push({ rowNumber: row.rowNumber, status: 'applied', movementId })
    } catch (error) {
      failed += 1
      const message =
        isCrudHttpError(error)
          ? String((error.body as { error?: unknown })?.error ?? 'apply_failed')
          : 'apply_failed'
      resultRows.push({
        rowNumber: row.rowNumber,
        status: 'failed',
        error: message,
      })
      if (!input.continueOnError) {
        throw new CrudHttpError(409, {
          error: 'import_apply_partial_failure',
          importBatchId: input.importBatchId,
          summary: { applied, skipped, failed },
          rows: resultRows,
        })
      }
    } finally {
      if (onProgress) await onProgress(resultRows.length)
    }
  }

  return {
    ok: failed === 0,
    importBatchId: input.importBatchId,
    summary: { applied, skipped, failed },
    rows: resultRows,
  }
}
