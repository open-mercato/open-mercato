"use client"

import * as React from 'react'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import {
  DEFAULT_CARRIER_SHIPMENTS_PAGE_SIZE,
  formatCarrierProviderName,
  type CarrierShipmentSummary,
} from '../lib/shipment-history'
import { fetchCarrierShipments } from '../lib/shipment-wizard/hooks/shipmentApi'
import ShippingStatusBadgeWidget from '../widgets/injection/tracking-status-badge/widget.client'

export type CarrierShipmentsSectionProps = {
  orderId: string
  organizationId?: string | null
  tenantId?: string | null
  pageSize?: number
}

export function CarrierShipmentsSection({
  orderId,
  organizationId,
  tenantId,
  pageSize = DEFAULT_CARRIER_SHIPMENTS_PAGE_SIZE,
}: CarrierShipmentsSectionProps) {
  const t = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const [page, setPage] = React.useState(1)
  const [items, setItems] = React.useState<CarrierShipmentSummary[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(0)
  const [isLoading, setIsLoading] = React.useState(true)
  const [hasLoaded, setHasLoaded] = React.useState(false)
  const [hasError, setHasError] = React.useState(false)
  const [retryToken, setRetryToken] = React.useState(0)
  const requestIdRef = React.useRef(0)

  React.useEffect(() => {
    setPage(1)
    setItems([])
    setTotal(0)
    setTotalPages(0)
    setHasLoaded(false)
    setHasError(false)
  }, [orderId, organizationId, tenantId, scopeVersion])

  React.useEffect(() => {
    const requestId = ++requestIdRef.current
    const controller = new AbortController()
    setIsLoading(true)
    setHasError(false)

    void fetchCarrierShipments({
      orderId,
      page,
      pageSize,
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted || requestId !== requestIdRef.current) return
      if (result.ok) {
        setItems(result.items)
        setTotal(result.total)
        setTotalPages(result.totalPages)
        setHasLoaded(true)
        setHasError(false)
      } else if (!result.aborted) {
        setHasError(true)
      }
      setIsLoading(false)
    })

    return () => {
      controller.abort()
    }
  }, [orderId, organizationId, tenantId, scopeVersion, page, pageSize, retryToken])

  const columns = React.useMemo<DataTableProps<CarrierShipmentSummary>['columns']>(
    () => [
      {
        accessorKey: 'providerKey',
        header: t('shipping_carriers.history.carrier', 'Carrier'),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="capitalize">
            {formatCarrierProviderName(row.original.providerKey)}
          </span>
        ),
      },
      {
        accessorKey: 'trackingNumber',
        header: t('shipping_carriers.history.tracking', 'Tracking number'),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="block max-w-xs break-all font-mono text-sm">
            {row.original.trackingNumber}
          </span>
        ),
      },
      {
        accessorKey: 'status',
        header: t('shipping_carriers.column.shippingStatus', 'Shipping status'),
        enableSorting: false,
        cell: ({ row }) => <ShippingStatusBadgeWidget status={row.original.status} />,
      },
      {
        accessorKey: 'createdAt',
        header: t('shipping_carriers.history.created', 'Created'),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-sm text-muted-foreground">
            {formatDisplayDateTime(row.original.createdAt, locale) ?? row.original.createdAt}
          </span>
        ),
      },
    ],
    [locale, t],
  )

  const handleRetry = React.useCallback(() => {
    setRetryToken((current) => current + 1)
  }, [])

  return (
    <section className="space-y-3" data-testid="carrier-shipments-section">
      <SectionHeader
        title={t('shipping_carriers.history.title', 'Carrier shipments')}
        count={hasLoaded ? total : undefined}
      />

      {isLoading && !hasLoaded ? (
        <LoadingMessage label={t('shipping_carriers.history.loading', 'Loading carrier shipments…')} />
      ) : hasError ? (
        <div className="space-y-3">
          <ErrorMessage label={t('shipping_carriers.history.loadFailed', 'Could not load carrier shipments.')} />
          <Button type="button" variant="outline" size="sm" onClick={handleRetry}>
            {t('shipping_carriers.history.retry', 'Retry')}
          </Button>
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <DataTable<CarrierShipmentSummary>
            columns={columns}
            data={items}
            isLoading={isLoading}
            stickyFirstColumn
            showQueryTime={false}
            emptyState={
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t('shipping_carriers.history.empty', 'No carrier shipments for this order.')}
              </p>
            }
            pagination={
              total > 0
                ? {
                    page,
                    pageSize,
                    total,
                    totalPages: Math.max(1, totalPages),
                    onPageChange: setPage,
                  }
                : undefined
            }
          />
        </div>
      )}
    </section>
  )
}
