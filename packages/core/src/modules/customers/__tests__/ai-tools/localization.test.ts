import { runCustomerApi } from '../../ai-tools/api-operation'
import dealLineTools from '../../ai-tools/deal-lines'
import { dealListQuery } from '../../ai-tools/deal-read'
import type { CustomersToolContext } from '../../ai-tools/types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'pl',
    translate: jest.requireActual('@open-mercato/shared/lib/i18n/translate').createFallbackTranslator(
      jest.requireActual('../../i18n/pl.json'),
    ),
  }),
}))

jest.mock('../../ai-tools/api-operation', () => ({ runCustomerApi: jest.fn() }))

const dealId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const updatedAt = '2026-12-27T10:00:00.000Z'

it('returns Polish guidance for an invalid close-date range', async () => {
  await expect(dealListQuery({
    closedAtFrom: '2026-12-28T00:00:00.000Z',
    closedAtTo: '2026-12-27T00:00:00.000Z',
  })).rejects.toThrow('Początek zakresu dat zamknięcia musi poprzedzać jego koniec.')
})

it('localizes a line approval preview without changing its reviewed values or version', async () => {
  jest.mocked(runCustomerApi).mockResolvedValueOnce({ items: [], total: 0, dealUpdatedAt: updatedAt })
  const tool = dealLineTools.find((candidate) => candidate.name === 'customers.manage_deal_line_item')!
  const line = { name: 'Service', quantity: '2', unitPrice: { amount: '12.3', currencyCode: 'PLN' } }
  const preview = await tool.loadBeforeRecord!({ dealId, action: 'create', line, valueMode: 'line_items' }, {
    tenantId: 'tenant', organizationId: 'org',
  } as CustomersToolContext)

  expect(preview).toMatchObject({
    recordId: dealId,
    recordVersion: updatedAt,
    after: { action: 'create', dealId, ...line, valueMode: 'line_items' },
    display: {
      fieldLabels: {
        action: 'Działanie na pozycji',
        dealId: 'Szansa sprzedaży',
        valueMode: 'Źródło wartości szansy sprzedaży',
        name: 'Nazwa',
        quantity: 'Ilość',
        unitPrice: 'Cena jednostkowa',
      },
      after: { action: 'Utworzenie', valueMode: 'Obliczona z pozycji', unitPrice: '12,3 PLN' },
    },
  })
})

it.each(['update', 'delete'] as const)('formats the %s preview while preserving exact monetary snapshots', async (action) => {
  const lineId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const lineUpdatedAt = '2026-12-27T09:00:00.000Z'
  const existing = {
    id: lineId, dealId, name: 'Service', quantity: '2', updatedAt: lineUpdatedAt,
    unitPrice: { amount: '12.3', currencyCode: 'PLN' }, discountType: 'percent', discountPercent: '2.5',
  }
  jest.mocked(runCustomerApi).mockResolvedValueOnce({ items: [existing], total: 1, dealUpdatedAt: updatedAt })
  const tool = dealLineTools.find((candidate) => candidate.name === 'customers.manage_deal_line_item')!
  const line = { quantity: '3', unitPrice: { amount: '1234567890123.1234', currencyCode: 'PLN' } }
  const preview = await tool.loadBeforeRecord!({ dealId, lineId, action, ...(action === 'update' ? { line } : {}) }, {
    tenantId: 'tenant', organizationId: 'org',
  } as CustomersToolContext)

  expect(preview).toMatchObject({
    recordId: lineId,
    recordVersion: `${lineUpdatedAt}|${updatedAt}`,
    before: action === 'delete' ? existing : { quantity: '2', unitPrice: existing.unitPrice },
    after: action === 'delete' ? { action, dealId, name: 'Service' } : { action, dealId, ...line },
    display: {
      fieldLabels: { name: 'Nazwa', quantity: 'Ilość', unitPrice: 'Cena jednostkowa' },
      before: { unitPrice: '12,3 PLN', ...(action === 'delete' ? { discountType: 'Procentowy', discountPercent: '2,5' } : {}) },
      after: action === 'delete'
        ? { action: 'Usunięcie' }
        : { action: 'Edycja', unitPrice: '1234567890123,1234 PLN' },
    },
  })
})
