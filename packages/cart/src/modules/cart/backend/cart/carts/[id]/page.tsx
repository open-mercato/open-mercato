"use client"

import * as React from 'react'
import Link from 'next/link'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { ErrorMessage, LoadingMessage, RecordNotFoundState, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { extensionPoints } from '@open-mercato/cart/modules/cart/extension-points'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import {
  CART_APPROVAL_STATUS_LABELS,
  CART_APPROVAL_STATUS_VARIANTS,
  CART_CHANNEL_LABELS,
  CART_KIND_LABELS,
  CART_MERGE_ACTOR_LABELS,
  CART_MERGE_STRATEGY_LABELS,
  CART_STATUS_LABELS,
  CART_STATUS_VARIANTS,
  approvalBadgeState,
  cartCustomerText,
  formatCartQuantity,
  isCartApprovalStatus,
  pickExactAmount,
  resolveCartCustomerLabel,
  translateCartEnum,
} from '@open-mercato/cart/modules/cart/components/adminCartDisplay'

const MANAGE_FEATURE = 'cart.carts.manage'
const PROPOSALS_VIEW_FEATURE = 'cart.proposals.view'
const REPRICE_CONTEXT_ID = 'cart-admin-detail:reprice'
const REPRICEABLE_STATUSES = new Set(['active', 'abandoned'])

export type CartLineRow = {
  id: string
  name: string
  sku?: string | null
  quantity: string
  lineTotals?: Record<string, unknown> | null
  unitPriceOverride?: { amount: string; currencyCode: string; basis: string } | null
}

export type CartApproval = {
  id: string
  status: string
  amountGross: string
  currencyCode: string
  qualifies?: boolean
} | null

export type CartApprovalRequest = {
  requestable: boolean
  notRequestableReason: 'company_required' | null
} | null

export type MergeLogRow = {
  id: string
  strategy: string
  createdAt: string
  mergedByActorType: string
  proposalCartId: string | null
}

export type WarningRow = { code: string; lineId?: string; message: string }

export type CartAdminDetail = {
  id: string
  updatedAt: string
  status: string
  kind: string
  channel: string
  currencyCode: string
  storeId?: string | null
  customerId: string | null
  customerUserId?: string | null
  customerName: string | null
  email: string | null
  note: string | null
  requiresApproval: boolean
  awaitingApprovalSince?: string | null
  approvalRequest?: CartApprovalRequest
  proposedToCartId?: string | null
  lines: CartLineRow[]
  totals?: Record<string, unknown> | null
  expiresAt?: string | null
}

export type CartAdminDetailResponse = {
  cart: CartAdminDetail
  approval: CartApproval
  mergeLogEntries: MergeLogRow[]
  warnings?: WarningRow[]
}

type CartRepriceResponse = {
  warnings?: WarningRow[]
}

export type CartDetailInjectionContext = {
  cartId: string
  resourceKind: 'cart.cart'
  resourceId: string
  cart: CartAdminDetail
  approval: CartApproval
  mergeLogEntries: MergeLogRow[]
  reload: () => void
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'notFound' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: CartAdminDetailResponse }

function readServerError(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const message = (value as { error?: unknown }).error
  return typeof message === 'string' && message.trim().length > 0 ? message.trim() : null
}

function mergeCartWarnings(loaded: WarningRow[], fromReprice: WarningRow[]): WarningRow[] {
  const seen = new Set<string>()
  return [...loaded, ...fromReprice].filter((warning) => {
    const key = `${warning.code}|${warning.lineId ?? ''}|${warning.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function DetailField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="break-words text-sm text-foreground">{children}</div>
    </div>
  )
}

export default function CartAdminDetailPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const cartId = params?.id ?? ''
  const activeCartId = React.useRef<string | null>(cartId)
  activeCartId.current = cartId
  React.useEffect(() => () => { activeCartId.current = null }, [])
  const { payload: backendChromePayload, isReady: backendChromeReady } = useBackendChrome()
  const canManage = backendChromeReady && hasFeature(backendChromePayload?.grantedFeatures, MANAGE_FEATURE)
  const canViewProposals = backendChromeReady && hasFeature(backendChromePayload?.grantedFeatures, PROPOSALS_VIEW_FEATURE)

  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = React.useState(0)
  const [isRepricing, setIsRepricing] = React.useState(false)
  const [repriceWarnings, setRepriceWarnings] = React.useState<WarningRow[]>([])
  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])

  React.useEffect(() => {
    setState({ kind: 'loading' })
    setRepriceWarnings([])
  }, [cartId])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      if (!cartId) {
        setState({ kind: 'notFound' })
        return
      }
      try {
        const call = await apiCall<CartAdminDetailResponse>(`/api/cart/carts/${encodeURIComponent(cartId)}`)
        if (cancelled) return
        if (call.status === 404) {
          setState({ kind: 'notFound' })
          return
        }
        if (!call.ok || !call.result?.cart) {
          const serverMessage = call.status === 403 ? readServerError(call.result) : null
          setState({ kind: 'error', message: serverMessage ?? t('cart.admin.detail.errors.load', 'Failed to load the cart.') })
          return
        }
        setState({ kind: 'ready', data: call.result })
      } catch (error) {
        if (cancelled) return
        const forbiddenMessage = error instanceof Error && 'status' in error && error.status === 403 ? error.message : null
        setState({ kind: 'error', message: forbiddenMessage ?? t('cart.admin.detail.errors.load', 'Failed to load the cart.') })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [cartId, reloadToken, t])

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: REPRICE_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const readyCart = state.kind === 'ready' ? state.data.cart : null

  const injectionContext = React.useMemo<CartDetailInjectionContext | null>(() => {
    if (state.kind !== 'ready' || state.data.cart.id.toLowerCase() !== cartId.toLowerCase()) return null
    const { cart, approval, mergeLogEntries } = state.data
    return {
      cartId: cart.id,
      resourceKind: 'cart.cart',
      resourceId: cart.id,
      cart,
      approval,
      mergeLogEntries,
      reload,
    }
  }, [cartId, reload, state])

  const handleReprice = React.useCallback(async () => {
    if (!readyCart || isRepricing) return
    setIsRepricing(true)
    try {
      let returnedWarnings: WarningRow[] = []
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(readyCart.updatedAt), () =>
            apiCallOrThrow<CartRepriceResponse>(`/api/cart/carts/${encodeURIComponent(readyCart.id)}/reprice`, {
              method: 'POST',
              body: '{}',
            }),
          )
          returnedWarnings = Array.isArray(call.result?.warnings) ? call.result.warnings : []
          return call
        },
        context: {
          formId: REPRICE_CONTEXT_ID,
          resourceKind: 'cart.cart',
          resourceId: readyCart.id,
          retryLastMutation,
        },
        mutationPayload: {},
        isCurrent: () => activeCartId.current === readyCart.id,
        onSuccess: () => {
          setRepriceWarnings(returnedWarnings)
          flash(
            returnedWarnings.length > 0
              ? t('cart.admin.detail.flash.repricedWithWarnings', 'Cart re-priced. Check the warnings.')
              : t('cart.admin.detail.flash.repriced', 'Cart re-priced.'),
            returnedWarnings.length > 0 ? 'warning' : 'success',
          )
          reload()
        },
      })
    } catch (error) {
      if (activeCartId.current !== readyCart.id) return
      if (surfaceRecordConflict(error, t, { onRefresh: reload })) return
      flash(readServerError(error) ?? t('cart.admin.detail.errors.reprice', 'Failed to re-price the cart.'), 'error')
    } finally {
      setIsRepricing(false)
    }
  }, [isRepricing, readyCart, reload, retryLastMutation, runMutation, t])


  const lineColumns = React.useMemo<ColumnDef<CartLineRow>[]>(() => [
    {
      accessorKey: 'name',
      header: t('cart.admin.detail.lines.product', 'Product'),
      cell: ({ row }) => (
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-foreground">{row.original.name}</span>
            {row.original.unitPriceOverride ? (
              <Tag variant="info">{t('cart.admin.detail.priceOverride', 'Price set by staff')}</Tag>
            ) : null}
          </div>
          {row.original.sku ? <span className="text-xs text-muted-foreground">{row.original.sku}</span> : null}
        </div>
      ),
    },
    {
      accessorKey: 'quantity',
      header: () => <span className="block text-right">{t('cart.admin.detail.lines.quantity', 'Quantity')}</span>,
      cell: ({ row }) => <span className="block text-right tabular-nums">{formatCartQuantity(row.original.quantity, locale)}</span>,
    },
    {
      id: 'total',
      header: () => <span className="block text-right">{t('cart.admin.detail.lines.total', 'Line total')}</span>,
      cell: ({ row }) => (
        <span className="block text-right tabular-nums">
          {formatCurrency(
            pickExactAmount(row.original.lineTotals?.grossAmountExact, row.original.lineTotals?.grossAmount),
            readyCart?.currencyCode,
            locale,
          ) ?? '—'}
        </span>
      ),
    },
  ], [locale, readyCart?.currencyCode, t])

  const mergeColumns = React.useMemo<ColumnDef<MergeLogRow>[]>(() => [
    {
      accessorKey: 'strategy',
      header: t('cart.admin.detail.mergeLog.strategy', 'Strategy'),
      cell: ({ row }) => translateCartEnum(CART_MERGE_STRATEGY_LABELS, row.original.strategy, t),
    },
    {
      accessorKey: 'mergedByActorType',
      header: t('cart.admin.detail.mergeLog.actor', 'Merged by'),
      cell: ({ row }) => translateCartEnum(CART_MERGE_ACTOR_LABELS, row.original.mergedByActorType, t),
    },
    {
      accessorKey: 'createdAt',
      header: t('cart.admin.detail.mergeLog.date', 'Date'),
      cell: ({ row }) => <span className="text-muted-foreground">{formatDisplayDateTime(row.original.createdAt, locale) ?? row.original.createdAt}</span>,
    },
    {
      accessorKey: 'proposalCartId',
      header: t('cart.admin.detail.mergeLog.proposal', 'Proposal'),
      cell: ({ row }) => row.original.proposalCartId && canViewProposals ? (
        <Link
          href={`/backend/cart/carts/${encodeURIComponent(row.original.proposalCartId)}`}
          className="text-primary underline-offset-4 hover:underline"
        >
          {t('cart.admin.detail.mergeLog.openProposal', 'Open proposal')}
        </Link>
      ) : <span className="text-muted-foreground">—</span>,
    },
  ], [canViewProposals, locale, t])

  if (state.kind === 'loading') {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('cart.admin.detail.loading', 'Loading cart...')} />
        </PageBody>
      </Page>
    )
  }

  if (state.kind === 'notFound') {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('cart.admin.detail.notFound', 'Cart not found')}
            backHref="/backend/cart/carts"
            backLabel={t('cart.admin.detail.actions.back', 'Back to carts')}
          />
        </PageBody>
      </Page>
    )
  }

  if (state.kind === 'error') {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={state.message} />
        </PageBody>
      </Page>
    )
  }

  const { cart, approval, mergeLogEntries } = state.data
  const warnings = mergeCartWarnings(state.data.warnings ?? [], repriceWarnings)
  const isProposal = cart.kind === 'proposal'
  const showReprice = canManage && !isProposal
  const canRepriceNow = REPRICEABLE_STATUSES.has(cart.status) && !isRepricing
  const customerLabel = resolveCartCustomerLabel(cart)
  const grandTotal = pickExactAmount(cart.totals?.grandTotalGrossAmountExact, cart.totals?.grandTotalGrossAmount)
  const approvalState = approvalBadgeState({
    requiresApproval: cart.requiresApproval,
    approvalId: approval?.id ?? null,
    awaitingApprovalSince: cart.awaitingApprovalSince ?? null,
    approvalStatus: approval?.status ?? null,
  })
  const statusVariant = CART_STATUS_VARIANTS[cart.status as keyof typeof CART_STATUS_VARIANTS] ?? 'neutral'

  return (
    <Page>
      <PageHeader
        title={t('cart.admin.detail.pageTitle', 'Cart')}
        titleAction={
          <StatusBadge variant={statusVariant} dot>
            {translateCartEnum(CART_STATUS_LABELS, cart.status, t)}
          </StatusBadge>
        }
        description={translateCartEnum(CART_KIND_LABELS, cart.kind, t)}
        actions={
          showReprice || injectionContext ? (
            <>
              {injectionContext ? (
                <InjectionSpot
                  key={cart.id}
                  spotId={extensionPoints.hosts.cartHeaderActions.spotId}
                  context={injectionContext}
                  data={state.data}
                  disabled={isRepricing}
                />
              ) : null}
              {showReprice ? (
                <Button type="button" disabled={!canRepriceNow} onClick={() => void handleReprice()}>
                  {t('cart.admin.detail.actions.reprice', 'Re-price')}
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      />
      <PageBody>
        <div className="grid grid-cols-1 gap-4 rounded-md border border-border p-4 sm:grid-cols-2 lg:grid-cols-4">
          <DetailField label={t('cart.admin.detail.fields.kind', 'Kind')}>
            {translateCartEnum(CART_KIND_LABELS, cart.kind, t)}
          </DetailField>
          <DetailField label={t('cart.admin.detail.fields.channel', 'Channel')}>
            {translateCartEnum(CART_CHANNEL_LABELS, cart.channel, t)}
          </DetailField>
          <DetailField label={t('cart.admin.detail.fields.customer', 'Customer')}>
            <span className={customerLabel.type === 'guest' || customerLabel.type === 'unknown' ? 'text-muted-foreground' : undefined}>
              {cartCustomerText(customerLabel, t)}
            </span>
          </DetailField>
          <DetailField label={t('cart.admin.detail.fields.email', 'Email')}>{cart.email ?? '—'}</DetailField>
          <DetailField label={t('cart.admin.detail.fields.currency', 'Currency')}>{cart.currencyCode}</DetailField>
          <DetailField label={t('cart.admin.detail.fields.expiresAt', 'Expires')}>
            {formatDisplayDateTime(cart.expiresAt ?? null, locale) ?? '—'}
          </DetailField>
          <DetailField label={t('cart.admin.detail.fields.grandTotal', 'Grand total')}>
            <span className="font-semibold tabular-nums">{formatCurrency(grandTotal, cart.currencyCode, locale) ?? '—'}</span>
          </DetailField>
          {isProposal && cart.proposedToCartId ? (
            <DetailField label={t('cart.admin.detail.fields.proposedTo', 'Proposed to')}>
              <Link
                href={`/backend/cart/carts/${encodeURIComponent(cart.proposedToCartId)}`}
                className="text-primary underline-offset-4 hover:underline"
              >
                {t('cart.admin.detail.actions.openTargetBasket', 'Open the target basket')}
              </Link>
            </DetailField>
          ) : null}
          {cart.note ? (
            <div className="sm:col-span-2 lg:col-span-4">
              <DetailField label={t('cart.admin.detail.fields.note', 'Note')}>
                <span className="whitespace-pre-wrap">{cart.note}</span>
              </DetailField>
            </div>
          ) : null}
        </div>

        {warnings && warnings.length > 0 ? (
          <Alert status="warning" style="light" data-testid="cart-admin-warnings">
            <AlertTitle>{t('cart.admin.detail.sections.warnings', 'Warnings')}</AlertTitle>
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4">
                {warnings.map((warning, index) => (
                  <li key={`${warning.code}-${warning.lineId ?? index}`}>{warning.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}

        <section className="space-y-2">
          <SectionHeader title={t('cart.admin.detail.sections.lines', 'Lines')} count={cart.lines.length} />
          {cart.lines.length === 0 ? (
            <TabEmptyState title={t('cart.admin.detail.noLines', 'This cart has no lines.')} />
          ) : (
            <div data-testid="cart-admin-lines">
              <DataTable<CartLineRow> data={cart.lines} columns={lineColumns} embedded sortable={false} disableRowClick />
            </div>
          )}
        </section>

        <section className="space-y-2">
          <SectionHeader title={t('cart.admin.detail.sections.approval', 'Approval')} />
          <div className="space-y-2 rounded-md border border-border p-4 text-sm" data-testid="cart-admin-approval">
            {approval ? (
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge
                  variant={isCartApprovalStatus(approval.status) ? CART_APPROVAL_STATUS_VARIANTS[approval.status] : 'neutral'}
                  dot
                >
                  {translateCartEnum(CART_APPROVAL_STATUS_LABELS, approval.status, t)}
                </StatusBadge>
                <span className="tabular-nums text-foreground">
                  {formatCurrency(approval.amountGross, approval.currencyCode, locale) ?? approval.amountGross}
                </span>
              </div>
            ) : (
              <p className="text-muted-foreground">
                {approvalState === 'required'
                  ? t('cart.admin.detail.approvalNotRequested', 'Approval required, not requested yet.')
                  : t('cart.admin.detail.noApproval', 'No approval on this cart.')}
              </p>
            )}
            {approvalState === 'awaiting' && cart.awaitingApprovalSince ? (
              <p className="text-muted-foreground">
                {t('cart.admin.detail.waitingSince', 'Waiting for a decision since {date}', {
                  date: formatDisplayDateTime(cart.awaitingApprovalSince, locale) ?? cart.awaitingApprovalSince,
                })}
              </p>
            ) : null}
            {cart.approvalRequest?.notRequestableReason === 'company_required' ? (
              <p className="text-muted-foreground">
                {t('cart.admin.detail.companyRequired', 'The buyer has no company, so approval cannot be requested.')}
              </p>
            ) : null}
          </div>
        </section>

        <section className="space-y-2">
          <SectionHeader title={t('cart.admin.detail.sections.mergeLog', 'Merge history')} count={mergeLogEntries.length} />
          {mergeLogEntries.length === 0 ? (
            <TabEmptyState title={t('cart.admin.detail.noMergeLog', 'This cart was never merged.')} />
          ) : (
            <div data-testid="cart-admin-merge-log">
              <DataTable<MergeLogRow> data={mergeLogEntries} columns={mergeColumns} embedded sortable={false} disableRowClick />
            </div>
          )}
        </section>

        {injectionContext ? (
          <InjectionSpot
            key={cart.id}
            spotId={extensionPoints.hosts.cartSections.spotId}
            context={injectionContext}
            data={state.data}
            disabled={isRepricing}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
