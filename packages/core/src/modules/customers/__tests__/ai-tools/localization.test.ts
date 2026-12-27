import { runCustomerApi } from '../../ai-tools/api-operation'
import dealLineTools from '../../ai-tools/deal-lines'
import { dealListQuery } from '../../ai-tools/deal-read'
import type { CustomersToolContext } from '../../ai-tools/types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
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
      },
    },
  })
})
