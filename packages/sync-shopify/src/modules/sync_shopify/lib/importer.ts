import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  compareMoney,
  isNegativeMoney,
  isPositiveMoney,
  isZeroMoney,
  moneySnapshotSchema,
  resolveMoney,
  restoreMoney,
  snapshotMoney,
  zeroMoney,
} from '@open-mercato/shared/lib/money'
import type { TenantScope } from '@open-mercato/core/modules/data_sync/lib/adapter'
import type { ExternalIdMappingService } from '@open-mercato/core/modules/data_sync/lib/id-mapping'
import {
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductPrice,
  CatalogProductVariant,
} from '@open-mercato/core/modules/catalog/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { SalesOrder } from '@open-mercato/core/modules/sales/data/entities'
import type { SalesDocumentLookupService } from '@open-mercato/core/modules/sales/services/salesDocumentLookupService'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { normalizeDictionaryValue } from '@open-mercato/core/modules/dictionaries/lib/utils'
import type { ImportItem } from '@open-mercato/core/modules/data_sync/lib/adapter'
import {
  buildOrderCommandInput,
  mapShopifyPaymentStatusValue,
  primaryVariant,
  productIsActive,
  sanitizeHandle,
  sanitizeSku,
  shopifyNumericId,
  shopifyOrderIsFullyPaid,
  splitPersonName,
  variantPriceAmount,
  type CatalogLink,
  type InitialShopifyPayment,
} from './map'
import { SHOPIFY_INTEGRATION_ID, type ShopifyCustomerNode, type ShopifyOrderNode, type ShopifyProductNode } from './types'

const PRODUCT_ENTITY = 'catalog_product'
const VARIANT_ENTITY = 'catalog_product_variant'
const PERSON_ENTITY = 'customer_person'
const ORDER_ENTITY = 'sales_order'
const PAYMENT_STATUS_DICTIONARY_KEY = 'sales.payment_status'

type CommandExecutor = {
  execute(id: string, options: { input: Record<string, unknown>; ctx: CommandRuntimeContext }): Promise<{ result: unknown }>
}

export type ShopifyImporter = {
  upsertProduct(product: ShopifyProductNode, currencyCode: string): Promise<ImportItem>
  upsertCustomer(customer: ShopifyCustomerNode): Promise<ImportItem>
  upsertOrder(order: ShopifyOrderNode): Promise<ImportItem>
}

function failedItem(externalId: string, error: unknown): ImportItem {
  const errorMessage = error instanceof Error ? error.message : 'Shopify import failed'
  return {
    externalId,
    action: 'failed',
    data: { errorMessage, errorCode: 'sync_shopify.item_failed' },
  }
}

function commandContext(container: CommandRuntimeContext['container'], scope: TenantScope): CommandRuntimeContext {
  return {
    container,
    auth: null,
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    systemActor: true,
    syncOrigin: SHOPIFY_INTEGRATION_ID,
    bulkImport: { skipNotifications: true },
  }
}

function readResultId(result: unknown, key: string): string | null {
  if (!result || typeof result !== 'object') return null
  const value = (result as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function unambiguousMatch<RecordType>(records: RecordType[]): RecordType | null {
  if (records.length > 1) throw new Error('[internal] Ambiguous Shopify catalog match.')
  return records[0] ?? null
}

function readInitialPayment(order: SalesOrder, sourceId: string): InitialShopifyPayment | null {
  const snapshot = order.metadata?.shopifyInitialPayment
  if (snapshot == null) return null
  const { id, name, createdAt, displayFinancialStatus, received, refunded } = snapshot as Record<string, unknown>
  const captured = moneySnapshotSchema.safeParse(received)
  const refund = moneySnapshotSchema.safeParse(refunded)
  if (id !== sourceId || typeof name !== 'string' || typeof createdAt !== 'string'
    || (displayFinancialStatus !== null && typeof displayFinancialStatus !== 'string')
    || !captured.success || !refund.success || captured.data.currencyCode !== order.currencyCode) {
    throw new Error('[internal] Invalid Shopify initial payment snapshot.')
  }
  return { id, name, createdAt, displayFinancialStatus, received: captured.data, refunded: refund.data }
}

export async function createShopifyImporter(scope: TenantScope, signal?: AbortSignal): Promise<ShopifyImporter> {
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const mapping = container.resolve('externalIdMappingService') as ExternalIdMappingService
  const commandBus = container.resolve('commandBus') as CommandExecutor
  const ctx = commandContext(container, scope)
  let priceKind: CatalogPriceKind | null | undefined
  const paymentStatusEntryCache = new Map<string, string | null>()

  async function resolvePriceKind(): Promise<CatalogPriceKind | null> {
    if (priceKind !== undefined) return priceKind
    const kinds = await findWithDecryption(
      em,
      CatalogPriceKind,
      { tenantId: scope.tenantId, deletedAt: null, isActive: true, isPromotion: false },
      undefined,
      scope,
    )
    priceKind = kinds.find((kind) => kind.code === 'regular' || kind.code === 'base') ?? kinds[0] ?? null
    return priceKind
  }

  async function resolvePaymentStatusEntryId(value: string): Promise<string | null> {
    const normalized = normalizeDictionaryValue(value)
    if (paymentStatusEntryCache.has(normalized)) return paymentStatusEntryCache.get(normalized) ?? null
    const dictionary = await em.findOne(Dictionary, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      key: PAYMENT_STATUS_DICTIONARY_KEY,
      deletedAt: null,
    })
    if (!dictionary) {
      paymentStatusEntryCache.set(normalized, null)
      return null
    }
    const entry = await em.findOne(DictionaryEntry, {
      dictionary,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      normalizedValue: normalized,
    })
    const id = entry?.id ?? null
    paymentStatusEntryCache.set(normalized, id)
    return id
  }

  async function upsertPrice(variantId: string, productId: string, amount: number, currencyCode: string): Promise<void> {
    const kind = await resolvePriceKind()
    if (!kind || !/^[A-Z]{3}$/.test(currencyCode)) return
    const existing = unambiguousMatch(await findWithDecryption(
      em,
      CatalogProductPrice,
      {
        variant: variantId,
        priceKind: kind.id,
        currencyCode,
        minQuantity: 1,
        maxQuantity: null,
        offer: null,
        channelId: null,
        userId: null,
        userGroupId: null,
        customerId: null,
        customerGroupId: null,
        startsAt: null,
        endsAt: null,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      { limit: 2 },
      scope,
    ))
    signal?.throwIfAborted()
    if (existing) {
      await commandBus.execute('catalog.prices.update', {
        input: {
          id: existing.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          unitPriceGross: amount,
        },
        ctx,
      })
      return
    }
    await commandBus.execute('catalog.prices.create', {
      input: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        variantId,
        productId,
        priceKindId: kind.id,
        currencyCode,
        minQuantity: 1,
        unitPriceGross: amount,
      },
      ctx,
    })
  }

  async function initialPayment(order: ShopifyOrderNode): Promise<InitialShopifyPayment | null> {
    const source = order.totalReceived
      ?? (shopifyOrderIsFullyPaid(order.displayFinancialStatus) ? order.total : null)
    if (!source) return null
    const received = await resolveMoney(container, scope, source)
    if (isZeroMoney(received)) return null
    const refunded = order.totalRefunded
      ? await resolveMoney(container, scope, order.totalRefunded)
      : zeroMoney(received.currency)
    if (received.currency.code !== order.currencyCode.trim().toUpperCase()) {
      throw new Error('[internal] Shopify payment and order currencies differ.')
    }
    return {
      id: order.id,
      name: order.name,
      createdAt: order.createdAt,
      displayFinancialStatus: order.displayFinancialStatus,
      received: snapshotMoney(received),
      refunded: snapshotMoney(refunded),
    }
  }

  async function recordOrderPayment(orderId: string, order: InitialShopifyPayment, replay: boolean): Promise<boolean> {
    const operationKey = `sync_shopify:initial:${order.id}`
    if (replay) {
      const sales = container.resolve<SalesDocumentLookupService>('salesDocumentLookupService')
      if (await sales.findPaymentByOperationKey({ ...scope, orderId, operationKey })) return false
    }
    const received = restoreMoney(order.received)
    const refunded = restoreMoney(order.refunded)
    if (!isPositiveMoney(received) || isNegativeMoney(refunded) || compareMoney(refunded, received) > 0) {
      throw new Error('[internal] Invalid Shopify payment amounts.')
    }
    const statusEntryId = await resolvePaymentStatusEntryId(
      mapShopifyPaymentStatusValue(order.displayFinancialStatus) ?? 'received',
    )
    const placedAt = order.createdAt ? new Date(order.createdAt) : new Date()
    signal?.throwIfAborted()
    await commandBus.execute('sales.payments.create', {
      input: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        orderId,
        operationKey,
        amount: received.amount.toFixed(),
        capturedAmount: received.amount.toFixed(),
        refundedAmount: refunded.amount.toFixed(),
        currencyCode: received.currency.code,
        ...(statusEntryId ? { statusEntryId } : {}),
        receivedAt: placedAt,
        capturedAt: placedAt,
        paymentReference: order.name.slice(0, 191),
        metadata: {
          shopifyOrderId: order.id,
          shopifyFinancialStatus: order.displayFinancialStatus,
          source: SHOPIFY_INTEGRATION_ID,
        },
      },
      ctx,
    })
    return true
  }

  async function backfillOrderCustomer(
    orderId: string,
    customerEntityId: string,
  ): Promise<boolean> {
    signal?.throwIfAborted()
    await commandBus.execute('sales.orders.update', {
      input: {
        id: orderId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        customerEntityId,
      },
      ctx,
    })
    return true
  }

  return {
    async upsertProduct(product, currencyCode) {
      try {
        const localId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, PRODUCT_ENTITY, product.id, scope)
        const mappedProduct = localId
          ? await findOneWithDecryption(em, CatalogProduct, { ...scope, id: localId, deletedAt: null }, undefined, scope)
          : null
        const existing = mappedProduct ?? unambiguousMatch(await findWithDecryption(em, CatalogProduct, {
          ...scope,
          deletedAt: null,
          metadata: { $contains: { shopifyProductId: product.id } },
        }, { limit: 2 }, scope))
        const lead = primaryVariant(product)
        const title = product.title.trim() || 'Untitled product'
        const action = existing ? 'update' as const : 'create' as const
        const productType = product.variants.length > 1 ? 'configurable' : 'simple'
        const handle = sanitizeHandle(
          product.handle || shopifyNumericId(product.id),
          `product-${shopifyNumericId(product.id)}`,
        )
        const unique = await uniqueHandle(em, scope, handle, existing?.id ?? null, product.id)
        const metadata = {
          ...(existing?.metadata ?? {}),
          shopifyProductId: product.id,
          shopifyVendor: product.vendor,
          shopifyProductType: product.productType,
          shopifyTags: product.tags,
        }
        const sharedInput = {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          title,
          description: product.descriptionHtml ?? undefined,
          handle: unique,
          sku: sanitizeSku(lead?.sku) ?? undefined,
          productType,
          isConfigurable: product.variants.length > 1,
          isActive: productIsActive(product.status),
          primaryCurrencyCode: /^[A-Z]{3}$/.test(currencyCode) ? currencyCode : undefined,
          metadata,
        }

        signal?.throwIfAborted()
        let productId: string
        if (existing) {
          productId = existing.id
          await commandBus.execute('catalog.products.update', {
            input: { ...sharedInput, id: existing.id },
            ctx,
          })
        } else {
          const { result } = await commandBus.execute('catalog.products.create', {
            input: sharedInput,
            ctx,
          })
          const createdId = readResultId(result, 'productId')
          if (!createdId) throw new Error('[internal] Product command did not return an id.')
          productId = createdId
        }

        await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, PRODUCT_ENTITY, productId, product.id, scope)
        for (const [index, variant] of product.variants.entries()) {
          signal?.throwIfAborted()
          const variantLocalId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, VARIANT_ENTITY, variant.id, scope)
          const liveVariant = { ...scope, product: productId, deletedAt: null }
          const mappedVariant = variantLocalId
            ? await findOneWithDecryption(em, CatalogProductVariant, { ...liveVariant, id: variantLocalId }, undefined, scope)
            : null
          const existingVariant = mappedVariant ?? unambiguousMatch(await findWithDecryption(em, CatalogProductVariant, {
            ...liveVariant,
            metadata: { $contains: { shopifyVariantId: variant.id } },
          }, { limit: 2 }, scope))
          const variantInput = {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            productId,
            name: variant.title,
            sku: sanitizeSku(variant.sku) ?? undefined,
            barcode: variant.barcode ?? undefined,
            isDefault: index === 0,
            isActive: productIsActive(product.status),
            metadata: {
              ...(existingVariant?.metadata ?? {}),
              shopifyVariantId: variant.id,
              shopifyOptions: variant.selectedOptions,
              shopifyCompareAtPrice: variant.compareAtPrice,
            },
          }
          signal?.throwIfAborted()
          let variantId: string
          if (existingVariant) {
            await commandBus.execute('catalog.variants.update', {
              input: { ...variantInput, id: existingVariant.id },
              ctx,
            })
            variantId = existingVariant.id
          } else {
            const { result } = await commandBus.execute('catalog.variants.create', {
              input: variantInput,
              ctx,
            })
            const createdVariantId = readResultId(result, 'variantId')
            if (!createdVariantId) throw new Error('Variant command did not return an id.')
            variantId = createdVariantId
          }
          await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, VARIANT_ENTITY, variantId, variant.id, scope)
          signal?.throwIfAborted()
          const amount = variantPriceAmount(variant)
          if (amount !== null) await upsertPrice(variantId, productId, amount, currencyCode)
        }

        return {
          externalId: product.id,
          action,
          data: { localId: productId, title, variantCount: product.variants.length },
        }
      } catch (error) {
        return failedItem(product.id, error)
      }
    },

    async upsertCustomer(customer) {
      try {
        const name = splitPersonName(customer)
        const localId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, PERSON_ENTITY, customer.id, scope)
        // Ignore soft-deleted persons so a deleted CRM row can be recreated (#7397).
        const existing = localId
          ? await findOneWithDecryption(em, CustomerEntity, {
              id: localId,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              deletedAt: null,
            }, undefined, scope)
          : null
        const input = {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          firstName: name.firstName,
          lastName: name.lastName,
          displayName: name.displayName,
          primaryEmail: customer.email ?? undefined,
          primaryPhone: customer.phone ?? undefined,
          source: 'shopify',
          isActive: true,
        }
        const commandId = existing ? 'customers.people.update' : 'customers.people.create'
        signal?.throwIfAborted()
        const { result } = await commandBus.execute(commandId, {
          input: existing ? { ...input, id: existing.id } : input,
          ctx,
        })
        const entityId = existing?.id ?? readResultId(result, 'entityId')
        if (!entityId) throw new Error('Customer command did not return an id.')
        await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, PERSON_ENTITY, entityId, customer.id, scope)
        return {
          externalId: customer.id,
          action: existing ? 'update' : 'create',
          data: { localId: entityId, email: customer.email },
        }
      } catch (error) {
        return failedItem(customer.id, error)
      }
    },

    async upsertOrder(order) {
      try {
        const existingId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, ORDER_ENTITY, order.id, scope)
        const existingOrder = existingId
          ? await findOneWithDecryption(em, SalesOrder, {
              id: existingId,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              deletedAt: null,
            }, undefined, scope)
          : null

        if (existingOrder) {
          const payment = readInitialPayment(existingOrder, order.id)
          const recovered = payment && await recordOrderPayment(existingOrder.id, payment, true)
          signal?.throwIfAborted()
          // Backfill customer when missing, or when the linked person was deleted (#7398 / #7397).
          if (order.customerId) {
            const linkedPerson = existingOrder.customerEntityId
              ? await findOneWithDecryption(em, CustomerEntity, {
                  id: existingOrder.customerEntityId,
                  tenantId: scope.tenantId,
                  organizationId: scope.organizationId,
                  deletedAt: null,
                }, undefined, scope)
              : null
            if (!linkedPerson) {
              const customerEntityId = await mapping.lookupLocalId(
                SHOPIFY_INTEGRATION_ID,
                PERSON_ENTITY,
                order.customerId,
                scope,
              )
              if (customerEntityId) {
                const person = await findOneWithDecryption(em, CustomerEntity, {
                  id: customerEntityId,
                  tenantId: scope.tenantId,
                  organizationId: scope.organizationId,
                  deletedAt: null,
                }, undefined, scope)
                if (person && person.id !== existingOrder.customerEntityId) {
                  await backfillOrderCustomer(existingOrder.id, customerEntityId)
                  return {
                    externalId: order.id,
                    action: 'update',
                    data: { localId: existingOrder.id, reason: 'customer_backfill' },
                  }
                }
              }
            }
          }
          return {
            externalId: order.id,
            action: recovered ? 'update' : 'skip',
            data: { localId: existingOrder.id, reason: recovered ? 'payment_recovered' : 'already_imported' },
          }
        }

        const customerEntityId = order.customerId
          ? await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, PERSON_ENTITY, order.customerId, scope)
          : null
        const liveCustomerId = customerEntityId
          ? await findOneWithDecryption(em, CustomerEntity, {
              id: customerEntityId,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              deletedAt: null,
            }, undefined, scope).then((row) => row?.id ?? null)
          : null

        const catalogByVariantId = new Map<string, CatalogLink>()
        for (const line of order.lines) {
          signal?.throwIfAborted()
          if (!line.variantId || catalogByVariantId.has(line.variantId)) continue
          const variantId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, VARIANT_ENTITY, line.variantId, scope)
          if (!variantId) continue
          const variant = await findOneWithDecryption(em, CatalogProductVariant, {
            id: variantId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            deletedAt: null,
          }, { populate: ['product'] }, scope)
          const productId = variant?.product?.id
          if (productId) catalogByVariantId.set(line.variantId, { productId, variantId })
        }

        const paymentStatusValue = mapShopifyPaymentStatusValue(order.displayFinancialStatus)
        const paymentStatusEntryId = paymentStatusValue
          ? await resolvePaymentStatusEntryId(paymentStatusValue)
          : null

        const payment = await initialPayment(order)
        const input = buildOrderCommandInput({
          scope,
          order,
          customerEntityId: liveCustomerId,
          catalogByVariantId,
          paymentStatusEntryId,
          initialPayment: payment,
        })
        signal?.throwIfAborted()
        const { result } = await commandBus.execute('sales.orders.create', { input, ctx })
        const orderId = readResultId(result, 'orderId')
        if (!orderId) throw new Error('Order command did not return an id.')
        await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, ORDER_ENTITY, orderId, order.id, scope)

        signal?.throwIfAborted()
        if (payment) await recordOrderPayment(orderId, payment, false)

        return {
          externalId: order.id,
          action: 'create',
          data: {
            localId: orderId,
            name: order.name,
            lineCount: order.lines.length,
            shopifyTotal: order.total,
          },
        }
      } catch (error) {
        return failedItem(order.id, error)
      }
    },
  }
}

async function uniqueHandle(
  em: EntityManager,
  scope: TenantScope,
  handle: string,
  currentId: string | null,
  externalId: string,
): Promise<string> {
  const taken = await findOneWithDecryption(em, CatalogProduct, {
    handle,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  }, undefined, scope)
  if (!taken || taken.id === currentId) return handle
  return sanitizeHandle(`${handle}-${shopifyNumericId(externalId)}`, `product-${shopifyNumericId(externalId)}`)
}
