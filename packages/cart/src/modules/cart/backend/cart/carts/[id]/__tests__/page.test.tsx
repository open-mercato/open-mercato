/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import CartAdminDetailPage, {
  type CartAdminDetailResponse,
  type CartDetailInjectionContext,
} from '../page'
import { metadata } from '../page.meta'

const CART_ID = '2f9c0b9e-3b7d-4d8f-a8a2-0c4bbf5f1d01'
const TARGET_ID = '9a1f5e3c-6b2d-4c7e-8f90-1d2e3f4a5b6c'
const PROPOSAL_ID = 'c0ffee00-1111-4222-8333-444455556666'

let grantedFeatures: string[] = []
const apiCallMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const flashMock = jest.fn()
const surfaceRecordConflictMock = jest.fn((_error: unknown, _t: unknown, _options?: unknown) => false)
type MutationInput = { operation: () => Promise<unknown>; onSuccess?: () => void; isCurrent?: () => boolean }
const runMutationMock = jest.fn(async ({ operation, onSuccess, isCurrent }: MutationInput) => {
  if (isCurrent?.() === false) throw new DOMException('[internal] Stale mutation', 'AbortError')
  const result = await operation()
  if (isCurrent?.() !== false) onSuccess?.()
  return result
})

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, columns }: { data: Array<Record<string, unknown>>; columns: Array<{ id?: string; accessorKey?: string; cell?: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode }> }) => (
    <table><tbody>{data.map((row) => (
      <tr key={String(row.id)}>{columns.map((column) => (
        <td key={column.id ?? column.accessorKey}>{column.cell?.({ row: { original: row } })}</td>
      ))}</tr>
    ))}</tbody></table>
  ),
}))

jest.mock('next/link', () => ({ children, href, className }: { children: React.ReactNode; href: string; className?: string }) => (
  <a href={href} className={className}>
    {children}
  </a>
))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, string>) => {
    const text = fallback ?? _key
    return params ? text.replace(/\{(\w+)\}/g, (_match, name: string) => params[name] ?? '') : text
  }
  return { useT: () => translate, useLocale: () => 'en-US' }
})

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div data-testid="loading">{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div data-testid="error-message">{label}</div>,
  RecordNotFoundState: ({ label, backHref }: { label: string; backHref: string }) => (
    <div data-testid="record-not-found" data-back-href={backHref}>
      {label}
    </div>
  ),
  TabEmptyState: ({ title }: { title: string }) => <div>{title}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: (updatedAt: string) => ({ 'x-om-expected-updated-at': updatedAt }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (error: unknown, t: unknown, options?: unknown) => surfaceRecordConflictMock(error, t, options),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: runMutationMock, retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures }, isReady: true }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

function makeDetail(cartOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    cart: {
      id: CART_ID,
      updatedAt: '2026-12-01T10:00:00.000Z',
      status: 'active',
      kind: 'basket',
      channel: 'storefront',
      currencyCode: 'USD',
      customerId: null,
      customerName: null,
      email: null,
      note: null,
      requiresApproval: false,
      awaitingApprovalSince: null,
      approvalRequest: null,
      proposedToCartId: null,
      lines: [],
      totals: { grandTotalGrossAmount: 0, grandTotalGrossAmountExact: '0.00' },
      expiresAt: '2099-01-01T00:00:00.000Z',
      ...cartOverrides,
    },
    approval: null,
    mergeLogEntries: [],
    warnings: [],
    ...extra,
  }
}

function mockDetail(detail: ReturnType<typeof makeDetail>) {
  apiCallMock.mockResolvedValue({ ok: true, status: 200, result: detail })
}

async function renderReady() {
  render(<CartAdminDetailPage params={{ id: CART_ID }} />)
  await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
}

describe('CartAdminDetailPage', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallOrThrowMock.mockReset()
    flashMock.mockReset()
    surfaceRecordConflictMock.mockReset()
    surfaceRecordConflictMock.mockReturnValue(false)
    runMutationMock.mockClear()
    grantedFeatures = []
  })

  it('is gated by cart.carts.view and stays in the Ecommerce group', () => {
    expect(metadata.requireFeatures).toEqual(['cart.carts.view'])
    expect(metadata.pageGroupKey).toBe('cart.admin.nav.group')
    expect(metadata.navHidden).toBe(true)
  })

  describe('Re-price gating (#9391 item 3)', () => {
    it('renders no Re-price button for cart.carts.view only', async () => {
      grantedFeatures = ['cart.carts.view']
      mockDetail(makeDetail())
      await renderReady()
      expect(screen.queryByRole('button', { name: 'Re-price' })).not.toBeInTheDocument()
    })

    it('enables Re-price for cart.carts.manage on an active basket', async () => {
      grantedFeatures = ['cart.carts.manage']
      mockDetail(makeDetail())
      await renderReady()
      expect(screen.getByRole('button', { name: 'Re-price' })).toBeEnabled()
    })

    it('renders Re-price for a wildcard grant (cart.*)', async () => {
      grantedFeatures = ['cart.*']
      mockDetail(makeDetail({ status: 'abandoned' }))
      await renderReady()
      expect(screen.getByRole('button', { name: 'Re-price' })).toBeEnabled()
    })

    it('disables Re-price when the status does not allow repricing', async () => {
      grantedFeatures = ['cart.*']
      mockDetail(makeDetail({ status: 'converted' }))
      await renderReady()
      expect(screen.getByRole('button', { name: 'Re-price' })).toBeDisabled()
    })

    it('never renders Re-price for a proposal and links to its target basket', async () => {
      grantedFeatures = ['cart.*']
      mockDetail(makeDetail({ kind: 'proposal', proposedToCartId: TARGET_ID }))
      await renderReady()
      expect(screen.queryByRole('button', { name: 'Re-price' })).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Open the target basket' })).toHaveAttribute('href', `/backend/cart/carts/${TARGET_ID}`)
    })
  })

  describe('Re-price outcomes', () => {
    beforeEach(() => {
      grantedFeatures = ['cart.carts.manage']
    })

    it('sends the version header and flashes success once', async () => {
      mockDetail(makeDetail())
      apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: {} })
      await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Cart re-priced.', 'success'))
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(`/api/cart/carts/${CART_ID}/reprice`, { method: 'POST', body: '{}' })
      expect(runMutationMock).toHaveBeenCalledWith(
        expect.objectContaining({ context: expect.objectContaining({ resourceKind: 'cart.cart', resourceId: CART_ID }) }),
      )
    })

    it('shows the warnings the re-price returned and flashes a warning instead of success', async () => {
      mockDetail(makeDetail())
      apiCallOrThrowMock.mockResolvedValue({
        ok: true,
        status: 200,
        result: { cart: {}, warnings: [{ code: 'promotion_no_longer_valid', message: 'Kod rabatowy przestał obowiązywać' }] },
      })
      await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Cart re-priced. Check the warnings.', 'warning'))
      expect(flashMock).not.toHaveBeenCalledWith('Cart re-priced.', 'success')
      await waitFor(() => expect(screen.getByTestId('cart-admin-warnings')).toHaveTextContent('Kod rabatowy przestał obowiązywać'))
    })

    it('routes a 409 conflict to surfaceRecordConflict and flashes no success (#8555)', async () => {
      mockDetail(makeDetail())
      const conflict = Object.assign(new Error('conflict'), { status: 409, code: 'optimistic_lock_conflict' })
      apiCallOrThrowMock.mockRejectedValue(conflict)
      surfaceRecordConflictMock.mockReturnValue(true)
      await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() => expect(surfaceRecordConflictMock).toHaveBeenCalledWith(conflict, expect.any(Function), expect.objectContaining({ onRefresh: expect.any(Function) })))
      expect(flashMock).not.toHaveBeenCalled()
    })

    it('flashes the server text for a non-lock 409 (cart_not_active)', async () => {
      mockDetail(makeDetail())
      apiCallOrThrowMock.mockRejectedValue(
        Object.assign(new Error('Only an active or abandoned cart can be re-priced.'), {
          status: 409,
          code: 'cart_not_active',
          error: 'Nur ein aktiver oder verlassener Warenkorb kann neu berechnet werden.',
        }),
      )
      await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() =>
        expect(flashMock).toHaveBeenCalledWith('Nur ein aktiver oder verlassener Warenkorb kann neu berechnet werden.', 'error'),
      )
      expect(flashMock).not.toHaveBeenCalledWith('Cart re-priced.', 'success')
    })

    it('falls back to the generic text when the error carries none', async () => {
      mockDetail(makeDetail())
      apiCallOrThrowMock.mockRejectedValue(new Error('network'))
      await renderReady()
      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to re-price the cart.', 'error'))
    })
  })

  it('refreshes the version and warnings after a guarded mutation retry succeeds', async () => {
    grantedFeatures = ['cart.carts.manage']
    mockDetail(makeDetail())
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('blocked'))
    await renderReady()
    fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to re-price the cart.', 'error'))
    const request = runMutationMock.mock.calls[0][0]
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: { warnings: [{ code: 'warning', message: 'Retry warning' }] } })
    apiCallMock.mockClear()
    await React.act(async () => { await runMutationMock(request) })
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(flashMock).toHaveBeenCalledWith('Cart re-priced. Check the warnings.', 'warning')
    expect(screen.getByTestId('cart-admin-warnings')).toHaveTextContent('Retry warning')
  })

  it('refuses a guarded retry after navigation to a different cart', async () => {
    grantedFeatures = ['cart.carts.manage']
    mockDetail(makeDetail())
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('blocked'))
    const { rerender } = render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    await screen.findByRole('button', { name: 'Re-price' })
    fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to re-price the cart.', 'error'))
    const request = runMutationMock.mock.calls[0][0]
    mockDetail(makeDetail({ id: TARGET_ID }))
    rerender(<CartAdminDetailPage params={{ id: TARGET_ID }} />)
    await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
    apiCallOrThrowMock.mockClear()
    await expect(runMutationMock(request)).rejects.toMatchObject({ name: 'AbortError' })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('renders the translated forbidden error when apiCall rejects with ForbiddenError', async () => {
    apiCallMock.mockRejectedValue(Object.assign(new Error('Keine Berechtigung für Vorschläge.'), { name: 'ForbiddenError', status: 403 }))
    render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    expect(await screen.findByTestId('error-message')).toHaveTextContent('Keine Berechtigung für Vorschläge.')
    expect(screen.queryByTestId('loading')).not.toBeInTheDocument()
  })

  it('leaves loading and renders an error when the detail request rejects', async () => {
    apiCallMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    expect(await screen.findByTestId('error-message')).toHaveTextContent('Failed to load the cart.')
    expect(screen.queryByTestId('loading')).not.toBeInTheDocument()
  })

  it('renders localized channel, merge strategy, merge actor and approval status (#8420)', async () => {
    mockDetail(
      makeDetail(
        { channel: 'pay_link', requiresApproval: true },
        {
          approval: { id: 'approval-1', status: 'rejected', amountGross: '12000.00', currencyCode: 'EUR', qualifies: false },
          mergeLogEntries: [
            { id: 'merge-1', strategy: 'keep_target', createdAt: '2026-12-01T10:00:00.000Z', mergedByActorType: 'ai_agent', proposalCartId: null },
          ],
        },
      ),
    )
    await renderReady()
    expect(screen.getByText('Pay link')).toBeInTheDocument()
    expect(screen.queryByText('pay_link')).not.toBeInTheDocument()
    const entry = screen.getByRole('row', { name: /Customer cart kept/ })
    expect(entry).toHaveTextContent('Customer cart kept')
    expect(entry).toHaveTextContent('AI agent')
    expect(entry).not.toHaveTextContent('keep_target')
    const approval = screen.getByTestId('cart-admin-approval')
    expect(approval).toHaveTextContent('Rejected')
    expect(approval).toHaveTextContent('€12,000.00')
  })

  it('links a merge entry to its proposal only for cart.proposals.view', async () => {
    const detail = makeDetail({}, {
      mergeLogEntries: [
        { id: 'merge-1', strategy: 'manual', createdAt: '2026-12-01T10:00:00.000Z', mergedByActorType: 'buyer', proposalCartId: PROPOSAL_ID },
      ],
    })
    grantedFeatures = ['cart.carts.view']
    mockDetail(detail)
    const { unmount } = render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
    expect(screen.queryByRole('link', { name: 'Open proposal' })).not.toBeInTheDocument()
    unmount()
    grantedFeatures = ['cart.carts.view', 'cart.proposals.view']
    await renderReady()
    expect(screen.getByRole('link', { name: 'Open proposal' })).toHaveAttribute('href', `/backend/cart/carts/${PROPOSAL_ID}`)
  })

  it('shows the not-requested hint, the company hint and the waiting line from the approval state', async () => {
    mockDetail(makeDetail({ requiresApproval: true, approvalRequest: { requestable: false, notRequestableReason: 'company_required' } }))
    const { unmount } = render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
    const approval = screen.getByTestId('cart-admin-approval')
    expect(approval).toHaveTextContent('Approval required, not requested yet.')
    expect(approval).toHaveTextContent('The buyer has no company, so approval cannot be requested.')
    unmount()

    mockDetail(
      makeDetail(
        { requiresApproval: true, awaitingApprovalSince: '2026-12-01T10:00:00.000Z' },
        { approval: { id: 'approval-1', status: 'pending', amountGross: '50.00', currencyCode: 'USD', qualifies: true } },
      ),
    )
    await renderReady()
    const pending = screen.getByTestId('cart-admin-approval')
    expect(pending).toHaveTextContent('Pending')
    expect(pending).toHaveTextContent('Waiting for a decision since')
  })

  it('renders exact line totals, trimmed quantities and the staff price tag', async () => {
    mockDetail(
      makeDetail({
        lines: [
          {
            id: 'line-1',
            name: 'Steel bolt',
            quantity: '999999999999.9999',
            lineTotals: { grossAmount: 9007199254740992, grossAmountExact: '9007199254740993.25' },
            unitPriceOverride: { amount: '1.00', currencyCode: 'USD', basis: 'gross' },
          },
          { id: 'line-2', name: 'Nut', quantity: '2.0000', lineTotals: { grossAmount: 4 }, unitPriceOverride: null },
        ],
        totals: { grandTotalGrossAmount: 9007199254740996, grandTotalGrossAmountExact: '9007199254740997.25' },
      }),
    )
    await renderReady()
    const [first, second] = screen.getByTestId('cart-admin-lines').querySelectorAll('tbody tr')
    expect(first).toHaveTextContent('999,999,999,999.9999')
    expect(first).toHaveTextContent('$9,007,199,254,740,993.25')
    expect(first).toHaveTextContent('Price set by staff')
    expect(second).toHaveTextContent('2')
    expect(second).not.toHaveTextContent('2.0000')
    expect(second).toHaveTextContent('$4.00')
    expect(second).not.toHaveTextContent('Price set by staff')
    expect(screen.getByText('$9,007,199,254,740,997.25')).toBeInTheDocument()
  })

  it('renders server warnings and the note', async () => {
    mockDetail(
      makeDetail({ note: 'Leave at the door', customerId: CART_ID, customerName: null }, {
        warnings: [{ code: 'out_of_stock', lineId: 'line-1', message: 'Ta pozycja jest niedostępna' }],
      }),
    )
    await renderReady()
    expect(screen.getByTestId('cart-admin-warnings')).toHaveTextContent('Ta pozycja jest niedostępna')
    expect(screen.getByText('Leave at the door')).toBeInTheDocument()
    expect(screen.getByText('Unknown customer')).toBeInTheDocument()
    expect(screen.queryByText(CART_ID)).not.toBeInTheDocument()
  })

  it('drops the previous cart while the linked cart loads, so Re-price never targets the old one', async () => {
    grantedFeatures = ['cart.*']
    mockDetail(makeDetail({ kind: 'proposal', proposedToCartId: TARGET_ID }))
    const { rerender } = render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
    apiCallMock.mockReturnValue(new Promise(() => undefined))
    rerender(<CartAdminDetailPage params={{ id: TARGET_ID }} />)
    expect(await screen.findByTestId('loading')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open the target basket' })).not.toBeInTheDocument()
  })

  it('renders RecordNotFoundState, not ErrorMessage, for a 404', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 404, result: { error: 'Cart not found.' } })
    render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    expect(await screen.findByTestId('record-not-found')).toHaveAttribute('data-back-href', '/backend/cart/carts')
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-price' })).not.toBeInTheDocument()
  })

  it('shows the server text for a 403 on a proposal', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 403, result: { error: 'Viewing proposal carts requires the proposal view permission.' } })
    render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    expect(await screen.findByTestId('error-message')).toHaveTextContent('Viewing proposal carts requires the proposal view permission.')
  })

  it('shows the generic error for any other failure', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 500, result: { error: 'boom' } })
    render(<CartAdminDetailPage params={{ id: CART_ID }} />)
    expect(await screen.findByTestId('error-message')).toHaveTextContent('Failed to load the cart.')
  })

  describe('detail injection spots (#8421)', () => {
    const ACTION_WIDGET_ID = 'example.injection.cart-header-action'
    const MANAGE_ACTION_WIDGET_ID = 'example.injection.cart-manage-action'
    const SECTION_WIDGET_ID = 'example.injection.cart-detail-section'

    beforeEach(() => {
      registerCoreInjectionWidgets([
        {
          moduleId: 'example',
          key: 'example:cart-header-action',
          widgetId: ACTION_WIDGET_ID,
          source: 'app',
          loader: async () => ({
            metadata: { id: ACTION_WIDGET_ID, title: 'Cart header action', features: ['cart.carts.view'] },
            Widget: ({ context, disabled }: { context: CartDetailInjectionContext; disabled?: boolean }) => (
              <button
                type="button"
                data-testid="cart-injected-header-action"
                disabled={disabled}
                onClick={() => context.reload()}
              >
                Action for {context.cartId} ({context.cart.kind})
              </button>
            ),
          }),
        },
        {
          moduleId: 'example',
          key: 'example:cart-manage-action',
          widgetId: MANAGE_ACTION_WIDGET_ID,
          source: 'app',
          loader: async () => ({
            metadata: { id: MANAGE_ACTION_WIDGET_ID, title: 'Cart manage action', features: ['cart.carts.manage'] },
            Widget: ({ context }: { context: CartDetailInjectionContext }) => (
              <button type="button" data-testid="cart-injected-manage-action">
                Manage {context.cartId}
              </button>
            ),
          }),
        },
        {
          moduleId: 'example',
          key: 'example:cart-detail-section',
          widgetId: SECTION_WIDGET_ID,
          source: 'app',
          loader: async () => ({
            metadata: { id: SECTION_WIDGET_ID, title: 'Cart detail section', features: ['cart.carts.view'] },
            Widget: ({
              context,
              data,
              disabled,
            }: {
              context: CartDetailInjectionContext
              data?: CartAdminDetailResponse
              disabled?: boolean
            }) => (
              <output data-testid="cart-injected-section" data-disabled={String(Boolean(disabled))}>
                Section {context.resourceKind}:{context.resourceId} lines={data?.cart?.lines.length ?? 0}
              </output>
            ),
          }),
        },
      ])
      registerCoreInjectionTables([
        {
          moduleId: 'example',
          table: {
            'detail:cart.cart:header-actions': [ACTION_WIDGET_ID, MANAGE_ACTION_WIDGET_ID],
            'detail:cart.cart:sections': [SECTION_WIDGET_ID],
          },
        },
      ])
    })

    afterEach(() => {
      cleanup()
      registerCoreInjectionTables([])
      registerCoreInjectionWidgets([])
    })

    it('mounts registered header-action and section widgets after load, remounts on cart switch, and forwards reload', async () => {
      grantedFeatures = ['cart.carts.view']
      let resolveFirst!: (value: unknown) => void
      apiCallMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))

      const view = render(<CartAdminDetailPage params={{ id: CART_ID }} />)
      expect(screen.queryByTestId('cart-injected-header-action')).toBeNull()
      expect(screen.queryByTestId('cart-injected-section')).toBeNull()

      resolveFirst({
        ok: true,
        status: 200,
        result: makeDetail({
          lines: [{ id: 'line-1', name: 'Bolt', quantity: '1', lineTotals: { grossAmount: 10 }, unitPriceOverride: null }],
        }),
      })

      expect(await screen.findByTestId('cart-injected-header-action')).toHaveTextContent(`Action for ${CART_ID} (basket)`)
      expect(await screen.findByTestId('cart-injected-section')).toHaveTextContent(`Section cart.cart:${CART_ID} lines=1`)
      // Re-price is hidden for view-only users, and manage-gated injected widgets stay excluded.
      expect(screen.queryByRole('button', { name: 'Re-price' })).toBeNull()
      expect(screen.queryByTestId('cart-injected-manage-action')).toBeNull()

      mockDetail(makeDetail({ id: CART_ID }))
      apiCallMock.mockClear()
      fireEvent.click(screen.getByTestId('cart-injected-header-action'))
      await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith(`/api/cart/carts/${CART_ID}`))

      let resolveSecond!: (value: unknown) => void
      apiCallMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))
      view.rerender(<CartAdminDetailPage params={{ id: TARGET_ID }} />)
      expect(screen.queryByTestId('cart-injected-header-action')).toBeNull()
      expect(screen.queryByTestId('cart-injected-section')).toBeNull()

      resolveSecond({
        ok: true,
        status: 200,
        result: makeDetail({ id: TARGET_ID, kind: 'proposal', proposedToCartId: CART_ID }),
      })

      expect(await screen.findByTestId('cart-injected-header-action')).toHaveTextContent(`Action for ${TARGET_ID} (proposal)`)
      expect(await screen.findByTestId('cart-injected-section')).toHaveTextContent(`Section cart.cart:${TARGET_ID} lines=0`)
    })

    it('renders manage-gated injected header actions alongside Re-price when cart.carts.manage is granted', async () => {
      grantedFeatures = ['cart.carts.view', 'cart.carts.manage']
      mockDetail(makeDetail())
      await renderReady()
      expect(await screen.findByTestId('cart-injected-header-action')).toBeInTheDocument()
      expect(await screen.findByTestId('cart-injected-manage-action')).toHaveTextContent(`Manage ${CART_ID}`)
      expect(screen.getByRole('button', { name: 'Re-price' })).toBeEnabled()
    })

    it('mounts injection spots when the route cartId uses uppercase UUID casing', async () => {
      grantedFeatures = ['cart.carts.view']
      mockDetail(makeDetail())
      render(<CartAdminDetailPage params={{ id: CART_ID.toUpperCase() }} />)
      expect(await screen.findByTestId('cart-injected-header-action')).toHaveTextContent(`Action for ${CART_ID} (basket)`)
      expect(await screen.findByTestId('cart-injected-section')).toHaveTextContent(`Section cart.cart:${CART_ID} lines=0`)
    })

    it('disables injected header actions and sections while Re-price is in flight', async () => {
      grantedFeatures = ['cart.carts.view', 'cart.carts.manage']
      mockDetail(makeDetail())
      let resolveReprice!: (value: unknown) => void
      apiCallOrThrowMock.mockImplementationOnce(() => new Promise((resolve) => { resolveReprice = resolve }))
      await renderReady()

      const injectedAction = await screen.findByTestId('cart-injected-header-action')
      const injectedSection = await screen.findByTestId('cart-injected-section')
      expect(injectedAction).toBeEnabled()
      expect(injectedSection).toHaveAttribute('data-disabled', 'false')

      fireEvent.click(screen.getByRole('button', { name: 'Re-price' }))
      await waitFor(() => {
        expect(injectedAction).toBeDisabled()
        expect(injectedSection).toHaveAttribute('data-disabled', 'true')
      })

      resolveReprice({ ok: true, status: 200, result: {} })
      await waitFor(() => {
        expect(injectedAction).toBeEnabled()
        expect(injectedSection).toHaveAttribute('data-disabled', 'false')
      })
    })

    it.each([403, 404, 500])('keeps injection spots unmounted after a %i response', async (status) => {
      grantedFeatures = ['cart.*']
      apiCallMock.mockResolvedValue({ ok: false, status, result: { error: `Error ${status}` } })
      render(<CartAdminDetailPage params={{ id: CART_ID }} />)
      await waitFor(() => expect(screen.queryByTestId('loading')).not.toBeInTheDocument())
      expect(screen.queryByTestId('cart-injected-header-action')).toBeNull()
      expect(screen.queryByTestId('cart-injected-section')).toBeNull()
    })
  })
})
