import type { InboxActionDefinition, InboxActionExecutionContext } from '@open-mercato/shared/modules/inbox-actions'
import { orderPayloadSchema, updateOrderPayloadSchema, updateShipmentPayloadSchema } from '@open-mercato/inbox-ops/modules/inbox_ops/data/validators'
import type { OrderPayload, UpdateOrderPayload, UpdateShipmentPayload } from '@open-mercato/inbox-ops/modules/inbox_ops/data/validators'
import {
  asHelperContext,
  ExecutionError,
  executeCommand,
  buildSourceMetadata,
  resolveOrderByReference,
  resolveFirstChannelId,
  resolveEffectiveDocumentKind,
  resolveShipmentStatusEntryId,
  resolveCustomerEntityIdByEmail,
  resolveEntityClass,
  normalizeAddressSnapshot,
  parseDateToken,
  parseNumberToken,
  loadOrderLineItems,
  matchLineItemByName,
} from '@open-mercato/inbox-ops/modules/inbox_ops/lib/executionHelpers'

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------

async function executeCreateDocumentAction(
  action: { id: string; proposalId: string; payload: unknown },
  ctx: InboxActionExecutionContext,
  kind: 'order' | 'quote',
): Promise<{ createdEntityId?: string | null; createdEntityType?: string | null }> {
  const hCtx = asHelperContext(ctx)
  const payload = action.payload as OrderPayload

  let resolvedChannelId: string | undefined = payload.channelId
  if (!resolvedChannelId) {
    resolvedChannelId = (await resolveFirstChannelId(hCtx)) ?? undefined
    if (!resolvedChannelId) {
      throw new ExecutionError('No sales channel available. Create a channel first or set channelId in the payload.', 400)
    }
  }

  const currencyCode = payload.currencyCode.trim().toUpperCase()
  const lines = payload.lineItems.map((line, index) => {
    const quantity = parseNumberToken(line.quantity, `lineItems[${index}].quantity`)
    const unitPrice = line.unitPrice || undefined
    if (unitPrice !== undefined) parseNumberToken(unitPrice, `lineItems[${index}].unitPrice`)

    const mappedLine: Record<string, unknown> = {
      lineNumber: index + 1,
      kind: line.kind ?? (line.productId ? 'product' : 'service'),
      name: line.productName,
      description: line.description,
      quantity,
      currencyCode,
    }

    if (line.productId) mappedLine.productId = line.productId
    if (line.variantId) mappedLine.productVariantId = line.variantId
    if (unitPrice !== undefined) mappedLine.unitPriceNet = unitPrice
    if (line.sku || line.catalogPrice) {
      mappedLine.catalogSnapshot = {
        sku: line.sku ?? null,
        catalogPrice: line.catalogPrice ?? null,
      }
    }

    return mappedLine
  })

  const metadata = buildSourceMetadata(action.id, action.proposalId)

  let resolvedCustomerEntityId = payload.customerEntityId
  if (!resolvedCustomerEntityId && payload.customerEmail) {
    resolvedCustomerEntityId = (await resolveCustomerEntityIdByEmail(hCtx, payload.customerEmail)) ?? undefined
  }

  const createInput: Record<string, unknown> = {
    organizationId: hCtx.organizationId,
    tenantId: hCtx.tenantId,
    customerEntityId: resolvedCustomerEntityId,
    customerReference: payload.customerReference,
    channelId: resolvedChannelId,
    currencyCode,
    taxRateId: payload.taxRateId,
    comments: payload.notes,
    creationKey: `inbox-ops:${action.id}`,
    metadata,
    lines,
  }

  if (!resolvedCustomerEntityId) {
    createInput.customerSnapshot = {
      displayName: payload.customerName,
      ...(payload.customerEmail && { primaryEmail: payload.customerEmail }),
    }
  }

  const normalizedBilling = payload.billingAddress
    ? normalizeAddressSnapshot(payload.billingAddress)
    : undefined
  const normalizedShipping = payload.shippingAddress
    ? normalizeAddressSnapshot(payload.shippingAddress)
    : undefined

  if (normalizedShipping || normalizedBilling) {
    createInput.shippingAddressSnapshot = normalizedShipping ?? normalizedBilling
    createInput.billingAddressSnapshot = normalizedBilling ?? normalizedShipping
  } else if (payload.billingAddressId || payload.shippingAddressId) {
    createInput.billingAddressId = payload.billingAddressId ?? payload.shippingAddressId
    createInput.shippingAddressId = payload.shippingAddressId ?? payload.billingAddressId
  }

  const requestedDeliveryAt = parseDateToken(payload.requestedDeliveryDate ?? undefined)
  if (requestedDeliveryAt) {
    createInput.expectedDeliveryAt = requestedDeliveryAt
  }

  const effectiveKind = kind === 'order'
    ? await resolveEffectiveDocumentKind(hCtx, resolvedChannelId)
    : kind

  if (effectiveKind === 'order') {
    const result = await executeCommand<Record<string, unknown>, { orderId?: string }>(
      hCtx,
      'sales.orders.create',
      createInput,
    )
    if (!result.orderId) {
      throw new ExecutionError('Order creation did not return an order ID', 500)
    }
    return { createdEntityId: result.orderId, createdEntityType: 'sales_order' }
  }

  const result = await executeCommand<Record<string, unknown>, { quoteId?: string }>(
    hCtx,
    'sales.quotes.create',
    createInput,
  )
  if (!result.quoteId) {
    throw new ExecutionError('Quote creation did not return a quote ID', 500)
  }
  return { createdEntityId: result.quoteId, createdEntityType: 'sales_quote' }
}

// ---------------------------------------------------------------------------
// update_order
// ---------------------------------------------------------------------------

async function executeUpdateOrderAction(
  action: { id: string; proposalId: string; payload: unknown },
  ctx: InboxActionExecutionContext,
): Promise<{ createdEntityId?: string | null; createdEntityType?: string | null }> {
  const hCtx = asHelperContext(ctx)
  const payload = action.payload as UpdateOrderPayload

  const order = await resolveOrderByReference(hCtx, payload.orderId, payload.orderNumber)

  const expectedDeliveryAt = parseDateToken(payload.deliveryDateChange?.newDate)
  if (payload.deliveryDateChange && !expectedDeliveryAt) throw new ExecutionError('Invalid delivery date')
  const noteAdditions = payload.noteAdditions?.map((note) => note.trim()).filter(Boolean) ?? []
  const changes = payload.quantityChanges ?? []
  const orderLines = changes.length ? await loadOrderLineItems(hCtx, order.id) : []
  const lines = changes.map((change) => {
    const id = change.lineItemId ?? matchLineItemByName(orderLines, change.lineItemName)
    const line = orderLines.find((item) => item.id === id)
    if (!id || !line || line.name?.trim().toLowerCase() !== change.lineItemName.trim().toLowerCase()) {
      throw new ExecutionError(`Cannot resolve line item "${change.lineItemName}" uniquely on this order`)
    }
    const quantity = parseNumberToken(change.newQuantity, 'quantityChanges.newQuantity')
    return { id, quantity, currencyCode: order.currencyCode }
  })
  const scope = { organizationId: hCtx.organizationId, tenantId: hCtx.tenantId }
  if (lines.length) {
    // One locked order graph, calculation and commit for the entire reviewed change.
    await executeCommand(hCtx, 'sales.orders.lines.upsert_many', {
      body: { ...scope, orderId: order.id, lines },
      orderChanges: { expectedDeliveryAt, noteAdditions },
    })
  } else if (expectedDeliveryAt || noteAdditions.length) {
    await executeCommand(hCtx, 'sales.orders.update', {
      ...scope,
      id: order.id,
      ...(expectedDeliveryAt && { expectedDeliveryAt }),
      ...(noteAdditions.length && { comments: [order.comments, ...noteAdditions].filter(Boolean).join('\n') }),
    })
  }

  return { createdEntityId: order.id, createdEntityType: 'sales_order' }
}

// ---------------------------------------------------------------------------
// update_shipment
// ---------------------------------------------------------------------------

async function executeUpdateShipmentAction(
  action: { id: string; proposalId: string; payload: unknown },
  ctx: InboxActionExecutionContext,
): Promise<{ createdEntityId?: string | null; createdEntityType?: string | null }> {
  const hCtx = asHelperContext(ctx)
  const payload = action.payload as UpdateShipmentPayload

  const order = await resolveOrderByReference(hCtx, payload.orderId, payload.orderNumber)

  const SalesShipmentClass = resolveEntityClass(hCtx, 'SalesShipment')
  if (!SalesShipmentClass) {
    throw new ExecutionError('Sales module entities not available', 503)
  }

  const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')

  const shipments = await findWithDecryption(
    hCtx.em,
    SalesShipmentClass,
    {
      order: order.id,
      tenantId: hCtx.tenantId,
      organizationId: hCtx.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: hCtx.tenantId, organizationId: hCtx.organizationId },
  )

  if (!shipments.length) throw new ExecutionError('No shipment found for the referenced order', 404)
  const normalize = (value: string) => value.trim().toLowerCase()
  const tracking = new Set(payload.trackingNumbers?.map(normalize).filter(Boolean))
  const referenced = shipments.filter((row) => row.trackingNumbers?.some((value) => tracking.has(normalize(value))))
  const candidates = (referenced.length ? referenced : shipments).filter((row) =>
    (!payload.shipmentId || row.id === payload.shipmentId) &&
    (!payload.shipmentNumber || normalize(row.shipmentNumber ?? '') === normalize(payload.shipmentNumber)),
  )
  if (candidates.length !== 1 || referenced.length > 1) {
    throw new ExecutionError('Select one shipment by ID or number and check its tracking references before accepting.', 422)
  }
  const [shipment] = candidates

  const statusEntryId = await resolveShipmentStatusEntryId(hCtx, payload.statusLabel)
  if (!statusEntryId) {
    throw new ExecutionError(`Shipment status "${payload.statusLabel}" not found`, 400)
  }

  const updateInput: Record<string, unknown> = {
    id: shipment.id,
    orderId: order.id,
    organizationId: hCtx.organizationId,
    tenantId: hCtx.tenantId,
    statusEntryId,
  }

  if (payload.trackingNumbers) updateInput.trackingNumbers = payload.trackingNumbers
  if (payload.carrierName) updateInput.carrierName = payload.carrierName
  if (payload.notes) updateInput.notes = payload.notes

  const shippedAt = parseDateToken(payload.shippedAt)
  const deliveredAt = parseDateToken(payload.deliveredAt)
  if (shippedAt) updateInput.shippedAt = shippedAt
  if (deliveredAt) updateInput.deliveredAt = deliveredAt

  await executeCommand<Record<string, unknown>, { shipmentId?: string }>(
    hCtx,
    'sales.shipments.update',
    updateInput,
  )

  return { createdEntityId: shipment.id, createdEntityType: 'sales_shipment' }
}

// ---------------------------------------------------------------------------
// Exported action definitions
// ---------------------------------------------------------------------------

export const inboxActions: InboxActionDefinition[] = [
  {
    type: 'create_order',
    requiredFeature: 'sales.orders.manage',
    payloadSchema: orderPayloadSchema,
    label: 'Create Sales Order',
    promptSchema: `create_order / create_quote payload:
{ customerName: string, customerEmail?: string, customerEntityId?: uuid, channelId?: uuid, currencyCode: string (3-letter ISO), taxRateId?: uuid, lineItems: [{ productName: string (REQUIRED), productId?: uuid, variantId?: uuid, sku?: string, quantity: string, unitPrice?: string, kind?: "product"|"service", description?: string }], requestedDeliveryDate?: string, notes?: string, customerReference?: string (customer's own PO number or reference code — only set if explicitly stated in the email, do NOT use the email subject), shippingAddress?: { line1?: string, line2?: string, city?: string, state?: string, postalCode?: string, country?: string, company?: string, contactName?: string }, billingAddress?: { line1?: string, line2?: string, city?: string, state?: string, postalCode?: string, country?: string, company?: string, contactName?: string } }`,
    promptRules: [
      'ALWAYS propose a create_order or create_quote action when the customer expresses interest in buying, even if some product names are uncertain or not in the catalog. Use the best product name available; the system will flag unmatched products as discrepancies. Do NOT replace an order with a draft_reply asking for clarification — propose both if needed.',
      'Use create_order when the customer has clearly confirmed they want to proceed (e.g., "let\'s go ahead", "please process", "confirmed"). Use create_quote when the customer is still inquiring, requesting pricing, asking for a proposal, or negotiating (e.g., "could you send a quote", "what would it cost", "we\'re interested in", "can you offer"). When in doubt, prefer create_quote.',
      'For create_order / create_quote: each line item MUST have "productName" (the product name goes here, NOT in "description"). Include currencyCode and customerName.',
      'For create_order / create_quote: extract shippingAddress and billingAddress as structured objects when addresses are mentioned. Parse street, city, postal code, country from the text. Do NOT put address data in notes.',
    ],
    execute: (action, ctx) => executeCreateDocumentAction(action, ctx, 'order'),
  },
  {
    type: 'create_quote',
    requiredFeature: 'sales.quotes.manage',
    payloadSchema: orderPayloadSchema,
    label: 'Create Quote',
    promptSchema: '(shared with create_order)',
    execute: (action, ctx) => executeCreateDocumentAction(action, ctx, 'quote'),
  },
  {
    type: 'update_order',
    requiredFeature: 'sales.orders.manage',
    payloadSchema: updateOrderPayloadSchema,
    label: 'Update Order',
    promptSchema: `update_order payload:
{ orderId?: uuid, orderNumber?: string, quantityChanges?: [{ lineItemName: string, lineItemId?: uuid, oldQuantity?: string, newQuantity: string }], deliveryDateChange?: { oldDate?: string, newDate: string }, noteAdditions?: string[] }`,
    execute: executeUpdateOrderAction,
  },
  {
    type: 'update_shipment',
    requiredFeature: 'sales.shipments.manage',
    payloadSchema: updateShipmentPayloadSchema,
    label: 'Update Shipment',
    promptSchema: `update_shipment payload:
{ orderId?: uuid, orderNumber?: string, shipmentId?: uuid, shipmentNumber?: string, trackingNumbers?: string[], carrierName?: string, statusLabel: string, shippedAt?: string, deliveredAt?: string, estimatedDelivery?: string, notes?: string }`,
    promptRules: ['For update_shipment: use statusLabel text only.'],
    execute: executeUpdateShipmentAction,
  },
]

export default inboxActions
