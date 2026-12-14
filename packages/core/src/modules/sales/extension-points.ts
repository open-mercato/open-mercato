import { dataTableExtensionHost, defineModuleExtensionPoints, injectionExtensionHost } from '@open-mercato/shared/modules/widgets/extension-points'
import { defineReportEmbedHosts } from '@open-mercato/shared/modules/reports/embed-hosts'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'sales',
  hosts: {
    ordersTable: dataTableExtensionHost({ tableId: 'sales.orders', source: 'components/documents/SalesDocumentsTable.tsx' }),
    quotesTable: dataTableExtensionHost({ tableId: 'sales.quotes', source: 'components/documents/SalesDocumentsTable.tsx' }),
    paymentsTable: dataTableExtensionHost({ tableId: 'sales.payments', source: 'components/documents/PaymentsSection.tsx' }),
    orderItemColumns: injectionExtensionHost({
      family: 'detail',
      spotId: 'data-table:sales.order.items:columns',
      supported: ['column-widget'],
      source: 'components/documents/ItemsSection.tsx',
    }),
    orderShipping: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:sales.order:shipping',
      supported: ['render-widget'],
      source: 'backend/sales/documents/[id]/page.tsx',
    }),
    documentStageBar: injectionExtensionHost({
      family: 'detail',
      pattern: 'detail:sales.{kind}:stage-bar',
      parameters: {
        kind: { source: 'SalesDocumentExtensionContext.kind', pattern: '^(order|quote)$' },
      },
      supported: ['render-widget'],
      source: ['components/documents/SalesDocumentExtensionSpot.tsx', 'backend/sales/documents/[id]/page.tsx'],
      contextContract: 'SalesDocumentExtensionContext: kind, documentId, record, formId, resourceKind, resourceId, retryLastMutation, organizationId, tenantId',
      dataContract: 'Current sales order or quote record; onDataChange updates the in-page record only',
      scopeContract: 'organizationId and tenantId from the loaded, server-scoped document; widget writes must enforce their own authorization',
      runtimeContract: 'Rendered below the document header; no native stage transition or mutation lifecycle is added',
    }),
    documentClosure: injectionExtensionHost({
      family: 'detail',
      pattern: 'detail:sales.{kind}:closure',
      parameters: {
        kind: { source: 'SalesDocumentExtensionContext.kind', pattern: '^(order|quote)$' },
      },
      supported: ['render-widget'],
      source: ['components/documents/SalesDocumentExtensionSpot.tsx', 'backend/sales/documents/[id]/page.tsx'],
      contextContract: 'SalesDocumentExtensionContext: kind, documentId, record, formId, resourceKind, resourceId, retryLastMutation, organizationId, tenantId',
      dataContract: 'Current sales order or quote record; onDataChange updates the in-page record only',
      scopeContract: 'organizationId and tenantId from the loaded, server-scoped document; widget writes must enforce their own authorization',
      runtimeContract: 'Rendered below document details for closure extensions; no native closure dialog or mutation lifecycle is added',
    }),
    documentDetail: injectionExtensionHost({
      family: 'detail',
      pattern: 'sales.document.detail.{kind}:{surface}',
      parameters: {
        kind: { source: 'SalesDocumentKind', pattern: '^(order|quote)$' },
        surface: { source: 'host declaration', pattern: '^(tabs|details)$' },
      },
      supported: ['render-widget'],
      source: 'backend/sales/documents/[id]/page.tsx',
    }),
  },
})

const salesDocumentFields = [
  { path: 'customerEntityId', labelKey: 'reports.embedSpots.fields.customerId', label: 'Customer ID', kind: 'fk', target: 'customers.entities' },
  { path: 'channelId', labelKey: 'reports.embedSpots.fields.channelId', label: 'Sales channel ID', kind: 'fk' },
  { path: 'status', labelKey: 'reports.embedSpots.fields.status', label: 'Status', kind: 'text' },
  { path: 'currencyCode', labelKey: 'reports.embedSpots.fields.currencyCode', label: 'Currency', kind: 'text' },
  { path: 'customerReference', labelKey: 'reports.embedSpots.fields.customerReference', label: 'Customer reference', kind: 'text' },
  { path: 'contactEmail', labelKey: 'reports.embedSpots.fields.contactEmail', label: 'Contact email', kind: 'text' },
  { path: 'customFields.*', labelKey: 'reports.embedSpots.fields.customField', label: 'Custom field', kind: 'custom_field' },
] as const

const documentSpot = (kind: 'order' | 'quote', surface: 'details') =>
  extensionPoints.hosts.documentDetail.pattern.replace('{kind}', kind).replace('{surface}', surface)

/**
 * Sales documents that can host report / dashboard embeds (reports spec
 * `2026-12-02-reports-record-page-embeds.md`). Embeds render below the
 * document Details section (`sales.document.detail.{kind}:details`); `spotId`
 * is only the identity key stored on embeds.
 */
export const reportEmbedHosts = defineReportEmbedHosts([
  {
    spotId: 'detail:sales.order:after-header',
    hostEntityId: 'sales.order',
    entityId: 'sales:sales_order',
    labelKey: 'reports.embedSpots.salesOrder',
    label: 'Sales — order',
    placements: { bottom: documentSpot('order', 'details') },
    sampleListPath: '/api/sales/orders?pageSize=10',
    sampleDetailPath: '/api/sales/orders?id={id}&page=1&pageSize=1',
    sampleDetailShape: 'list-item',
    displayNamePath: 'orderNumber',
    bindableFields: [
      { path: 'id', labelKey: 'reports.embedSpots.fields.orderId', label: 'Order ID', kind: 'id', target: 'sales.orders' },
      { path: 'orderNumber', labelKey: 'reports.embedSpots.fields.orderNumber', label: 'Order number', kind: 'text' },
      ...salesDocumentFields,
    ],
  },
  {
    spotId: 'detail:sales.quote:after-header',
    hostEntityId: 'sales.quote',
    entityId: 'sales:sales_quote',
    labelKey: 'reports.embedSpots.salesQuote',
    label: 'Sales — quote',
    placements: { bottom: documentSpot('quote', 'details') },
    sampleListPath: '/api/sales/quotes?pageSize=10',
    sampleDetailPath: '/api/sales/quotes?id={id}&page=1&pageSize=1',
    sampleDetailShape: 'list-item',
    displayNamePath: 'quoteNumber',
    bindableFields: [
      { path: 'id', labelKey: 'reports.embedSpots.fields.quoteId', label: 'Quote ID', kind: 'id', target: 'sales.quotes' },
      { path: 'quoteNumber', labelKey: 'reports.embedSpots.fields.quoteNumber', label: 'Quote number', kind: 'text' },
      ...salesDocumentFields,
    ],
  },
])

export default extensionPoints
