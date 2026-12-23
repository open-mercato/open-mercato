/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerCoreInjectionTables, registerCoreInjectionWidgets, registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import en from '../../../i18n/en.json'
import DealLineItemsSection from '../DealLineItemsSection'
import type { DealWithLines } from '../dealLineRows'

jest.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/fields/registry'),
  loadGeneratedFieldRegistrations: async () => {},
}))
jest.mock('@open-mercato/ui/backend/utils/api', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/api'),
  apiFetch: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const text = (key: string) => en[`customers.deals.lineItems.${key}` as keyof typeof en]
const eur = (amount: string) => ({ amount, currencyCode: 'EUR' })
const versions = { deal: '2026-12-01T04:05:06.000Z', reloaded: '2026-12-02T04:05:06.000Z', line: '2026-12-01T05:05:06.000Z' }
const deal: DealWithLines = {
  id: 'c66596d2-1356-42f3-95fd-e00f81bc7e4f', updatedAt: versions.deal,
  valueCurrency: 'EUR', valueAmount: '500', valueMode: 'manual', calculatedValue: null,
}
const line = {
  id: '9610a642-a34c-487c-9059-fec205a3da0a', name: 'Support', sku: 'SUP-1', quantity: '2.5', unitPrice: eur('100.1234'),
  discountType: 'percent', discountPercent: '10', discountAmount: null, lineTotal: eur('225.2777'), updatedAt: versions.line,
}

type Write = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> }
type Reply = () => Promise<Response> | Response
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const linePage = (page: string) => Array.from({ length: 20 }, (_, index) => ({
  ...line, id: `9610a642-a34c-487c-905${page}-${String(index).padStart(12, '0')}`, name: `Page ${page}`,
}))

function renderSection({ items = [], list, replies = [], dealUpdatedAt = versions.deal, ...props }: {
  items?: unknown[]; list?: (page: string) => object; replies?: Reply[]; dealUpdatedAt?: string; deal?: Partial<DealWithLines>; canManage?: boolean; dealBusy?: boolean
}) {
  const writes: Write[] = []
  jest.mocked(apiFetch).mockImplementation(async (input, init) => {
    const url = String(input)
    if (init?.method && init.method !== 'GET') {
      writes.push({
        method: init.method, url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body ?? '{}')),
      })
      return replies.shift()!()
    }
    if (url.includes('view=lite')) return reply({ deal: { ...deal, ...props.deal, updatedAt: versions.reloaded } })
    if (url.includes('deal-line-items')) {
      const page = new URL(url, 'http://localhost').searchParams.get('page') ?? ''
      return reply({ items, total: items.length, dealUpdatedAt, ...list?.(page) })
    }
    return reply({ items: [] })
  })
  const onDealChanged = jest.fn(async () => {})
  renderWithProviders(<DealLineItemsSection
    deal={{ ...deal, ...props.deal }}
    canManage={props.canManage ?? true}
    dealBusy={props.dealBusy ?? false}
    onDealChanged={onDealChanged}
    runGuardedMutation={(run) => run()}
  />, { dict: en })
  return { writes, onDealChanged }
}

async function fillLine() {
  fireEvent.click(await screen.findByRole('button', { name: text('add') }))
  fireEvent.change(await screen.findByRole('textbox', { name: /^Name/ }), { target: { value: 'Training' } })
  fireEvent.change(screen.getByRole('textbox', { name: /^Unit price/ }), { target: { value: '40' } })
}

const save = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }))

beforeEach(() => {
  registerCoreInjectionWidgets([])
  registerCoreInjectionTables([])
  registerEnabledModuleIds([])
})
afterEach(() => { jest.mocked(apiFetch).mockReset() })

it('shows lines and totals without edit controls to a viewer', async () => {
  renderSection({ items: [line], canManage: false, deal: { valueAmount: '500', calculatedValue: eur('225.2777') } })
  expect(await screen.findByText('Support')).toBeVisible()
  expect(screen.getByText('SUP-1')).toBeVisible()
  expect(screen.getByText(text('source.override'))).toBeVisible()
  expect(screen.getAllByText('Exact: €225.2777')).toHaveLength(2)
  for (const name of [text('add'), text('mode.useLines'), 'Open actions']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  }
  fireEvent.click(screen.getByText('Support'))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('asks to finish unsaved deal changes before editing lines', async () => {
  renderSection({ items: [line], dealBusy: true })
  expect(await screen.findByText(text('unsaved'))).toBeVisible()
  expect(screen.getByRole('button', { name: text('add') })).toBeDisabled()
  expect(screen.getByRole('button', { name: text('mode.useLines') })).toBeDisabled()
  fireEvent.click(await screen.findByText('Support'))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it.each([
  { name: 'reloads a deal that is older than its lines', dealBusy: false, reloads: 1 },
  { name: 'keeps unsaved deal changes when its lines are newer', dealBusy: true, reloads: 0 },
])('$name', async ({ dealBusy, reloads }) => {
  const { onDealChanged } = renderSection({ items: [line], dealBusy, dealUpdatedAt: versions.reloaded })
  expect(await screen.findByText('Support')).toBeVisible()
  expect(onDealChanged).toHaveBeenCalledTimes(reloads)
})

it('shows incomplete legacy or restricted rows as not available and does not open them', async () => {
  renderSection({ items: [{ id: line.id, name: 'Restricted', quantity: null, unitPrice: null, lineTotal: null, discountType: null }] })
  expect(await screen.findByText('Restricted')).toBeVisible()
  expect(screen.getAllByText(text('notAvailable'))).toHaveLength(4)
  expect(screen.queryByRole('button', { name: 'Open actions' })).not.toBeInTheDocument()
})

it('opens the page after a capped count and stays there', async () => {
  const pages: string[] = []
  renderSection({ list: (page) => {
    pages.push(page)
    return { items: linePage(page), total: 20, totalIsCapped: true }
  } })
  fireEvent.click(await screen.findByRole('button', { name: /next/i }))
  expect(await screen.findAllByText('Page 2')).toHaveLength(20)
  expect(pages).toEqual(['1', '2'])
})

it('returns to the last page when an exact count shrinks', async () => {
  const pages: string[] = []
  renderSection({ list: (page) => {
    pages.push(page)
    return { items: linePage(page), total: page === '1' && pages.length === 1 ? 21 : 20 }
  } })
  fireEvent.click(await screen.findByRole('button', { name: /next/i }))
  await waitFor(() => expect(pages).toEqual(['1', '2', '1']))
  expect(await screen.findAllByText('Page 1')).toHaveLength(20)
})

it('offers a retry when the lines cannot be loaded', async () => {
  jest.mocked(apiFetch).mockResolvedValueOnce(reply({ error: 'down' }, 500)).mockResolvedValue(reply({ items: [line], total: 1, dealUpdatedAt: versions.deal }))
  renderWithProviders(<DealLineItemsSection
    deal={deal} canManage dealBusy={false} onDealChanged={jest.fn()} runGuardedMutation={jest.fn()}
  />, { dict: en })
  expect(await screen.findByText(text('loadError'))).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Support')).toBeVisible()
})

it.each([
  { name: 'keeps an entered value by default', valueAmount: '500', accept: false, valueMode: undefined },
  { name: 'replaces an entered value on request', valueAmount: '500', accept: true, valueMode: 'line_items' },
  { name: 'calculates a missing value', valueAmount: null, accept: false, valueMode: 'line_items' },
])('$name when the first line is saved', async ({ valueAmount, accept, valueMode }) => {
  const { writes, onDealChanged } = renderSection({ deal: { valueAmount }, replies: [() => reply({ id: line.id }, 201)] })
  await fillLine()
  const checkbox = screen.queryByRole('checkbox', { name: new RegExp(`^${text('calculateValue')}`) })
  if (valueAmount === null) expect(checkbox).not.toBeInTheDocument()
  else {
    expect(checkbox).not.toBeChecked()
    expect(within(screen.getByRole('dialog')).getByText('€500.00')).toBeVisible()
  }
  if (accept) fireEvent.click(checkbox!)
  save()
  await waitFor(() => expect(onDealChanged).toHaveBeenCalledTimes(1))
  expect(writes).toHaveLength(1)
  expect(writes[0].body).toEqual({
    dealId: deal.id, clientMutationId: expect.any(String), expectedDealUpdatedAt: versions.deal,
    name: 'Training', sku: null, quantity: '1', unitPrice: eur('40'),
    discountType: 'none', discountPercent: null, discountAmount: null, ...(valueMode ? { valueMode } : {}),
  })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('repeats an unconfirmed create with the same key', async () => {
  const { writes } = renderSection({
    replies: [() => Promise.reject(new TypeError('Failed to fetch')), () => reply({ id: line.id, replayed: true })],
  })
  await fillLine()
  save()
  expect((await screen.findAllByText(text('unknownOutcome')))[0]).toBeVisible()
  expect(screen.getByRole('textbox', { name: /^Name/ })).toHaveValue('Training')
  save()
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(writes[1].body).toEqual(writes[0].body)
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('stays open and locked while a save is running', async () => {
  let finish: (response: Response) => void = () => {}
  const { writes } = renderSection({ replies: [() => new Promise((resolve) => { finish = resolve })] })
  await fillLine()
  save()
  await waitFor(() => expect(writes).toHaveLength(1))
  expect(screen.getByRole('textbox', { name: /^Name/ })).toBeDisabled()
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
  expect(screen.getByRole('dialog')).toBeVisible()
  await act(async () => { finish(reply({ id: line.id }, 201)) })
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(writes).toHaveLength(1)
})

it('retries an edit with the reloaded deal version when only the deal changed', async () => {
  const conflict = { error: 'Changed', code: 'optimistic_lock_conflict', currentUpdatedAt: versions.reloaded, expectedUpdatedAt: versions.deal }
  const { writes } = renderSection({ items: [line], replies: [() => reply(conflict, 409), () => reply({ id: line.id })] })
  fireEvent.click(await screen.findByText('Support'))
  await screen.findByRole('textbox', { name: /^Name/ })
  save()
  expect((await screen.findAllByText(text('dealChanged')))[0]).toBeVisible()
  save()
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(writes.map(({ body }) => body.expectedDealUpdatedAt)).toEqual([versions.deal, versions.reloaded])
  for (const { headers } of writes) expect(headers).toMatchObject({ [OPTIMISTIC_LOCK_HEADER_NAME]: versions.line })
})
