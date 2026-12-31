"use client"

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatLocaleDecimalInput } from '@open-mercato/shared/lib/number'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@open-mercato/ui/primitives/table'

function readText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is Record<string, unknown> => readRecord(entry) !== null)
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => readText(entry)).filter(Boolean)
}

function firstText(payload: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const text = readText(payload[key])
    if (text) return text
  }
  return ''
}

function formatAddressRecord(value: unknown): string {
  const addr = readRecord(value)
  if (!addr) return ''
  return [
    readText(addr.contactName) || readText(addr.name),
    readText(addr.company) || readText(addr.companyName),
    readText(addr.line1) || readText(addr.addressLine1),
    readText(addr.line2) || readText(addr.addressLine2),
    readText(addr.city),
    readText(addr.state) || readText(addr.region),
    readText(addr.postalCode),
    readText(addr.country),
  ].filter(Boolean).join(', ')
}

function PreviewField({
  label,
  value,
  multiline = false,
  mono = false,
}: {
  label: string
  value: string
  multiline?: boolean
  mono?: boolean
}) {
  if (!value) return null
  return (
    <div className="flex flex-wrap gap-1 [overflow-wrap:anywhere]">
      <span className="text-muted-foreground">{label}:</span>
      <span className={cn(multiline ? 'whitespace-pre-wrap break-words' : 'break-words', mono && 'font-mono', 'text-foreground')}>
        {value}
      </span>
    </div>
  )
}

function useFormatDecimal() {
  const locale = useLocale()
  return React.useCallback((value: unknown): string => {
    const raw = readText(value)
    return /^\d+(\.\d+)?$/.test(raw) ? formatLocaleDecimalInput(raw, locale) : raw
  }, [locale])
}

function useContactTypeLabel() {
  const t = useT()
  return React.useCallback((value: string): string => {
    const normalized = value.toLowerCase()
    if (normalized === 'person') return t('inbox_ops.contact_type.person', 'Person')
    if (normalized === 'company') return t('inbox_ops.contact_type.company', 'Company')
    return value
  }, [t])
}

function useActivityTypeLabel() {
  const t = useT()
  return React.useCallback((value: string): string => {
    const normalized = value.toLowerCase()
    if (normalized === 'email') return t('inbox_ops.activity_type.email', 'Email')
    if (normalized === 'call') return t('inbox_ops.activity_type.call', 'Call')
    if (normalized === 'meeting') return t('inbox_ops.activity_type.meeting', 'Meeting')
    if (normalized === 'note') return t('inbox_ops.activity_type.note', 'Note')
    return value
  }, [t])
}

function useLineKindLabel() {
  const t = useT()
  return React.useCallback((value: string): string => {
    const normalized = value.toLowerCase()
    if (normalized === 'product') return t('inbox_ops.preview.line_kind.product', 'Product')
    if (normalized === 'service') return t('inbox_ops.preview.line_kind.service', 'Service')
    return value
  }, [t])
}

function PreviewFrame({ children }: { children: React.ReactNode }) {
  const t = useT()
  return (
    <div className="mb-3 rounded-md bg-muted/40 p-3 space-y-2">
      <div className="text-xs font-medium text-muted-foreground">
        {t('inbox_ops.preview.changes_to_apply', 'Changes to apply')}
      </div>
      {children}
    </div>
  )
}

function OrderPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const formatDecimal = useFormatDecimal()
  const lineKindLabel = useLineKindLabel()

  const lineItems = readRecordArray(payload.lineItems)
  const customerName = readText(payload.customerName)
  const customerEmail = readText(payload.customerEmail)
  const customerEntityId = readText(payload.customerEntityId)
  const resolvedCustomerName = readText(payload.resolvedCustomerName)
  const customerReference = readText(payload.customerReference)
  const currencyCode = readText(payload.currencyCode)
  const channelId = readText(payload.channelId)
  const taxRateId = readText(payload.taxRateId)
  const notes = readText(payload.notes)
  const deliveryDate = readText(payload.requestedDeliveryDate)

  const shippingAddressText = formatAddressRecord(payload.shippingAddress)
  const billingAddressText = formatAddressRecord(payload.billingAddress)
  const hasPayloadAddress = Boolean(shippingAddressText || billingAddressText)
  const resolvedAddressText = hasPayloadAddress ? '' : formatAddressRecord(payload.resolvedAddress)
  const billingAddressId = hasPayloadAddress ? '' : readText(payload.billingAddressId)
  const shippingAddressId = hasPayloadAddress ? '' : readText(payload.shippingAddressId)

  const hasAnyContent = Boolean(
    customerName ||
    customerEmail ||
    customerEntityId ||
    customerReference ||
    currencyCode ||
    channelId ||
    taxRateId ||
    hasPayloadAddress ||
    resolvedAddressText ||
    billingAddressId ||
    shippingAddressId ||
    lineItems.length > 0 ||
    deliveryDate ||
    notes,
  )
  if (!hasAnyContent) return null

  return (
    <PreviewFrame>
      <div className="space-y-2 text-xs [overflow-wrap:anywhere]">
        {(customerName || customerEmail) && (
        <div className="flex flex-wrap gap-1">
          <span className="text-muted-foreground">{t('inbox_ops.preview.customer', 'Customer')}:</span>
          {customerName && <span className="text-foreground">{customerName}</span>}
          {customerEmail && <span className="text-muted-foreground">({customerEmail})</span>}
        </div>
      )}
      {customerEntityId && (
        <div className="break-words">
          <span className="text-muted-foreground">{t('inbox_ops.preview.matched_customer', 'Matched customer')}: </span>
          {resolvedCustomerName && <span className="text-foreground">{resolvedCustomerName} </span>}
          <span className="text-muted-foreground font-mono">{customerEntityId}</span>
        </div>
      )}
      <PreviewField label={t('inbox_ops.edit_dialog.customer_reference', 'Customer reference')} value={customerReference} />
      <PreviewField label={t('inbox_ops.edit_dialog.currency', 'Currency code')} value={currencyCode} />
      <PreviewField label={t('inbox_ops.preview.channel', 'Channel')} value={channelId} mono />
      <PreviewField label={t('inbox_ops.preview.tax_rate', 'Tax rate')} value={taxRateId} mono />

      {hasPayloadAddress ? (
        <div className="space-y-1">
          <PreviewField
            label={t('inbox_ops.preview.shipping', 'Shipping address')}
            value={shippingAddressText || t('inbox_ops.preview.same_as_billing', 'Same as billing address')}
          />
          <PreviewField
            label={t('inbox_ops.preview.billing', 'Billing address')}
            value={billingAddressText || t('inbox_ops.preview.same_as_shipping', 'Same as shipping address')}
          />
        </div>
      ) : (
        <div className="space-y-1">
          {resolvedAddressText && <p className="text-foreground">{resolvedAddressText}</p>}
          <PreviewField label={t('inbox_ops.preview.shipping', 'Shipping address')} value={shippingAddressId} mono />
          <PreviewField label={t('inbox_ops.preview.billing', 'Billing address')} value={billingAddressId} mono />
        </div>
      )}

      {lineItems.length > 0 && (
        <div className="overflow-x-auto">
          <Table size="compact" className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="px-2">{t('inbox_ops.preview.product', 'Product')}</TableHead>
                <TableHead className="px-2 text-right">{t('inbox_ops.preview.qty', 'Qty')}</TableHead>
                <TableHead className="px-2 text-right">{t('inbox_ops.preview.price', 'Price')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lineItems.map((item, index) => {
                const productName = readText(item.productName) || readText(item.name) || '—'
                const sku = readText(item.sku)
                const kind = readText(item.kind)
                const description = readText(item.description)
                const productId = readText(item.productId)
                const resolvedProductName = readText(item.resolvedProductName)
                const variantId = readText(item.variantId)
                const unitPrice = readText(item.unitPrice)
                const catalogPrice = readText(item.catalogPrice)

                return (
                  <TableRow key={index}>
                    <TableCell className="px-2 py-2 align-top [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{productName}</span>
                        {kind && <span className="text-muted-foreground">({lineKindLabel(kind)})</span>}
                        {sku && (
                          <span className="text-muted-foreground">
                            {t('inbox_ops.preview.sku', 'SKU')}: {sku}
                          </span>
                        )}
                      </div>
                      {description && (
                        <div className="mt-1 text-muted-foreground whitespace-pre-wrap break-words">
                          {description}
                        </div>
                      )}
                      {productId && (
                        <div className="mt-1 text-muted-foreground break-all">
                          {resolvedProductName && <span>{resolvedProductName} </span>}
                          <span className="font-mono">{productId}</span>
                        </div>
                      )}
                      {variantId && (
                        <div className="mt-1 text-muted-foreground break-all">
                          <span>{t('inbox_ops.preview.variant_id', 'Variant ID')}: </span>
                          <span className="font-mono">{variantId}</span>
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="px-2 py-2 align-top text-right whitespace-nowrap tabular-nums">
                      {formatDecimal(item.quantity)}
                    </TableCell>
                    <TableCell className="px-2 py-2 align-top text-right whitespace-nowrap tabular-nums">
                      {unitPrice
                        ? `${formatDecimal(unitPrice)}${currencyCode ? ` ${currencyCode}` : ''}`
                        : catalogPrice
                          ? `${t('inbox_ops.preview.catalog_price', 'Catalog price')}: ${formatDecimal(catalogPrice)}${currencyCode ? ` ${currencyCode}` : ''}`
                          : '—'}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <PreviewField label={t('inbox_ops.preview.delivery', 'Delivery')} value={deliveryDate} />
      <PreviewField label={t('inbox_ops.preview.notes', 'Notes')} value={notes} multiline />
      </div>
    </PreviewFrame>
  )
}

function UpdateOrderPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const formatDecimal = useFormatDecimal()

  const orderNumber = readText(payload.orderNumber)
  const orderId = readText(payload.orderId)
  const quantityChanges = readRecordArray(payload.quantityChanges)
  const deliveryDateChange = readRecord(payload.deliveryDateChange)
  const newDeliveryDate = readText(deliveryDateChange?.newDate)
  const noteAdditions = readStringArray(payload.noteAdditions)

  const hasAnyContent = Boolean(
    orderNumber ||
    orderId ||
    quantityChanges.length > 0 ||
    newDeliveryDate ||
    noteAdditions.length > 0,
  )
  if (!hasAnyContent) return null

  return (
    <PreviewFrame>
      <div className="space-y-2 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.order_number', 'Order Number')} value={orderNumber} />
      <PreviewField label={t('inbox_ops.edit_dialog.order_id', 'Order ID')} value={orderId} mono />

      {quantityChanges.length > 0 && (
        <div className="overflow-x-auto">
          <Table size="compact" className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="px-2">{t('inbox_ops.edit_dialog.line_item', 'Line Item')}</TableHead>
                <TableHead className="px-2 text-right">{t('inbox_ops.edit_dialog.new_qty', 'New Qty')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {quantityChanges.map((change, index) => {
                const lineName = readText(change.lineItemName) || '—'
                const lineItemId = readText(change.lineItemId)
                return (
                  <TableRow key={index}>
                    <TableCell className="px-2 py-2 align-top [overflow-wrap:anywhere]">
                      <div className="font-medium text-foreground">{lineName}</div>
                      {lineItemId && <div className="text-muted-foreground font-mono break-all">{lineItemId}</div>}
                    </TableCell>
                    <TableCell className="px-2 py-2 align-top text-right whitespace-nowrap tabular-nums">
                      {formatDecimal(change.newQuantity)}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <PreviewField label={t('inbox_ops.edit_dialog.new_delivery_date', 'New Delivery Date')} value={newDeliveryDate} />

      {noteAdditions.length > 0 && (
        <div className="space-y-1">
          <div className="text-muted-foreground">{t('inbox_ops.edit_dialog.note_additions', 'Notes')}:</div>
          <ul className="list-disc pl-4 space-y-1 text-foreground">
            {noteAdditions.map((note, index) => (
              <li key={index} className="whitespace-pre-wrap break-words">{note}</li>
            ))}
          </ul>
        </div>
      )}
      </div>
    </PreviewFrame>
  )
}

function UpdateShipmentPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()

  const orderNumber = readText(payload.orderNumber)
  const orderId = readText(payload.orderId)
  const shipmentNumber = readText(payload.shipmentNumber)
  const shipmentId = readText(payload.shipmentId)
  const statusLabel = readText(payload.statusLabel)
  const carrierName = readText(payload.carrierName)
  const trackingNumbers = readStringArray(payload.trackingNumbers)
  const shippedAt = readText(payload.shippedAt)
  const deliveredAt = readText(payload.deliveredAt)
  const estimatedDelivery = readText(payload.estimatedDelivery)
  const notes = readText(payload.notes)

  const hasAnyContent = Boolean(
    orderNumber ||
    orderId ||
    shipmentNumber ||
    shipmentId ||
    statusLabel ||
    carrierName ||
    trackingNumbers.length > 0 ||
    shippedAt ||
    deliveredAt ||
    estimatedDelivery ||
    notes,
  )
  if (!hasAnyContent) return null

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.order_number', 'Order Number')} value={orderNumber} />
        <PreviewField label={t('inbox_ops.edit_dialog.order_id', 'Order ID')} value={orderId} mono />
        <PreviewField label={t('inbox_ops.edit_dialog.shipment_number', 'Shipment number')} value={shipmentNumber} />
        <PreviewField label={t('inbox_ops.edit_dialog.shipment_id', 'Shipment ID')} value={shipmentId} mono />
        <PreviewField label={t('inbox_ops.edit_dialog.status', 'Status')} value={statusLabel} />
        <PreviewField label={t('inbox_ops.edit_dialog.carrier', 'Carrier')} value={carrierName} />
        <PreviewField label={t('inbox_ops.edit_dialog.tracking_numbers', 'Tracking Numbers')} value={trackingNumbers.join(', ')} mono />
        <PreviewField label={t('inbox_ops.edit_dialog.shipped_at', 'Shipped At')} value={shippedAt} />
        <PreviewField label={t('inbox_ops.preview.delivered_at', 'Delivered at')} value={deliveredAt} />
        <PreviewField label={t('inbox_ops.edit_dialog.estimated_delivery', 'Estimated Delivery')} value={estimatedDelivery} />
        <PreviewField label={t('inbox_ops.edit_dialog.notes', 'Notes')} value={notes} multiline />
      </div>
    </PreviewFrame>
  )
}

function CreateContactPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const contactTypeLabel = useContactTypeLabel()

  const type = readText(payload.type)
  const name = readText(payload.name)
  const email = readText(payload.email)
  const phone = readText(payload.phone)
  const companyName = readText(payload.companyName)
  const role = readText(payload.role)

  if (!type && !name && !email && !phone && !companyName && !role) return null

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.type', 'Type')} value={type ? contactTypeLabel(type) : ''} />
        <PreviewField label={t('inbox_ops.edit_dialog.name', 'Name')} value={name} />
        <PreviewField label={t('inbox_ops.edit_dialog.email', 'Email')} value={email} />
        <PreviewField label={t('inbox_ops.edit_dialog.phone', 'Phone')} value={phone} />
        <PreviewField label={t('inbox_ops.edit_dialog.company_name', 'Company Name')} value={companyName} />
        <PreviewField label={t('inbox_ops.edit_dialog.role', 'Role')} value={role} />
      </div>
    </PreviewFrame>
  )
}

function LinkContactPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const contactTypeLabel = useContactTypeLabel()

  const contactName = firstText(payload, ['contactName', 'name', 'displayName'])
  const contactType = firstText(payload, ['contactType', 'type', 'kind', 'matchedType', 'matchedContactType'])
  const emailAddress = firstText(payload, ['emailAddress', 'email', 'contactEmail'])
  const contactId = firstText(payload, ['contactId', 'id', 'matchedId', 'matchedContactId'])

  if (!contactName && !contactType && !emailAddress && !contactId) return null

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.contact_name', 'Contact Name')} value={contactName} />
        <PreviewField label={t('inbox_ops.edit_dialog.contact_type', 'Contact Type')} value={contactType ? contactTypeLabel(contactType) : ''} />
        <PreviewField label={t('inbox_ops.edit_dialog.email', 'Email')} value={emailAddress} />
        <PreviewField label={t('inbox_ops.edit_dialog.contact_id', 'Contact ID')} value={contactId} mono />
      </div>
    </PreviewFrame>
  )
}

function LogActivityPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const contactTypeLabel = useContactTypeLabel()
  const activityTypeLabel = useActivityTypeLabel()

  const contactName = readText(payload.contactName)
  const contactType = readText(payload.contactType)
  const contactId = readText(payload.contactId)
  const activityType = readText(payload.activityType)
  const subject = readText(payload.subject)
  const body = readText(payload.body)

  if (!contactName && !contactType && !contactId && !activityType && !subject && !body) return null

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.contact_name', 'Contact Name')} value={contactName} />
        <PreviewField label={t('inbox_ops.edit_dialog.contact_type', 'Contact Type')} value={contactType ? contactTypeLabel(contactType) : ''} />
        <PreviewField label={t('inbox_ops.edit_dialog.contact_id', 'Contact ID')} value={contactId} mono />
        <PreviewField label={t('inbox_ops.edit_dialog.activity_type', 'Activity Type')} value={activityType ? activityTypeLabel(activityType) : ''} />
        <PreviewField label={t('inbox_ops.edit_dialog.subject', 'Subject')} value={subject} />
        <PreviewField label={t('inbox_ops.edit_dialog.body', 'Body')} value={body} multiline />
      </div>
    </PreviewFrame>
  )
}

function ProductPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()
  const formatDecimal = useFormatDecimal()
  const lineKindLabel = useLineKindLabel()

  const title = readText(payload.title)
  const sku = readText(payload.sku)
  const unitPrice = readText(payload.unitPrice)
  const currencyCode = readText(payload.currencyCode)
  const rawKind = readText(payload.kind)
  const description = readText(payload.description)

  if (!title && !sku && !unitPrice && !currencyCode && !rawKind && !description) return null
  const kind = rawKind || 'product'

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.preview.product_title', 'Title')} value={title} />
        <div className="flex flex-wrap gap-3">
          <PreviewField label={t('inbox_ops.preview.sku', 'SKU')} value={sku} />
          {unitPrice ? (
            <PreviewField
              label={t('inbox_ops.preview.price', 'Price')}
              value={`${formatDecimal(unitPrice)}${currencyCode ? ` ${currencyCode}` : ''}`}
            />
          ) : (
            <PreviewField label={t('inbox_ops.edit_dialog.currency', 'Currency code')} value={currencyCode} />
          )}
          <PreviewField label={t('inbox_ops.edit_dialog.kind', 'Kind')} value={lineKindLabel(kind)} />
        </div>
        <PreviewField label={t('inbox_ops.preview.description', 'Description')} value={description} multiline />
      </div>
    </PreviewFrame>
  )
}

function DraftReplyPreview({ payload }: { payload: Record<string, unknown> }) {
  const t = useT()

  const toEmail = readText(payload.to)
  const toName = readText(payload.toName)
  const replyTo = readText(payload.replyTo)
  const contactId = readText(payload.contactId)
  const subject = readText(payload.subject)
  const context = readText(payload.context)
  const body = readText(payload.body)

  if (!toEmail && !toName && !replyTo && !contactId && !subject && !context && !body) return null
  const recipient = toName && toEmail ? `${toName} <${toEmail}>` : (toName || toEmail)

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        <PreviewField label={t('inbox_ops.edit_dialog.to', 'To')} value={recipient} />
        <PreviewField label={t('inbox_ops.preview.reply_to', 'Reply-To')} value={replyTo} />
        <PreviewField label={t('inbox_ops.edit_dialog.contact_id', 'Contact ID')} value={contactId} mono />
        <PreviewField label={t('inbox_ops.edit_dialog.subject', 'Subject')} value={subject} />
        <PreviewField label={t('inbox_ops.preview.context', 'Context')} value={context} multiline />
        <PreviewField label={t('inbox_ops.edit_dialog.body', 'Body')} value={body} multiline />
      </div>
    </PreviewFrame>
  )
}

function GenericPayloadPreview({ payload }: { payload: Record<string, unknown> }) {
  const entries = Object.entries(payload).filter(([, value]) => value !== undefined && value !== null && value !== '')
  if (entries.length === 0) return null

  return (
    <PreviewFrame>
      <div className="space-y-1 text-xs [overflow-wrap:anywhere]">
        {entries.map(([key, value]) => {
          const formatted = typeof value === 'string'
            ? value
            : typeof value === 'number' || typeof value === 'boolean'
              ? String(value)
              : JSON.stringify(value)
          return <PreviewField key={key} label={key} value={formatted} multiline />
        })}
      </div>
    </PreviewFrame>
  )
}

export function ActionPayloadPreview({
  actionType,
  payload,
}: {
  actionType: string
  payload: Record<string, unknown>
}) {
  if (!payload || typeof payload !== 'object') return null

  switch (actionType) {
    case 'create_order':
    case 'create_quote':
      return <OrderPreview payload={payload} />
    case 'update_order':
      return <UpdateOrderPreview payload={payload} />
    case 'update_shipment':
      return <UpdateShipmentPreview payload={payload} />
    case 'create_contact':
      return <CreateContactPreview payload={payload} />
    case 'link_contact':
      return <LinkContactPreview payload={payload} />
    case 'log_activity':
      return <LogActivityPreview payload={payload} />
    case 'create_product':
      return <ProductPreview payload={payload} />
    case 'draft_reply':
      return <DraftReplyPreview payload={payload} />
    default:
      return <GenericPayloadPreview payload={payload} />
  }
}
