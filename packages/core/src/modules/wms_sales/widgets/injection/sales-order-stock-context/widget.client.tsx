'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { RefreshCw, ShieldOff } from 'lucide-react'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  StatusBadge,
  type StatusMap,
} from '@open-mercato/ui/primitives/status-badge'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useWmsInventoryMutationAccess } from '@open-mercato/core/modules/wms/components/backend/useWmsInventoryMutationAccess'
import { loadWarehouseOptions } from '@open-mercato/core/modules/wms/components/backend/wmsLookupLoaders'
import {
  resolveCatalogVariantLabel,
  resolveWarehouseLabel,
} from '@open-mercato/core/modules/wms/components/backend/inventoryMutationLoaders'
import { ReleaseReservationDialog } from '@open-mercato/core/modules/wms/components/backend/ReleaseReservationDialog'
import { emitSalesDocumentDataRefresh } from '@open-mercato/core/modules/sales/lib/frontend/documentDataEvents'

type ReservationStatus =
  | 'unreserved'
  | 'partially_reserved'
  | 'fully_reserved'

type WarehouseAssignment = {
  warehouseId: string
  warehouseName: string | null
}

type RerunResult = { status?: ReservationStatus; unitMismatch?: boolean }

type SalesOrderWmsPayload = {
  assignedWarehouseId?: string | null
  assignedWarehouseName?: string | null
  isExplicitlyAssigned?: boolean
  stockSummary?: Array<{
    catalogVariantId?: string
    available?: string
    reserved?: string
    excess?: string
    unitMismatch?: boolean
  }>
  reservationSummary?: {
    status?: ReservationStatus
    reservationIds?: string[]
    reservations?: Array<{
      id?: string
      reservationLabel?: string
      catalogVariantId?: string
      warehouseId?: string | null
      warehouseName?: string | null
      quantity?: string
      variantName?: string | null
      variantSku?: string | null
    }>
  }
}

export type SalesOrderRecord = Record<string, unknown> & {
  id?: string
  status?: string | null
  organizationId?: string | null
  organization_id?: string | null
  tenantId?: string | null
  tenant_id?: string | null
  _wms?: SalesOrderWmsPayload
}

const reservationStatusMap: StatusMap<ReservationStatus> = {
  unreserved: 'neutral',
  partially_reserved: 'warning',
  fully_reserved: 'success',
}

function formatQuantity(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toString()
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
  }
  return '0'
}

function isClosedOrder(data: SalesOrderRecord | undefined): boolean {
  return [data?.status, data?.fulfillmentStatus, data?.fulfillment_status].some(
    (status) => typeof status === 'string' && ['canceled', 'cancelled', 'fulfilled'].includes(status.trim().toLowerCase()),
  )
}

function resolveOrderId(data: SalesOrderRecord | undefined): string | null {
  return typeof data?.id === 'string' && data.id.length > 0 ? data.id : null
}

export default function SalesOrderStockContextWidget(
  props: InjectionWidgetComponentProps<unknown, SalesOrderRecord>,
) {
  const { data } = props
  const t = useT()
  const router = useRouter()
  const { organizationId: selectedOrganizationId } = useOrganizationScopeDetail()
  const organizationId = data?.organizationId ?? data?.organization_id
  const tenantId = data?.tenantId ?? data?.tenant_id
  const access = useWmsInventoryMutationAccess()
  const orderId = resolveOrderId(data)
  const wms = data?._wms
  const assignmentPath = orderId ? `/api/wms/sales-orders/${orderId}/warehouse-assignment` : null
  const mutationScope = JSON.stringify([orderId, organizationId, tenantId])
  const mutationScopeRef = React.useRef(mutationScope)
  mutationScopeRef.current = mutationScope
  const scopedAssignmentPath = wms && assignmentPath && organizationId && organizationId !== selectedOrganizationId
    ? `${assignmentPath}?${new URLSearchParams({ organizationId })}`
    : null
  const [selectedWarehouseId, setSelectedWarehouseId] = React.useState<string | null>(null)
  const [scopedAssignment, setScopedAssignment] = React.useState<({
    path: string
  } & (
    | { status: 'loaded'; assignment: WarehouseAssignment | null; canManageAssignment: boolean }
    | { status: 'error' }
  )) | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [rerunning, setRerunning] = React.useState(false)
  const [variantLabels, setVariantLabels] = React.useState<Map<string, string>>(new Map())
  const [releaseReservationId, setReleaseReservationId] = React.useState<string | null>(null)

  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'wms-sales-order-warehouse-assignment',
  })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )

  React.useEffect(() => {
    if (!scopedAssignmentPath) return
    const controller = new AbortController()
    const reportLoadError = () => {
      if (!controller.signal.aborted) setScopedAssignment({ path: scopedAssignmentPath, status: 'error' })
    }
    void apiCall<{ assignment: WarehouseAssignment | null; canManageAssignment?: boolean }>(scopedAssignmentPath, {
      signal: controller.signal,
    }).then((response) => {
      if (controller.signal.aborted) return
      if (!response.ok || response.result?.assignment === undefined) {
        reportLoadError()
        return
      }
      setScopedAssignment({
        path: scopedAssignmentPath,
        status: 'loaded',
        assignment: response.result.assignment,
        canManageAssignment: response.result.canManageAssignment === true,
      })
    }, reportLoadError)
    return () => controller.abort()
  }, [scopedAssignmentPath])

  const currentScopedAssignment = scopedAssignment?.path === scopedAssignmentPath ? scopedAssignment : null
  const scopedWarehouse = currentScopedAssignment?.status === 'loaded' ? currentScopedAssignment.assignment : null
  const assignedWarehouseId = scopedAssignmentPath ? scopedWarehouse?.warehouseId : wms?.assignedWarehouseId
  const assignedWarehouseName = scopedAssignmentPath ? scopedWarehouse?.warehouseName : wms?.assignedWarehouseName
  const isExplicitlyAssigned = scopedAssignmentPath ? !!scopedWarehouse : wms?.isExplicitlyAssigned

  React.useEffect(() => {
    setSelectedWarehouseId(isExplicitlyAssigned ? assignedWarehouseId ?? null : null)
  }, [assignedWarehouseId, isExplicitlyAssigned])

  const stockSummary = React.useMemo(
    () => (Array.isArray(wms?.stockSummary) ? wms.stockSummary : []),
    [wms?.stockSummary],
  )

  const activeReservations = React.useMemo(() => {
    const enriched = Array.isArray(wms?.reservationSummary?.reservations)
      ? (wms.reservationSummary?.reservations ?? [])
      : []
    const fromEnriched = enriched
      .map((item) => {
        const id = typeof item?.id === 'string' ? item.id : null
        if (!id) return null
        const reservationLabel =
          typeof item.reservationLabel === 'string' && item.reservationLabel.trim().length > 0
            ? item.reservationLabel.trim()
            : id
        return {
          id,
          reservationLabel,
          warehouse_name: item.warehouseName ?? null,
          variant_name: item.variantName ?? null,
          variant_sku: item.variantSku ?? null,
          quantity: item.quantity ?? null,
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
    if (fromEnriched.length > 0) return fromEnriched

    const ids = Array.isArray(wms?.reservationSummary?.reservationIds)
      ? (wms.reservationSummary?.reservationIds ?? [])
      : []
    return ids
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .map((id) => ({
        id,
        reservationLabel: id,
        warehouse_name: null,
        variant_name: null,
        variant_sku: null,
        quantity: null,
      }))
  }, [wms?.reservationSummary?.reservationIds, wms?.reservationSummary?.reservations])

  const releaseReservation = React.useMemo(() => {
    if (!releaseReservationId) return null
    const match = activeReservations.find((item) => item.id === releaseReservationId)
    return match ?? { id: releaseReservationId }
  }, [activeReservations, releaseReservationId])

  React.useEffect(() => {
    const variantIds = stockSummary
      .map((item) => item.catalogVariantId)
      .filter((id): id is string => !!id)
    if (variantIds.length === 0) return
    void (async () => {
      const entries = await Promise.all(
        variantIds.map(async (id) => {
          const label = await resolveCatalogVariantLabel(id)
          return [id, label ?? id] as const
        }),
      )
      setVariantLabels(new Map(entries))
    })()
  }, [stockSummary])

  const scopedCanManage = currentScopedAssignment?.status === 'loaded' && currentScopedAssignment.canManageAssignment
  const canManageAssignment = access.canRelease && !!orderId && !!organizationId && !!tenantId &&
    (!scopedAssignmentPath || scopedCanManage)
  const assignedLabel =
    assignedWarehouseName ||
    (isExplicitlyAssigned ? assignedWarehouseId : null) ||
    t('wms.widgets.sales.stockContext.unassigned', 'Not assigned')

  const warehouseSeedOptions = React.useMemo(() => {
    if (!assignedWarehouseId) return []
    const label = assignedWarehouseName?.trim() || (scopedAssignmentPath ? null : assignedWarehouseId)
    return label ? [{ value: assignedWarehouseId, label }] : []
  }, [assignedWarehouseId, assignedWarehouseName, scopedAssignmentPath])

  const loadWarehouseSuggestions = React.useCallback(
    (query?: string) => loadWarehouseOptions(query, organizationId),
    [organizationId],
  )

  const resolveWarehouseComboboxLabel = React.useCallback(async (value: string) => {
    if (assignedWarehouseId === value && assignedWarehouseName?.trim()) {
      return assignedWarehouseName.trim()
    }
    const label = await resolveWarehouseLabel(value)
    return label ?? value
  }, [assignedWarehouseId, assignedWarehouseName])

  const persistAssignment = React.useCallback(
    async (warehouseId: string | null) => {
      if (!assignmentPath || !orderId || !organizationId || !tenantId) return
      setSaving(true)
      try {
        const mutationPayload = {
          organizationId,
          tenantId,
          warehouseId,
        }
        await runMutation({
          operation: async () => {
            if (warehouseId) {
              const response = await apiCall<{ ok?: boolean }>(
                assignmentPath,
                {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(mutationPayload),
                },
              )
              if (!response.ok) await raiseCrudError(response.response)
            } else {
              const response = await apiCall<{ ok?: boolean }>(
                assignmentPath,
                {
                  method: 'DELETE',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    organizationId,
                    tenantId,
                  }),
                },
              )
              if (!response.ok) await raiseCrudError(response.response)
            }
          },
          context: mutationContext,
          mutationPayload,
          isCurrent: () => mutationScopeRef.current === mutationScope,
          onSuccess: () => {
            if (scopedAssignmentPath) {
              setScopedAssignment({
                path: scopedAssignmentPath,
                status: 'loaded',
                canManageAssignment: true,
                assignment: warehouseId ? { warehouseId, warehouseName: null } : null,
              })
            }
            emitSalesDocumentDataRefresh({ documentId: orderId, kind: 'order' })
            router.refresh()
            flash(
              warehouseId
                ? t(
                    'wms.widgets.sales.stockContext.assignSuccess',
                    'Warehouse assignment saved.',
                  )
                : t(
                    'wms.widgets.sales.stockContext.unassignSuccess',
                    'Warehouse assignment cleared.',
                  ),
              'success',
            )
          },
        })
      } catch {
        setSelectedWarehouseId(isExplicitlyAssigned ? assignedWarehouseId ?? null : null)
        flash(
          t(
            'wms.widgets.sales.stockContext.assignError',
            'Could not update warehouse assignment.',
          ),
          'error',
        )
      } finally {
        setSaving(false)
      }
    },
    [assignedWarehouseId, assignmentPath, isExplicitlyAssigned, mutationContext, mutationScope, orderId, organizationId, router, runMutation, scopedAssignmentPath, t, tenantId],
  )

  const handleRerunReservation = React.useCallback(async () => {
    if (!orderId || !organizationId || !tenantId) return
    setRerunning(true)
    let busy = false
    try {
      const mutationPayload = { organizationId, tenantId }
      let outcome: RerunResult | null = null
      await runMutation({
        operation: async () => {
          const response = await apiCall<RerunResult>(
            `/api/wms/sales-orders/${orderId}/re-run-reservation`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(mutationPayload),
            },
          )
          busy = response.status === 503
          if (!response.ok) await raiseCrudError(response.response)
          outcome = response.result ?? null
        },
        context: mutationContext,
        mutationPayload,
        isCurrent: () => mutationScopeRef.current === mutationScope,
        onSuccess: () => {
          emitSalesDocumentDataRefresh({ documentId: orderId, kind: 'order' })
          router.refresh()
          if (outcome?.unitMismatch) {
            flash(t('wms_sales.stock.unitMismatch', 'Check the conversion to the warehouse stock unit.'), 'warning')
            return
          }
          if (outcome?.status) {
            flash(
              t(`wms.widgets.sales.stockContext.status.${outcome.status}`, outcome.status),
              outcome.status === 'fully_reserved' ? 'success' : 'warning',
            )
            return
          }
          flash(
            t(
              'wms.widgets.sales.stockContext.rerunSuccess',
              'Reservation re-run triggered. Stock context will refresh shortly.',
            ),
            'success',
          )
        },
      })
    } catch {
      flash(
        busy
          ? t('wms_sales.errors.reservationBusy', 'Inventory is busy. Please retry the reservation.')
          : t('wms.widgets.sales.stockContext.rerunError', 'Could not re-run reservation.'),
        'error',
      )
    } finally {
      setRerunning(false)
    }
  }, [mutationContext, mutationScope, orderId, organizationId, router, runMutation, t, tenantId])

  if (!wms) return null

  const reservationStatus = wms.reservationSummary?.status ?? 'unreserved'

  return (
    <div className="rounded-lg border bg-card px-4 py-3 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <p className="text-sm font-medium">
            {t(
              'wms.widgets.sales.stockContext.title',
              'WMS stock context',
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(
              'wms.widgets.sales.stockContext.description',
              'Live reservation and availability summary for this sales order.',
            )}
          </p>
        </div>
        <StatusBadge
          variant={reservationStatusMap[reservationStatus]}
          dot
        >
          {t(
            `wms.widgets.sales.stockContext.status.${reservationStatus}`,
            reservationStatus,
          )}
        </StatusBadge>
      </div>

      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="space-y-2 sm:col-span-2">
          <dt className="text-xs text-muted-foreground">
            {t(
              'wms.widgets.sales.stockContext.assignedWarehouse',
              'Assigned warehouse',
            )}
          </dt>
          <dd>
            {currentScopedAssignment?.status === 'error' ? (
              <ErrorMessage label={t('wms.errors.internalServerError', 'Internal server error')} />
            ) : canManageAssignment ? (
              <ComboboxInput
                value={selectedWarehouseId ?? ''}
                onChange={(value) => {
                  const nextValue = value.trim().length > 0 ? value : null
                  setSelectedWarehouseId(nextValue)
                  void persistAssignment(nextValue)
                }}
                seedOptions={warehouseSeedOptions}
                resolveLabel={resolveWarehouseComboboxLabel}
                loadSuggestions={loadWarehouseSuggestions}
                placeholder={t(
                  'wms.widgets.sales.stockContext.warehousePlaceholder',
                  'Select a warehouse',
                )}
                allowCustomValues={false}
                clearable={!!selectedWarehouseId}
                disabled={saving || (!!scopedAssignmentPath && !currentScopedAssignment)}
              />
            ) : (
              <span className="font-medium">{assignedLabel}</span>
            )}
          </dd>
          {isExplicitlyAssigned ? (
            <p className="text-xs text-muted-foreground">
              {t(
                'wms.widgets.sales.stockContext.explicitAssignmentHint',
                'Explicit assignment overrides reservation-derived warehouse context.',
              )}
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <dt className="text-xs text-muted-foreground">
            {t(
              'wms.widgets.sales.stockContext.reservationCount',
              'Reservation records',
            )}
          </dt>
          <dd className="font-medium">{activeReservations.length}</dd>
        </div>
      </dl>

      {stockSummary.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t(
              'wms.widgets.sales.stockContext.linesTitle',
              'Variant availability',
            )}
          </p>
          <div className="space-y-2">
            {stockSummary.map((item) => {
              const id = item.catalogVariantId ?? 'unknown'
              const label = variantLabels.get(id) ?? id
              return (
                <div
                  key={id}
                  className="rounded-md border border-border/70 bg-background px-3 py-2"
                >
                  <p className="text-sm font-medium">{label}</p>
                  <div className="mt-1 flex flex-wrap gap-4 text-xs text-muted-foreground">
                    <span>
                      {t(
                        'wms.widgets.sales.stockContext.available',
                        'Available',
                      )}
                      {': '}
                      {formatQuantity(item.available)}
                    </span>
                    <span>
                      {t(
                        'wms.widgets.sales.stockContext.reserved',
                        'Reserved',
                      )}
                      {': '}
                      {formatQuantity(item.reserved)}
                    </span>
                    {item.excess ? (
                      <span className="text-status-warning-text">
                        {t('wms_sales.stock.excess', 'Excess held for this order')} {formatQuantity(item.excess)}
                      </span>
                    ) : null}
                  </div>
                  {item.unitMismatch ? (
                    <Alert className="mt-2" status="warning" size="xs">
                      {t('wms_sales.stock.unitMismatch', 'Check the conversion to the warehouse stock unit.')}
                    </Alert>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t(
            'wms.widgets.sales.stockContext.empty',
            'No WMS stock summary is available for this order yet.',
          )}
        </p>
      )}

      {access.canRelease && activeReservations.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t(
              'wms.widgets.sales.stockContext.reservationsTitle',
              'Active reservations',
            )}
          </p>
          <div className="space-y-1">
            {activeReservations.map((reservation) => (
              <div
                key={reservation.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-3 py-1.5"
              >
                <span className="text-xs text-foreground truncate" title={reservation.reservationLabel}>
                  {reservation.reservationLabel}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs text-status-error-text hover:text-status-error-text"
                  onClick={() => setReleaseReservationId(reservation.id)}
                >
                  <ShieldOff className="size-3 mr-1" />
                  {t('wms.widgets.sales.stockContext.releaseBtn', 'Release')}
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {reservationStatus !== 'fully_reserved' && canManageAssignment && !isClosedOrder(data) ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={rerunning}
            onClick={() => void handleRerunReservation()}
          >
            <RefreshCw className={`size-3 mr-1.5 ${rerunning ? 'animate-spin' : ''}`} />
            {t(
              'wms.widgets.sales.stockContext.actions.rerunReservation',
              'Re-run reservation',
            )}
          </Button>
        ) : null}
        <Button asChild variant="outline" size="sm">
          <Link href="/backend/wms/inventory">
            {t(
              'wms.widgets.sales.stockContext.actions.inventory',
              'Open inventory console',
            )}
          </Link>
        </Button>
        <Button asChild variant="outline" size="sm">
          <Link href="/backend/wms/reservations">
            {t(
              'wms.widgets.sales.stockContext.actions.reservations',
              'Open reservations',
            )}
          </Link>
        </Button>
      </div>

      {access.canRelease ? (
        <ReleaseReservationDialog
          open={releaseReservationId !== null}
          onOpenChange={(open) => {
            if (!open) setReleaseReservationId(null)
          }}
          access={access}
          reservation={releaseReservation}
          onSuccess={() => {
            setReleaseReservationId(null)
            if (orderId) {
              emitSalesDocumentDataRefresh({ documentId: orderId, kind: 'order' })
            }
            router.refresh()
          }}
        />
      ) : null}
    </div>
  )
}
